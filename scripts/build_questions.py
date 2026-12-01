"""Parse source/*.md -> backend/data/questions.json + answer_key.json.
Fails loudly if soal/kunci tidak konsisten. Jalankan ulang setiap soal/kunci diubah."""

import json, re, sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
soal = (ROOT / "source/evaluasi.md").read_text(encoding="utf-8")
jaw = (ROOT / "source/jawaban.md").read_text(encoding="utf-8")

Q_RE = re.compile(r"^(?:#+\s*)?\*\*(\d+)\.\s+(.*?)\*\*\s*$")
O_RE = re.compile(r"^(?:-\s*)?([A-D])\.\s+(.*\S)\s*$")
questions, cur = [], None
for line in soal.splitlines():
    line = line.strip()
    if "LEMBAR JAWABAN" in line:
        break
    m = Q_RE.match(line)
    if m:
        cur = {"id": int(m[1]), "text": m[2].strip(), "options": {}}
        questions.append(cur)
        continue
    m = O_RE.match(line)
    if m and cur is not None:
        cur["options"][m[1]] = m[2].strip()

# Kunci #1: tabel "KUNCI JAWABAN" di file soal
key_tbl = dict(
    (int(n), l)
    for n, l in re.findall(r"\*\*(\d+)\.\s*([A-D])\*\*", soal.split("KUNCI JAWABAN")[1])
)
# Kunci #2: Jawaban.md
key_jaw = {}
for n, l in re.findall(r"(?<![\d.])(\d{1,2}) ([A-D])\b", jaw):
    key_jaw.setdefault(int(n), l)

errs = []
ids = [q["id"] for q in questions]
if ids != list(range(1, len(ids) + 1)):
    errs.append(f"urutan soal tidak 1..N: {ids}")
for q in questions:
    if sorted(q["options"]) != list("ABCD"):
        errs.append(f"soal {q['id']}: opsi {sorted(q['options'])}")
if key_tbl != key_jaw:
    errs.append(
        f"kunci tidak sama: {[(k, key_tbl.get(k), key_jaw.get(k)) for k in sorted(set(key_tbl) | set(key_jaw)) if key_tbl.get(k) != key_jaw.get(k)]}"
    )
if sorted(key_tbl) != ids:
    errs.append("kunci tidak mencakup semua soal")
if errs:
    sys.exit("GAGAL:\n" + "\n".join(errs))

out = ROOT / "backend/data"
(out / "questions.json").write_text(
    json.dumps(questions, ensure_ascii=False, indent=1), encoding="utf-8"
)
(out / "answer_key.json").write_text(
    json.dumps({str(k): v for k, v in sorted(key_tbl.items())}, indent=1),
    encoding="utf-8",
)
print(f"OK: {len(questions)} soal, kunci cocok di kedua file.")
