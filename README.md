# Evaluasi Point Check Mesin SS-E

Kuis online tanpa login. Peserta mencari dan memilih nama yang terdaftar; departemen terisi otomatis. Admin mengelola daftar peserta, izin mengulang, dan ekspor Excel.

## Struktur
```
worker/           Cloudflare Worker (API backend, D1)
frontend/         HTML/CSS/JS statis, tanpa build. Disajikan Worker (same-origin)
migrations/       Migrasi D1 (skema + seed soal ke database)
tests/            Uji unit Node (node --test)
wrangler.jsonc    Konfigurasi Wrangler / D1
package.json      Dependensi & skrip (dev, deploy, db:remote, admin:create)
```
Soal dan kunci jawaban hanya tersimpan di database D1 (tabel `question_sets` dan `question_questions`), tidak ada file JSON yang dikomit ke repo.

## Setup lokal
```bash
npm install
npx wrangler login
npx wrangler d1 create quiz-welding   # salin database_id ke wrangler.jsonc
npx wrangler secret put SECRET_KEY    # nilai acak minimal 32 karakter
npm run db:local
npm run admin:create -- admin
npm test
npm run dev
```
Peserta: `http://localhost:8787/` - Admin: `http://localhost:8787/admin.html`

## Ubah soal / kunci
Soal dan kunci hanya di database D1. Ubah melalui admin dashboard ("Edit Soal") atau impor file .docx/.txt baru; data langsung ditulis ke tabel `question_questions`. Ubah soal sebelum evaluasi dibuka; mengubah setelah ada jawaban tersimpan dapat mengubah makna jawaban lama.

## Penilaian
Evaluasi memiliki batas waktu 250 detik (10 detik per soal). Countdown tetap berjalan saat halaman dimuat ulang. Ketika waktu habis, jawaban yang tersimpan dikirim otomatis; soal kosong dihitung salah. Nilai = jawaban benar / 25 x 100 (bobot sama, sesuai catatan penilaian di file soal), dihitung di backend.

Untuk database PostgreSQL yang sudah ada, jalankan ulang `schema.sql` agar kolom waktu timer dan ID peserta ditambahkan. Perubahan skema ini aman dijalankan berulang. Pada D1, terapkan migrasi dengan `npm run db:local` atau `npm run db:remote`.

## Daftar peserta dan impor Excel
Hanya admin yang sudah login dapat mengimpor daftar melalui bagian **Daftar peserta** di dashboard. Unggah file `.xlsx` dengan data di sheet pertama dan header **Nama** serta **Departemen** pada baris pertama. ID dibuat otomatis per kode departemen: **Welding** memakai `WD` (contoh `WD001`), sedangkan departemen lain memakai dua huruf alfanumerik pertamanya; nomor berurutan untuk setiap kode. Nama yang sudah terdaftar (termasuk beda kapitalisasi/spasi) dilewati, dan baris tidak valid dilaporkan.

Peserta mencari namanya di halaman awal lalu memilih hasil yang benar; hanya ID peserta terdaftar yang dapat memulai kuis, termasuk jika endpoint dipanggil langsung. Departemen diisi otomatis dari data daftar. Peserta lama di database memperoleh ID ketika skema/migrasi diperbarui.

## Izin mengulang
Dashboard > "Izinkan mengulang". Sesi lama tidak dihapus (menjadi riwayat; jika masih berjalan statusnya menjadi Dihentikan). Saat peserta yang sama memilih namanya, dibuat attempt baru. Tercatat di `audit_logs`.
Peserta yang kehilangan sesi (ganti HP/browser) ditangani dengan tombol yang sama.

## Ganti password admin
Admin yang sudah login dapat memilih **Ubah password** dari dashboard. Masukkan password saat ini dan password baru minimal 10 karakter; perubahan disimpan sebagai hash. Untuk backend PostgreSQL lokal, reset dengan `python .\backend\create_admin.py USERNAME`. Untuk Worker yang sudah deploy, reset dengan `npm run admin:create -- --remote USERNAME`.

## Hapus data peserta
Dashboard membedakan **Hapus hasil** (satu percobaan) dan **Hapus peserta** (peserta, semua percobaan, dan jawaban). Penghapusan peserta permanen dan meminta konfirmasi; log audit lama direduksi agar tidak menyimpan nama peserta.

## Backup
Untuk database PostgreSQL sumber: `pg_dump "$DATABASE_URL" > backup.sql`. Untuk D1 remote: `npx wrangler d1 export quiz-welding --remote --output=backup.sql`. Simpan backup di tempat privat; file ekspor dapat berisi data peserta.

## Deploy Cloudflare Workers + D1

Worker menyajikan frontend dan API pada satu origin; soal dan kunci jawaban hanya di database D1, tidak ada file kunci yang dikomit ke repo.

1. Pasang dependensi dan autentikasi ke akun Cloudflare:
   ```powershell
   npm install
   npx wrangler login
   ```
2. Buat database D1:
   ```powershell
   npx wrangler d1 create quiz-welding
   ```
   Salin `database_id` dari output ke `database_id` pada `wrangler.jsonc`.
3. Terapkan skema:
   ```powershell
   npm run db:remote
   ```
4. Tambahkan rahasia Worker. Gunakan nilai acak minimal 32 karakter; jangan commit atau bagikan nilainya:
   ```powershell
   npx wrangler secret put SECRET_KEY
   ```
5. Untuk mempertahankan database PostgreSQL lama, pastikan `DATABASE_URL` di `.env` menunjuk ke database online yang lama, lalu jalankan:
   ```powershell
   .\.venv\Scripts\python.exe .\scripts\migrate_postgres_to_d1.py
   ```
   Skrip meminta password admin lama secara tersembunyi untuk mengubah hash scrypt menjadi format PBKDF2-SHA256 yang didukung Worker. Setelah memeriksa bahwa D1 baru masih kosong selain skema, impor satu kali:
   ```powershell
   npx wrangler d1 execute quiz-welding --remote --file=.\migration-export.sql
   ```
   File ekspor berisi data peserta dan hash password; jangan commit atau bagikan. Hapus setelah impor dan verifikasi berhasil. Jangan impor ulang ke database yang sudah berisi data.
6. Jika tidak memindahkan data, buat admin baru:
   ```powershell
   npm run admin:create -- --remote admin
   ```
7. Deploy:
   ```powershell
   npm run deploy
   ```
   Buka URL `workers.dev` yang ditampilkan Wrangler. Jika akun Cloudflare meminta verifikasi metode pembayaran, jangan lanjutkan bila ingin menghindarinya; persyaratan akun dapat berbeda.

Untuk tes lokal, buat nilai rahasia dengan `node -e "console.log(require('node:crypto').randomBytes(48).toString('base64url'))"`, simpan sebagai `SECRET_KEY=<nilai>` di `.dev.vars`, jalankan `npm run db:local`, buat admin lokal dengan `npm run admin:create -- admin`, lalu `npm run dev`. Uji unit dapat dijalankan dengan `npm test`.

## Keterbatasan
- Tanpa login, identitas = nama yang diketik. Sistem TIDAK bisa mencegah orang memakai nama orang lain atau mendaftar lebih dulu atas nama orang lain. Admin dapat mereset.
- Kemajuan disimpan di token browser; lanjut sesi hanya di browser yang sama (atau lewat admin).
