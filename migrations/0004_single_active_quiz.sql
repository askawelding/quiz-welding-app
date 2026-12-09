-- Hanya satu ujian yang boleh aktif. Ujian aktif = yang tercatat di quiz_settings.
UPDATE question_sets
SET is_active = 0
WHERE id NOT IN (
  SELECT CAST(value AS INTEGER) FROM quiz_settings WHERE key = 'active_question_set_id'
);

CREATE UNIQUE INDEX IF NOT EXISTS question_sets_single_active
ON question_sets (is_active) WHERE is_active = 1;
