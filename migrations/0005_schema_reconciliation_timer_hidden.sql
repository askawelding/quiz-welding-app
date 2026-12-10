-- 0005_schema_reconciliation_timer_hidden.sql
-- Rekonsiliasi drift schema production (audit read-only 2026-12-10).
-- Production sudah punya kolom ini (ditambah manual); repo belum mencatatnya.
-- Aman untuk DB baru/lokal kosong. Jangan dijalankan ke production yang sudah punya kolom.

ALTER TABLE attempts ADD COLUMN timer_limit_ms INTEGER;
ALTER TABLE participants ADD COLUMN is_hidden INTEGER NOT NULL DEFAULT 0;
