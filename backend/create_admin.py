"""Buat/ubah admin: python create_admin.py USERNAME (password diminta interaktif)."""

import getpass
import sys
from pathlib import Path

from app.core import hash_password
from app.db import tx
from dotenv import load_dotenv

load_dotenv(Path(__file__).resolve().parents[1] / ".env")

if len(sys.argv) != 2:
    sys.exit("pakai: python backend\\create_admin.py USERNAME")
pw = getpass.getpass("Password (min 10 karakter): ")
if len(pw) < 10 or pw != getpass.getpass("Ulangi: "):
    sys.exit("Password terlalu pendek atau tidak sama.")
with tx() as cur:
    cur.execute(
        "INSERT INTO admins (username, password_hash) VALUES (%s,%s) ON CONFLICT (username) DO UPDATE SET password_hash=EXCLUDED.password_hash",
        (sys.argv[1], hash_password(pw)),
    )
print("OK")
