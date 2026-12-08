# Design Doc: Quiz App Enhanced Features

**Date**: 2026-12-07
**Status**: Draft for review

---

## Intent & Why

Quiz app saat ini hanya punya satu set soal hardcoden di Worker. Admin tidak bisa:
- Mengubah batas waktu test secara dinamis.
- Menambah user manual tanpa upload Excel (hanya import Excel).
- Mematikan quiz sementara untuk maintenance.
- Menambahkan/mengubah soal (ujian baru).

Fitur-fitur ini diperlukan untuk:
- Fleksibilitas pengaturan (timer, status quiz).
- Kemudahan manajemen user (add manual + sync dengan import Excel).
- Kemampuan pemeliharaan (pause quiz mid-evaluation).
- Manajemen konten soal (ujian banyak, edit/delete, import per set).

## Goals

1. Timer bisa diubah lewat admin dashboard → berlaku bagi attempt baru, user sedang menjawab setelah perubahan bisa diminta untuk ulang quiz.
2. Admin bisa tambah user manual tanpa import Excel, dengan ID participant_code auto-generate (prefix + 3-digit sequence), sync dengan logika import Excel.
3. Tombol pause/resume quiz: saat ON (paused), NEW attempts tidak bisa di-start, timer existing tidak tersimpan/set timer ke 0. Saat OFF (normal), quiz normal kembali.
4. Sistem multi-ujian: semua soal saat ini menjadi "Ujian 1" (default aktif). Admin bisa import .txt per set (soal + kunci di satu file), active exam bisa di-toggle ON/OFF. Admin bisa edit/delete soal per ujian. Fitur ini memindahkan soal dari JSON bundled ke database D1 (bukan temp trial/PostgreSQL).
5. Admin roster: tambah toggle Hide/Show per user, pagination tetap 50 per halaman.
6. Semua data sync dengan database (D1 di Worker).

## Non-Goals (Anti-Goals)

1. Tidak memvalidasi format input secara built-in di frontend (validasi tetap di backend).
2. Tidak mengubah akun admin atau password flow yang sudah ada.
3. Tidak mendukung multi-deployment.
4. Tidak import .doc biner langsung (parser terbatas di Workers); support `.txt` + `.docx`. `.doc` lama harus di-convert admin ke `.docx`/`.txt` dulu.
5. Tidak memvalidasi kebenaran kunci jawaban otomatis (admin mengedit jika salah).

## Constraints

1. Cloudflare Workers runtime: D1 DB, native fetch, limited libraries (xlsx.js sudah ada untuk Excel, tanpa parser .doc native).
2. Migrasi sudah ada 25 soal menjadi standar baru (ujian 1 default).
3. Import Excel butuh xlsx.js, perlu test.
4. Import .txt butuh parser custom dalam Worker.

## Approaches

### 1. Timer Modification via Admin Dashboard

Keputusan: Tambah tabel `quiz_settings` dengan key-value untuk `time_limit_ms`. Read saat `startAttempt()` (NEW attempts) → update timer limit; tidak force-update attempt sedang berjalan.
Keputusan: Frontend admin tampilkan current time limit (detik), input number, save ke DB via PUT `/api/admin/settings`.
Keputusan: Perubahan hanya berlaku untuk attempt SETELAH tombol SAVE diklik.

### 2. Add User Manual

Keputusan: Tambah form di admin panel (nama, dept, tombol "Tambah"). Duplicate logika dari `importParticipants()`.
Keputusan: Kode auto-generate `participant_code`: prefix formulir (`WD` untuk welding, else 2 huruf terakhir dept di-compact) + 3-digit sequence per prefix. Sync manual dengan Excel.
Keputusan: Tambah backend endpoint POST `/api/admin/participants` yang panggil `addParticipant()`.

### 3. Pause/Resume Quiz

Keputusan: Tabel `quiz_settings` memiliki key `quiz_paused` (boolean default FALSE).
Keputusan: Pause logika:
  - Start attempt: `SELECT quiz_paused FROM quiz_settings` → jika paused → return 400 "Evaluasi sedang dalam mode maintenance."
  - Attempt existing yang sedang berjalan: token tetap valid, timer di-continue; setelah timer habis, jawaban tersimpan seperti normal.
Keputusan: Admin toggle tombol pause/resume di dashboard → update OR REPLACE `quiz_paused`.

### 4. Multiple Exams (Ujian / Question Sets)

Keputusan: Pindahkan soal dari JSON bundled di Worker ke database. 2 entitas utama:
  - `question_sets`: id, name (misal "Ujian 1"), is_active (boolean).
  - `question_questions`: set_id, id, text, options (array), answer (A/B/C/D).
Keputusan: Default saat migration: insert row "Ujian 1", copy 25 soal lama ke `question_questions` dengan `set_id = 1`, set `is_active = true`.
Keputusan: Import format: single .txt per set. Format per baris:
  - Baris nomor soal: `{{id}}. {{text}}`
  - Pilihan A: `[A] {{text}}`
  - Pilihan B: `[B] {{text}}`
  - Pilihan C: `[C] {{text}}`
  - Pilihan D: `[D] {{text}}`
  - Jawaban: `JAWABAN: A` (case sensitive sebutkan huruf besar)
Keputusan: Kunci jawaban tidak dipisah file (satu file soal + kunci) untuk mencegah misalignment; admin import gampang, error report saja kalau struktur salah.
Keputusan: Admin membuat/open ujian: upload .txt, nama baru, decode, INSERT ke `question_sets` dan `question_questions` jika sukses. Kalau set aktif sudah ada, INSERT jika attempt sedang berjalan fail; user diminta restart setelah nonactive ganti.
Keputusan: Edit/Delete soal: endpoint admin + form popup. Delete: DELETE dari `question_questions` dimana `set_id`, `id = target`. Edit: form modal yang mengedit text, options, answer.
Keputusan: Admin dashboard menampilkan daftar ujian dengan toggle ON/OFF, edit/delete per ujuan, dan tombol upload import (mode text) untuk ujuan aktif.

### 5. Hide User Feature in Roster

Keputusan: Tambah kolom `is_hidden` boolean di `participants` (default FALSE).
Keputusan: Filter `participants` endpoint menambah `WHERE is_hidden = FALSE`. Frontend menampilkan toggle visual "Show/Hide".
Keputusan: Pagination tetap 50 per halaman.

### 6. Data Synchronization

Keputusan: Semua data disimpan di D1 (bypass PostgreSQL trial).
Keputusan: Migration step: apply hanya yang baru di file SQL (migrations/)

---

## Implementation Details

### Migration SQL (migrations/0003-enhanced-quiz.sql)

```sql
-- 0003-enhanced-quiz.sql

-- Add is_hidden column to participants
ALTER TABLE participants ADD COLUMN IF NOT EXISTS is_hidden BOOLEAN NOT NULL DEFAULT FALSE;

-- Quiz settings table
CREATE TABLE IF NOT EXISTS quiz_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- Insert defaults
INSERT INTO quiz_settings (key, value) VALUES
  ('time_limit_ms', '300000'),        -- default 5 menit
  ('quiz_paused', FALSE),
  ('active_question_set_id', '1')     -- Ujian 1 aktif
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value;

-- Question sets table
CREATE TABLE IF NOT EXISTS question_sets (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  is_active BOOLEAN NOT NULL DEFAULT FALSE
);

-- Question questions table
CREATE TABLE IF NOT EXISTS question_questions (
  id SERIAL PRIMARY KEY,
  set_id INTEGER NOT NULL REFERENCES question_sets(id) ON DELETE CASCADE,
  question_id INTEGER NOT NULL,
  text TEXT NOT NULL,
  options JSONB NOT NULL DEFAULT '[]'::jsonb,
  answer CHAR(1) NOT NULL CHECK (answer IN ('A','B','C','D')),
  UNIQUE (set_id, question_id)
);

-- Insert default Ujian 1 (copy from existing questions.json)
-- Done via migration function or inline SQL per needs
```

### Worker Changes (worker/index.js)

- Import settings di route handler: `env.DB.prepare('SELECT value FROM quiz_settings WHERE key = ?').bind(key).first()`
- Add endpoint:
  - GET/PUT `/api/admin/settings`
  - POST `/api/admin/participants` (manual add)
  - GET / PUT `/api/admin/quizzes`
  - POST `/api/admin/quizzes/import`
  - DELETE `/api/admin/quizzes/{id}`
  - DELETE `/api/admin/quizzes/{id}/questions/{qid}`
- Load active exam: `SELECT * FROM question_questions WHERE question_id IN (SELECT question_id FROM question_sets WHERE is_active = TRUE)`
- Parser .txt internal function.

### Frontend Changes (frontend/admin.js + frontend/common.js)

- Modifikasi `dash()` building dan menampilkan tampilan split-roster + quizsettings + quizlist + form-pause-resume/quiz-toggle.
- Add manual user by opening modal with form.
- Add admin functions: `loadSettings()`, `saveSettings()`, `loadQuizzes()`, `importQuiz()`, `deleteQuiz()`, `deleteQuestion()`, `saveQuestion()`.
- Add toggle buttons and form fields: time limit input, quiz pause toggle, quiz active toggle, import button.

---

## Files to Modify

| File | Changes |
|------|---------|
| `migrations/0003-enhanced-quiz.sql` | New migration file |
| `worker/index.js` | New settings load, new admin endpoints, parse .txt function, ActiveExam selection logic |
| `frontend/admin.js` | New admin views & functions |
| `frontend/styles.css` | Minor modal/popup styling |
| `frontend/common.js` | Export API helper for admin backend calls |

---

## Testing Checklist

- [ ] Import baru manual user → check code generated SESUAI logic import.
- [ ] Pause ON → user tidak bisa start attempt → error message.
- [ ] Timer set → check new attempt timer sama value.
- [ ] Edit/Delete soal per ujian → database konsisten.
- [ ] Import .txt dengan format yang benar → rows tersimpan.
- [ ] Hide/Show user → user tersembunyi dari roster.
- [ ] Sync backend dengan DB: paste built data ke file .csv; compare expected.

---

*This design keeps scope minimal, reuses existing patterns, and factors Cloudflare Workers constraints. Implementation will follow after approval.*
