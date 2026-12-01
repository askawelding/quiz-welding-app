"""Logika murni (tanpa DB/HTTP) + keamanan. Mudah diuji."""

import base64, hashlib, hmac, json, os, secrets, time, unicodedata
from collections import defaultdict, deque
from pathlib import Path

DATA = Path(__file__).resolve().parent.parent / "data"
QUESTIONS = json.loads((DATA / "questions.json").read_text(encoding="utf-8"))
_KEY = {
    int(k): v for k, v in json.loads((DATA / "answer_key.json").read_text()).items()
}  # HANYA backend
QUESTION_IDS = [q["id"] for q in QUESTIONS]
TOTAL = len(QUESTIONS)


def public_questions():
    """Soal tanpa kunci (kunci memang tidak ada di struktur ini)."""
    return QUESTIONS


def normalize_name(name: str) -> str:
    return " ".join(unicodedata.normalize("NFKC", name).casefold().split())


def clean_display(s: str) -> str:
    return " ".join(unicodedata.normalize("NFKC", s).split())


def score(answers: dict[int, str]) -> dict:
    """answers: {question_id: 'A'..'D'}. Nilai = benar/total*100 (bobot sama, sesuai catatan penilaian)."""
    per_q = {qid: answers.get(qid) == _KEY[qid] for qid in QUESTION_IDS}
    correct = sum(per_q.values())
    return {
        "per_question": per_q,
        "correct": correct,
        "wrong": TOTAL - correct,
        "score": round(correct / TOTAL * 100, 2),
    }


def correct_answer(qid: int) -> str:
    return _KEY[qid]


# ---- password admin (scrypt, stdlib) ----
def hash_password(pw: str) -> str:
    salt = os.urandom(16)
    h = hashlib.scrypt(pw.encode(), salt=salt, n=2**14, r=8, p=1)
    return f"scrypt${salt.hex()}${h.hex()}"


def verify_password(pw: str, stored: str) -> bool:
    try:
        _, salt, h = stored.split("$")
        calc = hashlib.scrypt(pw.encode(), salt=bytes.fromhex(salt), n=2**14, r=8, p=1)
        return hmac.compare_digest(calc.hex(), h)
    except Exception:
        return False


# ---- token ----
def new_token() -> tuple[str, str]:
    t = secrets.token_urlsafe(32)
    return t, hashlib.sha256(t.encode()).hexdigest()


def token_hash(t: str) -> str:
    return hashlib.sha256(t.encode()).hexdigest()


def _secret() -> bytes:
    s = os.environ.get("SECRET_KEY", "")
    if len(s) < 32:
        raise RuntimeError("SECRET_KEY wajib diisi (>=32 karakter)")
    return s.encode()


def make_admin_token(username: str, hours: float) -> str:
    body = base64.urlsafe_b64encode(
        json.dumps({"u": username, "exp": int(time.time() + hours * 3600)}).encode()
    ).decode()
    sig = hmac.new(_secret(), body.encode(), hashlib.sha256).hexdigest()
    return f"{body}.{sig}"


def read_admin_token(tok: str) -> str | None:
    try:
        body, sig = tok.rsplit(".", 1)
        if not hmac.compare_digest(
            hmac.new(_secret(), body.encode(), hashlib.sha256).hexdigest(), sig
        ):
            return None
        d = json.loads(base64.urlsafe_b64decode(body))
        return d["u"] if d["exp"] > time.time() else None
    except Exception:
        return None


# ---- rate limit (Redis-first, in-memory fallback) ----
_hits: dict[str, deque] = defaultdict(deque)
_redis = None


def _get_redis():
    """Lazy Redis init. Returns None if unavailable."""
    global _redis
    if _redis is not None:
        return _redis
    try:
        import redis
        url = os.environ.get("REDIS_URL")
        if url:
            _redis = redis.from_url(url, decode_responses=True)
            _redis.ping()
    except Exception:
        _redis = False
    return _redis if _redis else None


def rate_ok(key: str, limit: int, window: int = 60) -> bool:
    r = _get_redis()
    if r:
        pipe = r.pipeline()
        now = time.time()
        pipe.zremrangebyscore(key, 0, now - window)
        pipe.zcard(key)
        pipe.zadd(key, {str(now): now})
        pipe.expire(key, window + 1)
        _, count, *_ = pipe.execute()
        return count < limit
    # in-memory fallback
    now, q = time.time(), _hits[key]
    while q and q[0] < now - window:
        q.popleft()
    if len(q) >= limit:
        return False
    q.append(now)
    return True
