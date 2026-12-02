import os, sys, time
from datetime import datetime, timedelta
from fastapi import HTTPException, Request, Response

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "backend"))
os.environ["SECRET_KEY"] = "x" * 40
from app import core, main


def test_normalize():
    assert (
        core.normalize_name("  BUDI   Santoso ")
        == core.normalize_name("budi santoso")
        == "budi santoso"
    )
    assert core.normalize_name("Budi\tSantoso") == "budi santoso"


def test_participant_id_prefix_and_registered_start_input():
    from pydantic import ValidationError

    assert main.department_prefix("Welding") == "WD"
    assert main.department_prefix("Quality Assurance") == "QU"
    assert main.StartIn(participant_code="WD001")
    try:
        main.StartIn(name="Puji Utomo", department="Welding")
    except ValidationError:
        pass
    else:
        raise AssertionError("Start evaluasi wajib memakai ID peserta terdaftar.")


def test_start_rejects_unknown_participant_without_registering_them():
    class Cursor:
        def __init__(self):
            self.queries = []

        def execute(self, query, params):
            self.queries.append(query)

        def fetchone(self):
            return None

    cursor = Cursor()
    try:
        main._start(cursor, "WD999")
    except HTTPException as error:
        assert error.status_code == 404
    else:
        raise AssertionError("ID peserta yang tidak terdaftar harus ditolak.")
    assert len(cursor.queries) == 1
    assert "INSERT INTO participants" not in cursor.queries[0]


def test_score_all_correct_and_wrong():
    key = {q: core.correct_answer(q) for q in core.QUESTION_IDS}
    r = core.score(key)
    assert (r["correct"], r["wrong"], r["score"]) == (25, 0, 100.0)
    wrong = {q: ("A" if v != "A" else "B") for q, v in key.items()}
    r = core.score(wrong)
    assert (r["correct"], r["wrong"], r["score"]) == (0, 25, 0.0)
    mix = dict(key)
    mix[1] = "A" if key[1] != "A" else "B"
    r = core.score(mix)
    assert (r["correct"], r["score"]) == (24, 96.0) and r["per_question"][1] is False


def test_missing_answers_count_as_wrong_when_time_expires():
    r = core.score({})
    assert (r["correct"], r["wrong"], r["score"]) == (0, core.TOTAL, 0.0)


def test_attempt_timer_remaining():
    started = datetime(2026, 1, 1)
    assert main.ATTEMPT_TIME_LIMIT_SECONDS == 250
    assert main.remaining_time_ms(started, started) == 250_000
    assert main.remaining_time_ms(
        started, started + timedelta(seconds=249, milliseconds=500)
    ) == 500
    assert main.remaining_time_ms(
        started, started + timedelta(seconds=250)
    ) == 0


def test_questions_have_no_key():
    import json

    blob = json.dumps(core.public_questions())
    assert "correct" not in blob and "answer" not in blob and len(core.QUESTIONS) == 25


def test_password_and_token():
    h = core.hash_password("rahasia-panjang")
    assert core.verify_password("rahasia-panjang", h) and not core.verify_password(
        "salah", h
    )
    t = core.make_admin_token("adm", 1)
    assert core.read_admin_token(t) == "adm"
    assert core.read_admin_token(t[:-2] + "00") is None
    assert core.read_admin_token(core.make_admin_token("adm", -1)) is None


def request_with_csrf_cookie(token=None, scheme="http"):
    headers = (
        [(b"cookie", f"csrf_token={token}".encode())] if token is not None else []
    )
    return Request(
        {
            "type": "http",
            "http_version": "1.1",
            "method": "POST",
            "scheme": scheme,
            "path": "/",
            "raw_path": b"/",
            "query_string": b"",
            "headers": headers,
            "client": ("127.0.0.1", 1234),
            "server": ("testserver", 80),
        }
    )


def test_csrf_cookie_is_readable_and_reusable():
    response = Response()
    token = main.set_csrf_cookie(response, request_with_csrf_cookie(), 3600)
    assert "httponly" not in response.headers["set-cookie"].lower()
    request = request_with_csrf_cookie(token)
    assert main.verify_csrf(request, token)
    assert main.verify_csrf(request, token)
    main._csrf_tokens[token] = time.time() - 1
    assert not main.verify_csrf(request, token)


def test_admin_participant_and_attempt_routes_are_registered():
    routes = {
        (route.path, method)
        for route in main.app.routes
        if hasattr(route, "methods")
        for method in route.methods
    }
    assert ("/api/admin/attempts/{attempt_id}", "DELETE") in routes
    assert ("/api/admin/participants/{participant_id}", "DELETE") in routes
    assert ("/api/admin/participants/{participant_id}", "PUT") in routes


def test_admin_password_change_route_and_minimum_length():
    from pydantic import ValidationError

    routes = {
        (route.path, method)
        for route in main.app.routes
        if hasattr(route, "methods")
        for method in route.methods
    }
    assert ("/api/admin/password", "POST") in routes
    assert main.PasswordChangeIn(
        current_password="current-password",
        new_password="new-password-123",
    )
    try:
        main.PasswordChangeIn(
            current_password="current-password",
            new_password="short",
        )
    except ValidationError:
        pass
    else:
        raise AssertionError("Password baru di bawah 10 karakter harus ditolak.")


def test_rate():
    assert all(core.rate_ok("k", 3) for _ in range(3)) and not core.rate_ok("k", 3)


if __name__ == "__main__":
    for n, f in list(globals().items()):
        if n.startswith("test_"):
            f()
            print("ok", n)
