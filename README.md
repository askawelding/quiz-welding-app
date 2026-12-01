# Evaluasi Point Check Mesin SS-E

Kuis online tanpa login. Peserta isi nama + departemen, kerjakan 25 soal, langsung lihat hasil. Admin punya dashboard, izin mengulang, dan export Excel.

## Struktur
```
source/           evaluasi.md, jawaban.md  (sumber soal & kunci)
scripts/build_questions.py   parse source -> backend/data/*.json (+ cek kunci di dua file)
backend/app/      main.py (API), core.py (penilaian, keamanan), db.py
backend/data/     questions.json (publik), answer_key.json (HANYA dibaca backend)
backend/create_admin.py
frontend/         HTML/CSS/JS statis, tanpa build. Disajikan oleh backend (same-origin)
schema.sql        skema PostgreSQL
tests/test_core.py
```
Stack: FastAPI + psycopg 3 + openpyxl, PostgreSQL, frontend vanilla JS (tanpa Node/Vite saat deploy).

## Setup lokal
```bash
python -m venv .venv && source .venv/bin/activate
pip install -r requirements.txt
createdb quiz                                   # atau pakai database cloud (Neon/Supabase)
cp .env.example .env                            # isi DATABASE_URL dan SECRET_KEY
set -a; source .env; set +a
psql "$DATABASE_URL" -f schema.sql
python scripts/build_questions.py
cd backend && python create_admin.py admin      # password diminta interaktif; membaca .env dari root
uvicorn app.main:app --env-file ../.env --host 0.0.0.0 --port 8000 # 1 worker (rate limit in-memory)
```
Di PowerShell dari root project: aktifkan environment Python backend, lalu jalankan `python .\backend\create_admin.py admin`.
Peserta: `http://localhost:8000/` - Admin: `http://localhost:8000/admin.html`

Tes logika: `python tests/test_core.py`

## Ubah soal / kunci
Edit `source/evaluasi.md` dan `source/jawaban.md`, jalankan `python scripts/build_questions.py`, restart backend. Skrip berhenti dengan pesan jika format salah atau kunci di dua file berbeda. Ubah soal sebelum evaluasi dibuka; mengubah setelah ada jawaban tersimpan dapat mengubah makna jawaban lama.

## Penilaian
Evaluasi memiliki batas waktu 250 detik (10 detik per soal). Countdown tetap berjalan saat halaman dimuat ulang. Ketika waktu habis, jawaban yang tersimpan dikirim otomatis; soal kosong dihitung salah. Nilai = jawaban benar / 25 x 100 (bobot sama, sesuai catatan penilaian di file soal), dihitung di backend.

Untuk database yang sudah ada, jalankan ulang `schema.sql` agar kolom waktu timer ditambahkan. Perubahan skema ini aman dijalankan berulang.

## Izin mengulang
Dashboard > "Izinkan mengulang". Sesi lama tidak dihapus (menjadi riwayat; jika masih berjalan statusnya menjadi Dihentikan). Saat peserta memasukkan nama yang sama, dibuat attempt baru. Tercatat di `audit_logs`.
Peserta yang kehilangan sesi (ganti HP/browser) ditangani dengan tombol yang sama.

## Ganti password admin
Admin yang sudah login dapat memilih **Ubah password** dari dashboard. Masukkan password saat ini dan password baru minimal 10 karakter; perubahan disimpan sebagai hash. Jika password saat ini terlupa, gunakan `python .\backend\create_admin.py USERNAME` dari root proyek untuk meresetnya.

## Hapus data peserta
Dashboard membedakan **Hapus hasil** (satu percobaan) dan **Hapus peserta** (peserta, semua percobaan, dan jawaban). Penghapusan peserta permanen dan meminta konfirmasi; log audit lama direduksi agar tidak menyimpan nama peserta.

## Backup
`pg_dump "$DATABASE_URL" > backup-$(date +%F).sql`. Neon/Supabase juga punya backup/restore bawaan; cek batas retensi paket gratis.

## Deploy gratis (Render + Neon/Supabase)
1. Buat database Postgres di Neon atau Supabase, salin connection string (harus ada `sslmode=require`).
2. Jalankan `schema.sql` di SQL editor mereka.
3. Dari laptop: set `DATABASE_URL` ke string itu, lalu `python backend/create_admin.py admin`.
4. Push project ke repo GitHub **private** (berisi `answer_key.json`; jangan publik). Commit juga `backend/data/*.json`.
5. Render > New > Blueprint > pilih repo (memakai `render.yaml`). Isi `DATABASE_URL`. `SECRET_KEY` dibuat otomatis.
6. Layanan gratis Render tidur setelah 15 menit tanpa trafik: buka link sendiri ~5 menit sebelum evaluasi.
7. Di Render, `CORS_ORIGINS` dibiarkan kosong (frontend disajikan backend). GitHub Pages tidak dipakai.

## Keterbatasan
- Tanpa login, identitas = nama yang diketik. Sistem TIDAK bisa mencegah orang memakai nama orang lain atau mendaftar lebih dulu atas nama orang lain. Admin dapat mereset.
- Kemajuan disimpan di token browser; lanjut sesi hanya di browser yang sama (atau lewat admin).
