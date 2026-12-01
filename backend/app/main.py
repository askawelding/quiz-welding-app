import io, os, secrets, time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Literal

import psycopg
from fastapi import Depends, FastAPI, Header, HTTPException, Request, Response
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import StreamingResponse
from fastapi.staticfiles import StaticFiles
from openpyxl import Workbook
from openpyxl.styles import Alignment, Font, PatternFill
from openpyxl.utils import get_column_letter
from pydantic import BaseModel, Field

from . import core
from .db import tx

# CSRF token storage (in-memory, per-process; OK for single worker)
# For multi-worker, use Redis or signed cookies
_csrf_tokens: dict[str, float] = {}

app = FastAPI(
    title="Evaluasi Point Check SS-E", docs_url=None, redoc_url=None, openapi_url=None
)
_origins = [
    o.strip() for o in os.environ.get("CORS_ORIGINS", "").split(",") if o.strip()
]
if _origins:
    app.add_middleware(
        CORSMiddleware, allow_origins=_origins, allow_methods=["*"], allow_headers=["*"]
    )

Q_BY_ID = {q["id"]: q for q in core.QUESTIONS}
TIME_PER_QUESTION_SECONDS = 10
ATTEMPT_TIME_LIMIT_SECONDS = core.TOTAL * TIME_PER_QUESTION_SECONDS
MSG_DONE = "Anda sudah pernah mengikuti evaluasi ini. Jika ingin melakukan pengulangan, silakan hubungi administrator."
MSG_PROGRESS = (
    "Evaluasi dengan nama ini sedang berjalan. Lanjutkan di perangkat/browser yang sama. "
    "Jika tidak bisa melanjutkan, hubungi administrator."
)


def iso(dt):
    return dt.isoformat() + "Z" if dt else None


def remaining_time_ms(started_at, now=None):
    now = now or datetime.now(timezone.utc).replace(tzinfo=None)
    deadline = started_at + timedelta(seconds=ATTEMPT_TIME_LIMIT_SECONDS)
    return max(0, int((deadline - now).total_seconds() * 1000))


def ensure_timer_started(cur, attempt):
    if attempt["timer_started_at"] is not None:
        return attempt["timer_started_at"]
    cur.execute(
        "UPDATE attempts SET timer_started_at=(now() AT TIME ZONE 'utc') "
        "WHERE id=%s AND timer_started_at IS NULL RETURNING timer_started_at",
        (attempt["id"],),
    )
    started = cur.fetchone()
    if started is None:
        cur.execute(
            "SELECT timer_started_at FROM attempts WHERE id=%s", (attempt["id"],)
        )
        started = cur.fetchone()
    attempt["timer_started_at"] = started["timer_started_at"]
    return attempt["timer_started_at"]


def ip(request: Request) -> str:
    return request.client.host if request.client else "?"


def limit(request: Request, name: str, n: int):
    if not core.rate_ok(f"{name}:{ip(request)}", n):
        raise HTTPException(429, "Terlalu banyak permintaan. Coba lagi sebentar.")


def bearer(authorization: str | None) -> str:
    if not authorization or not authorization.startswith("Bearer "):
        raise HTTPException(401, "Tidak diizinkan.")
    return authorization[7:]


def new_csrf_token() -> str:
    return secrets.token_urlsafe(32)


def verify_csrf(request: Request, token: str | None) -> bool:
    if not token:
        return False
    session_token = request.cookies.get("csrf_token")
    if not session_token:
        return False
    expires_at = _csrf_tokens.get(session_token)
    if expires_at is None or expires_at <= time.time():
        _csrf_tokens.pop(session_token, None)
        return False
    return secrets.compare_digest(session_token, token)


def set_csrf_cookie(response: Response, request: Request, max_age: int) -> str:
    token = new_csrf_token()
    now = time.time()
    for existing, expiry in list(_csrf_tokens.items()):
        if expiry <= now:
            _csrf_tokens.pop(existing, None)
    _csrf_tokens[token] = now + max_age
    response.set_cookie(
        "csrf_token",
        token,
        httponly=False,
        samesite="lax",
        secure=request.url.scheme == "https",
        max_age=max_age,
    )
    return token


# ============ PESERTA ============
class StartIn(BaseModel):
    name: str = Field(min_length=3, max_length=100)
    department: str = Field(min_length=2, max_length=100)


def _start(cur, name: str, dept: str):
    norm = core.normalize_name(name)
    cur.execute("SELECT * FROM participants WHERE name_norm=%s FOR UPDATE", (norm,))
    p = cur.fetchone()
    if p is None:
        cur.execute(
            "INSERT INTO participants (name_original, name_norm, department) VALUES (%s,%s,%s) RETURNING id",
            (name, norm, dept),
        )
        pid, no = cur.fetchone()["id"], 1
    else:
        pid = p["id"]
        cur.execute(
            "SELECT status FROM attempts WHERE participant_id=%s ORDER BY attempt_no DESC LIMIT 1",
            (pid,),
        )
        last = cur.fetchone()
        if not p["retry_allowed"]:
            if last and last["status"] == "IN_PROGRESS":
                raise HTTPException(
                    409, {"code": "IN_PROGRESS", "message": MSG_PROGRESS}
                )
            raise HTTPException(409, {"code": "COMPLETED", "message": MSG_DONE})
        cur.execute(
            "SELECT COALESCE(MAX(attempt_no),0)+1 AS n FROM attempts WHERE participant_id=%s",
            (pid,),
        )
        no = cur.fetchone()["n"]
        cur.execute("UPDATE participants SET retry_allowed=FALSE WHERE id=%s", (pid,))
    token, h = core.new_token()
    cur.execute(
        "INSERT INTO attempts (participant_id, attempt_no, token_hash, timer_started_at) "
        "VALUES (%s,%s,%s,(now() AT TIME ZONE 'utc'))",
        (pid, no, h),
    )
    return token


@app.post("/api/start")
def start(body: StartIn, request: Request):
    limit(request, "start", 20)
    name, dept = core.clean_display(body.name), core.clean_display(body.department)
    if len(name) < 3 or len(dept) < 2:
        raise HTTPException(422, "Nama/departemen terlalu pendek.")
    for attempt in (1, 2):
        try:
            with tx() as cur:
                return {"token": _start(cur, name, dept)}
        except (
            psycopg.errors.UniqueViolation
        ):  # dua permintaan bersamaan: ulangi, jalur "sudah ada"
            if attempt == 2:
                raise HTTPException(409, {"code": "COMPLETED", "message": MSG_DONE})


def get_attempt(cur, authorization, lock=False):
    cur.execute(
        "SELECT a.*, p.name_original, p.department FROM attempts a JOIN participants p ON p.id=a.participant_id "
        "WHERE a.token_hash=%s" + (" FOR UPDATE OF a" if lock else ""),
        (core.token_hash(bearer(authorization)),),
    )
    a = cur.fetchone()
    if not a:
        raise HTTPException(401, "Sesi tidak valid.")
    return a


@app.get("/api/attempt")
def attempt_state(authorization: str | None = Header(None)):
    with tx() as cur:
        a = get_attempt(cur, authorization)
        if a["status"] != "IN_PROGRESS":
            return {"status": a["status"]}
        timer_started_at = ensure_timer_started(cur, a)
        cur.execute(
            "SELECT question_id, answer FROM answers WHERE attempt_id=%s", (a["id"],)
        )
        saved = {r["question_id"]: r["answer"] for r in cur.fetchall()}
    return {
        "status": "IN_PROGRESS",
        "name": a["name_original"],
        "department": a["department"],
        "questions": core.public_questions(),
        "answers": saved,
        "remaining_ms": remaining_time_ms(timer_started_at),
    }


class AnswerIn(BaseModel):
    question_id: int
    answer: Literal["A", "B", "C", "D"]


@app.put("/api/attempt/answers")
def save_answer(
    body: AnswerIn, request: Request, authorization: str | None = Header(None)
):
    limit(request, "save", 240)
    if body.question_id not in Q_BY_ID:
        raise HTTPException(422, "Soal tidak dikenal.")
    with tx() as cur:
        a = get_attempt(cur, authorization)
        if a["status"] != "IN_PROGRESS":
            raise HTTPException(409, "Evaluasi sudah selesai.")
        timer_started_at = ensure_timer_started(cur, a)
        if remaining_time_ms(timer_started_at) == 0:
            raise HTTPException(
                409,
                {"code": "TIME_EXPIRED", "message": "Waktu evaluasi telah habis."},
            )
        cur.execute(
            "INSERT INTO answers (attempt_id, question_id, answer) VALUES (%s,%s,%s) "
            "ON CONFLICT (attempt_id, question_id) DO UPDATE SET answer=EXCLUDED.answer",
            (a["id"], body.question_id, body.answer),
        )
    return {"ok": True}


@app.post("/api/attempt/submit")
def submit(request: Request, authorization: str | None = Header(None)):
    limit(request, "submit", 20)
    with tx() as cur:
        a = get_attempt(
            cur, authorization, lock=True
        )  # lock baris: submit ganda berurutan
        if a["status"] == "COMPLETED":
            return {"ok": True}  # idempoten, tidak membuat hasil ganda
        if a["status"] != "IN_PROGRESS":
            raise HTTPException(409, "Sesi tidak aktif.")
        timer_started_at = ensure_timer_started(cur, a)
        expired = remaining_time_ms(timer_started_at) == 0
        cur.execute(
            "SELECT question_id, answer FROM answers WHERE attempt_id=%s", (a["id"],)
        )
        ans = {r["question_id"]: r["answer"] for r in cur.fetchall()}
        missing = [q for q in core.QUESTION_IDS if q not in ans]
        if missing and not expired:
            raise HTTPException(
                422,
                {"message": "Masih ada soal yang belum dijawab.", "missing": missing},
            )
        r = core.score(ans)
        for qid, ok in r["per_question"].items():
            cur.execute(
                "UPDATE answers SET is_correct=%s WHERE attempt_id=%s AND question_id=%s",
                (bool(ok), a["id"], qid),
            )
        finished_at = min(
            datetime.now(timezone.utc).replace(tzinfo=None),
            timer_started_at + timedelta(seconds=ATTEMPT_TIME_LIMIT_SECONDS),
        )
        cur.execute(
            "UPDATE attempts SET status='COMPLETED', finished_at=%s, score=%s, "
            "correct_count=%s, wrong_count=%s WHERE id=%s",
            (finished_at, r["score"], r["correct"], r["wrong"], a["id"]),
        )
    return {"ok": True}


def review_rows(cur, attempt_id):
    cur.execute(
        "SELECT question_id, answer FROM answers WHERE attempt_id=%s", (attempt_id,)
    )
    ans = {r["question_id"]: r["answer"] for r in cur.fetchall()}
    return [
        {
            "id": q["id"],
            "text": q["text"],
            "options": q["options"],
            "answer": ans.get(q["id"]),
            "correct": core.correct_answer(q["id"]),
            "is_correct": ans.get(q["id"]) == core.correct_answer(q["id"]),
        }
        for q in core.QUESTIONS
    ]


@app.get("/api/result")
def result(authorization: str | None = Header(None)):
    with tx() as cur:
        a = get_attempt(cur, authorization)
        if a["status"] != "COMPLETED":
            raise HTTPException(409, "Evaluasi belum selesai.")
        rows = review_rows(cur, a["id"])
    timer_started_at = a["timer_started_at"] or a["started_at"]
    secs = int((a["finished_at"] - timer_started_at).total_seconds())
    return {
        "name": a["name_original"],
        "department": a["department"],
        "started_at": iso(a["started_at"]),
        "finished_at": iso(a["finished_at"]),
        "duration_seconds": secs,
        "score": float(a["score"]),
        "total": core.TOTAL,
        "correct": a["correct_count"],
        "wrong": a["wrong_count"],
        "percent": float(a["score"]),
        "review": rows,
    }


# ============ ADMIN ============
class LoginIn(BaseModel):
    username: str = Field(max_length=50)
    password: str = Field(max_length=200)


@app.post("/api/admin/login")
def admin_login(body: LoginIn, request: Request, response: Response):
    limit(request, "login", 8)
    with tx() as cur:
        cur.execute("SELECT * FROM admins WHERE username=%s", (body.username,))
        a = cur.fetchone()
    ok = core.verify_password(
        body.password, a["password_hash"] if a else "scrypt$00$00"
    )  # waktu relatif sama
    if not (a and ok):
        raise HTTPException(401, "Username atau password salah.")
    hours = float(os.environ.get("ADMIN_TOKEN_HOURS", 8))
    token = core.make_admin_token(a["username"], hours)
    set_csrf_cookie(response, request, int(hours * 3600))
    return {"token": token}


def admin(authorization: str | None = Header(None)) -> str:
    u = core.read_admin_token(bearer(authorization))
    if not u:
        raise HTTPException(401, "Sesi admin berakhir. Login ulang.")
    return u


def admin_csrf(request: Request, csrf_token: str | None = Header(None, alias="X-CSRF-Token")) -> str:
    u = core.read_admin_token(bearer(request.headers.get("authorization")))
    if not u:
        raise HTTPException(401, "Sesi admin berakhir. Login ulang.")
    if not verify_csrf(request, csrf_token):
        raise HTTPException(403, "CSRF token tidak valid.")
    return u


class PasswordChangeIn(BaseModel):
    current_password: str = Field(min_length=1, max_length=200)
    new_password: str = Field(min_length=10, max_length=200)


@app.post("/api/admin/password")
def change_admin_password(
    body: PasswordChangeIn,
    request: Request,
    username: str = Depends(admin_csrf),
):
    limit(request, "password-change", 5)
    with tx() as cur:
        cur.execute(
            "SELECT password_hash FROM admins WHERE username=%s FOR UPDATE",
            (username,),
        )
        row = cur.fetchone()
        if not row:
            raise HTTPException(401, "Akun admin tidak ditemukan. Login ulang.")
        if not core.verify_password(body.current_password, row["password_hash"]):
            raise HTTPException(400, "Password saat ini tidak sesuai.")
        if core.verify_password(body.new_password, row["password_hash"]):
            raise HTTPException(
                422, "Password baru harus berbeda dari password saat ini."
            )
        cur.execute(
            "UPDATE admins SET password_hash=%s WHERE username=%s",
            (core.hash_password(body.new_password), username),
        )
    return {"ok": True}


@app.get("/api/admin/summary")
def summary(_: str = Depends(admin)):
    with tx() as cur:  # per peserta: attempt terakhir
        cur.execute("""SELECT COUNT(*) AS started, COUNT(*) FILTER (WHERE a.status='COMPLETED') AS completed,
            AVG(CASE WHEN a.status='COMPLETED' THEN a.score END) AS avg_s,
            MAX(CASE WHEN a.status='COMPLETED' THEN a.score END) AS max_s,
            MIN(CASE WHEN a.status='COMPLETED' THEN a.score END) AS min_s
            FROM attempts a JOIN (SELECT participant_id, MAX(attempt_no) AS m FROM attempts GROUP BY participant_id) l
            ON l.participant_id=a.participant_id AND l.m=a.attempt_no""")
        r = cur.fetchone()
        cur.execute("SELECT DISTINCT department FROM participants ORDER BY department")
        deps = [d["department"] for d in cur.fetchall()]
    f = lambda v: None if v is None else round(float(v), 2)
    return {
        "started": r["started"],
        "completed": int(r["completed"]),
        "not_completed": r["started"] - int(r["completed"]),
        "avg": f(r["avg_s"]),
        "max": f(r["max_s"]),
        "min": f(r["min_s"]),
        "departments": deps,
    }


SORTS = {
    "date_desc": "a.started_at DESC",
    "date_asc": "a.started_at ASC",
    "score_desc": "a.score IS NULL, a.score DESC",
    "score_asc": "a.score IS NULL, a.score ASC",
}


@app.get("/api/admin/attempts")
def attempts(
    q: str = "",
    department: str = "",
    status: str = "",
    sort: str = "date_desc",
    page: int = 1,
    size: int = 20,
    _: str = Depends(admin),
):
    size, page = max(1, min(size, 100)), max(1, page)
    where, args = ["1=1"], []
    if q.strip():
        where.append("p.name_norm LIKE %s")
        args.append(
            "%" + core.normalize_name(q).replace("%", "").replace("_", "") + "%"
        )
    if department:
        where.append("p.department=%s")
        args.append(department)
    if status in ("IN_PROGRESS", "COMPLETED", "ABANDONED"):
        where.append("a.status=%s")
        args.append(status)
    w = " AND ".join(where)
    with tx() as cur:
        cur.execute(
            f"SELECT COUNT(*) AS n FROM attempts a JOIN participants p ON p.id=a.participant_id WHERE {w}",
            args,
        )
        total = cur.fetchone()["n"]
        cur.execute(
            f"""SELECT a.id, a.attempt_no, a.status, a.score, a.correct_count, a.wrong_count, a.started_at, a.finished_at,
            p.id AS participant_id, p.name_original, p.department, p.retry_allowed
            FROM attempts a JOIN participants p ON p.id=a.participant_id WHERE {w}
            ORDER BY {SORTS.get(sort, SORTS["date_desc"])} LIMIT %s OFFSET %s""",
            args + [size, (page - 1) * size],
        )
        rows = cur.fetchall()
    for r in rows:
        r["score"] = None if r["score"] is None else float(r["score"])
        r["started_at"], r["finished_at"] = iso(r["started_at"]), iso(r["finished_at"])
    return {"total": total, "page": page, "size": size, "rows": rows}


@app.get("/api/admin/attempts/{attempt_id}")
def attempt_detail(attempt_id: int, _: str = Depends(admin)):
    with tx() as cur:
        cur.execute(
            "SELECT a.*, p.name_original, p.department FROM attempts a JOIN participants p ON p.id=a.participant_id "
            "WHERE a.id=%s",
            (attempt_id,),
        )
        a = cur.fetchone()
        if not a:
            raise HTTPException(404, "Tidak ditemukan.")
        rows = review_rows(cur, attempt_id)
    secs = (
        int(
            (
                a["finished_at"]
                - (a["timer_started_at"] or a["started_at"])
            ).total_seconds()
        )
        if a["finished_at"]
        else None
    )
    return {
        "name": a["name_original"],
        "department": a["department"],
        "attempt_no": a["attempt_no"],
        "status": a["status"],
        "score": None if a["score"] is None else float(a["score"]),
        "correct": a["correct_count"],
        "wrong": a["wrong_count"],
        "started_at": iso(a["started_at"]),
        "finished_at": iso(a["finished_at"]),
        "duration_seconds": secs,
        "review": rows,
    }


@app.post("/api/admin/participants/{pid}/allow-retry")
def allow_retry(pid: int, request: Request, who: str = Depends(admin_csrf)):
    with tx() as cur:
        cur.execute("SELECT * FROM participants WHERE id=%s FOR UPDATE", (pid,))
        p = cur.fetchone()
        if not p:
            raise HTTPException(404, "Peserta tidak ditemukan.")
        cur.execute(
            "UPDATE attempts SET status='ABANDONED' WHERE participant_id=%s AND status='IN_PROGRESS'",
            (pid,),
        )
        abandoned = cur.rowcount
        cur.execute(
            "UPDATE participants SET retry_allowed=TRUE, retry_granted_by=%s, retry_granted_at=(now() AT TIME ZONE 'utc') WHERE id=%s",
            (who, pid),
        )
        cur.execute(
            "INSERT INTO audit_logs (admin_username, action, participant_id, detail) VALUES (%s,'ALLOW_RETRY',%s,%s)",
            (
                who,
                pid,
                f"{p['name_original']}; sesi berjalan dihentikan: {abandoned}; ip {ip(request)}",
            ),
        )
    return {"ok": True}


def _safe(v):  # cegah formula injection di Excel
    return "'" + v if isinstance(v, str) and v[:1] in ("=", "+", "-", "@") else v


@app.get("/api/admin/export.xlsx")
def export(_: str = Depends(admin)):
    off = timedelta(hours=float(os.environ.get("EXPORT_UTC_OFFSET_HOURS", 7)))
    with tx() as cur:
        cur.execute("""SELECT a.id, a.attempt_no, a.status, a.score, a.correct_count, a.wrong_count, a.started_at,
            p.name_original, p.department FROM attempts a JOIN participants p ON p.id=a.participant_id
            ORDER BY p.name_norm, a.attempt_no""")
        rows = cur.fetchall()
        cur.execute("SELECT attempt_id, question_id, answer FROM answers")
        ans = {}
        for r in cur.fetchall():
            ans.setdefault(r["attempt_id"], {})[r["question_id"]] = r["answer"]
    wb = Workbook()
    ws = wb.active
    ws.title = "Rekap"
    ws.append(
        [
            "No",
            "Nama",
            "Departemen",
            "Percobaan ke",
            "Nilai Akhir",
            "Jawaban Benar",
            "Jawaban Salah",
            "Tanggal Pengerjaan",
            "Status",
        ]
    )
    for i, r in enumerate(rows, 1):
        ws.append(
            [
                i,
                _safe(r["name_original"]),
                _safe(r["department"]),
                r["attempt_no"],
                None if r["score"] is None else float(r["score"]),
                r["correct_count"],
                r["wrong_count"],
                r["started_at"] + off,
                r["status"],
            ]
        )
        ws.cell(i + 1, 5).number_format = "0.00"
        ws.cell(i + 1, 8).number_format = "dd/mm/yyyy hh:mm"
    d = wb.create_sheet("Detail Jawaban")
    d.append(
        ["No", "Nama", "Departemen", "Percobaan ke"]
        + [f"S{q}" for q in core.QUESTION_IDS]
    )
    d.append(
        ["", "", "", "KUNCI"] + [core.correct_answer(q) for q in core.QUESTION_IDS]
    )
    green, red = (
        PatternFill("solid", fgColor="C6EFCE"),
        PatternFill("solid", fgColor="FFC7CE"),
    )
    for i, r in enumerate(rows, 1):
        d.append(
            [i, _safe(r["name_original"]), _safe(r["department"]), r["attempt_no"]]
            + [ans.get(r["id"], {}).get(q) for q in core.QUESTION_IDS]
        )
        if r["status"] == "COMPLETED":
            for j, q in enumerate(core.QUESTION_IDS):
                c = d.cell(i + 2, 5 + j)
                c.fill = green if c.value == core.correct_answer(q) else red
    for sheet in (ws, d):
        for c in sheet[1]:
            c.font = Font(bold=True, color="FFFFFF")
            c.fill = PatternFill("solid", fgColor="1F2937")
            c.alignment = Alignment(horizontal="center")
        sheet.freeze_panes = "A2"
        for col in range(1, sheet.max_column + 1):
            width = (
                max(len(str(c.value or "")) for c in sheet[get_column_letter(col)]) + 2
            )
            sheet.column_dimensions[get_column_letter(col)].width = min(
                max(width, 6), 40
            )
    buf = io.BytesIO()
    wb.save(buf)
    buf.seek(0)
    return StreamingResponse(
        buf,
        media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        headers={"Content-Disposition": 'attachment; filename="rekap-evaluasi.xlsx"'},
    )


@app.delete("/api/admin/attempts/{attempt_id}")
def delete_attempt(attempt_id: int, request: Request, who: str = Depends(admin_csrf)):
    with tx() as cur:
        cur.execute("SELECT a.*, p.name_original FROM attempts a JOIN participants p ON p.id=a.participant_id WHERE a.id=%s FOR UPDATE", (attempt_id,))
        row = cur.fetchone()
        if not row:
            raise HTTPException(404, "Tidak ditemukan.")
        if row["status"] == "COMPLETED":
            # hanya cegah jika admin tidak punya flag force, tapi di sini kita izinkan 
            # dengan audit log yang jelas.
            pass
        cur.execute("DELETE FROM answers WHERE attempt_id=%s", (attempt_id,))
        cur.execute("DELETE FROM attempts WHERE id=%s", (attempt_id,))
        cur.execute(
            "INSERT INTO audit_logs (admin_username, action, participant_id, detail) VALUES (%s,'DELETE_ATTEMPT',%s,%s)",
            (who, row["participant_id"], f"Hapus attempt {attempt_id} ({row['status']}) - {row['name_original']} - ip {ip(request)}")
        )
    return {"ok": True}


@app.delete("/api/admin/participants/{participant_id}")
def delete_participant(
    participant_id: int, request: Request, who: str = Depends(admin_csrf)
):
    with tx() as cur:
        cur.execute(
            "SELECT id FROM participants WHERE id=%s FOR UPDATE", (participant_id,)
        )
        if not cur.fetchone():
            raise HTTPException(404, "Peserta tidak ditemukan.")
        cur.execute(
            "SELECT COUNT(*) AS total FROM attempts WHERE participant_id=%s",
            (participant_id,),
        )
        attempt_count = cur.fetchone()["total"]
        cur.execute(
            "UPDATE audit_logs SET participant_id=NULL, detail='Data peserta terkait dihapus' "
            "WHERE participant_id=%s",
            (participant_id,),
        )
        cur.execute("DELETE FROM attempts WHERE participant_id=%s", (participant_id,))
        cur.execute("DELETE FROM participants WHERE id=%s", (participant_id,))
        cur.execute(
            "INSERT INTO audit_logs (admin_username, action, participant_id, detail) "
            "VALUES (%s, 'DELETE_PARTICIPANT', NULL, %s)",
            (
                who,
                f"Peserta #{participant_id}; {attempt_count} percobaan dihapus; ip {ip(request)}",
            ),
        )
    return {"ok": True, "deleted_attempts": attempt_count}


# frontend statis (same-origin: tanpa CORS). Harus paling akhir.
app.mount(
    "/",
    StaticFiles(directory=Path(__file__).resolve().parents[2] / "frontend", html=True),
    name="web",
)
