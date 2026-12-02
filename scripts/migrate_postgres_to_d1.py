"""Export the existing PostgreSQL data as a one-time D1 SQL import."""

import getpass
import hashlib
import os
import sys
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
PBKDF2_ITERATIONS = 100_000
sys.path.insert(0, str(ROOT / "backend"))

import psycopg
from dotenv import load_dotenv
from psycopg.rows import dict_row

from app.core import verify_password

load_dotenv(ROOT / ".env")


def sql_value(value):
    if value is None:
        return "NULL"
    if isinstance(value, bool):
        return "1" if value else "0"
    if isinstance(value, int):
        return str(value)
    if isinstance(value, float):
        return repr(value)
    if isinstance(value, datetime):
        if value.tzinfo is None:
            value = value.replace(tzinfo=timezone.utc)
        return str(round(value.timestamp() * 1000))
    return "'" + str(value).replace("'", "''") + "'"


def insert_sql(table, columns, rows):
    statements = []
    column_list = ", ".join(columns)
    for row in rows:
        values = ", ".join(sql_value(row[column]) for column in columns)
        statements.append(
            f"INSERT INTO {table} ({column_list}) VALUES ({values});"
        )
    return statements


def new_password_hash(password):
    salt = os.urandom(16)
    digest = hashlib.pbkdf2_hmac(
        "sha256", password.encode(), salt, PBKDF2_ITERATIONS
    )
    return f"pbkdf2${PBKDF2_ITERATIONS}${salt.hex()}${digest.hex()}"


def prepare_admins(admins):
    imported = []
    for admin in admins:
        while True:
            password = getpass.getpass(
                f"Password admin '{admin['username']}' untuk mempertahankan login: "
            )
            if verify_password(password, admin["password_hash"]):
                break
            print("Password tidak cocok dengan hash PostgreSQL. Coba lagi.")
        imported.append(
            {
                **admin,
                "password_hash": new_password_hash(password),
            }
        )
    return imported


def main():
    database_url = os.environ.get("DATABASE_URL")
    if not database_url:
        sys.exit("DATABASE_URL tidak ditemukan. Periksa file .env tanpa membagikannya.")

    output = ROOT / "migration-export.sql"
    if output.exists():
        answer = input(
            "migration-export.sql sudah ada. Timpa file tersebut? [y/N] "
        ).strip().lower()
        if answer != "y":
            sys.exit("Dibatalkan; file yang ada tidak diubah.")

    with psycopg.connect(database_url, row_factory=dict_row) as connection:
        participants = connection.execute(
            """SELECT id, name_original, name_norm, department, retry_allowed,
                      retry_granted_by, retry_granted_at, created_at
               FROM participants ORDER BY id"""
        ).fetchall()
        attempts = connection.execute(
            """SELECT id, participant_id, attempt_no, status, token_hash, started_at,
                      timer_started_at, finished_at, score, correct_count, wrong_count
               FROM attempts ORDER BY id"""
        ).fetchall()
        answers = connection.execute(
            """SELECT id, attempt_id, question_id, answer, is_correct
               FROM answers ORDER BY id"""
        ).fetchall()
        admins = connection.execute(
            "SELECT id, username, password_hash, created_at FROM admins ORDER BY id"
        ).fetchall()
        audit_logs = connection.execute(
            """SELECT id, admin_username, action, participant_id, detail, created_at
               FROM audit_logs ORDER BY id"""
        ).fetchall()

    if not admins:
        print("Peringatan: tidak ada akun admin di PostgreSQL.")
    admins = prepare_admins(admins)

    for participant in participants:
        participant["first_attempt_available"] = 0

    statements = ["PRAGMA foreign_keys = ON;"]
    statements.extend(
        insert_sql(
            "participants",
            [
                "id",
                "name_original",
                "name_norm",
                "department",
                "first_attempt_available",
                "retry_allowed",
                "retry_granted_by",
                "retry_granted_at",
                "created_at",
            ],
            participants,
        )
    )
    statements.extend(
        insert_sql(
            "attempts",
            [
                "id",
                "participant_id",
                "attempt_no",
                "status",
                "token_hash",
                "started_at",
                "timer_started_at",
                "finished_at",
                "score",
                "correct_count",
                "wrong_count",
            ],
            attempts,
        )
    )
    statements.extend(
        insert_sql(
            "answers",
            ["id", "attempt_id", "question_id", "answer", "is_correct"],
            answers,
        )
    )
    statements.extend(
        insert_sql(
            "admins",
            ["id", "username", "password_hash", "created_at"],
            admins,
        )
    )
    statements.extend(
        insert_sql(
            "audit_logs",
            ["id", "admin_username", "action", "participant_id", "detail", "created_at"],
            audit_logs,
        )
    )
    output.write_text("\n".join(statements) + "\n", encoding="utf-8")
    print(
        f"Ekspor selesai: {len(participants)} peserta, {len(attempts)} percobaan, "
        f"{len(answers)} jawaban, {len(admins)} admin, {len(audit_logs)} log."
    )
    print(f"File SQL dibuat di {output}. Jangan commit atau bagikan file ini.")


if __name__ == "__main__":
    main()
