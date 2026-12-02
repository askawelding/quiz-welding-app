-- PostgreSQL 14+. Jalankan sekali (psql atau SQL editor Neon/Supabase): psql "$DATABASE_URL" -f schema.sql
CREATE TABLE IF NOT EXISTS participants (
  id INT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  participant_code VARCHAR(20),
  name_original VARCHAR(100) NOT NULL,
  name_norm VARCHAR(100) NOT NULL UNIQUE,
  department VARCHAR(100) NOT NULL,
  retry_allowed BOOLEAN NOT NULL DEFAULT FALSE,
  retry_granted_by VARCHAR(50),
  retry_granted_at TIMESTAMP,
  created_at TIMESTAMP NOT NULL DEFAULT (now() AT TIME ZONE 'utc')
);

ALTER TABLE participants ADD COLUMN IF NOT EXISTS participant_code VARCHAR(20);
WITH prefixes AS (
  SELECT
    id,
    CASE
      WHEN lower(trim(department)) LIKE 'welding%' THEN 'WD'
      ELSE upper(substr(regexp_replace(trim(department), '[^[:alnum:]]', '', 'g') || 'X', 1, 2))
    END AS prefix
  FROM participants
  WHERE participant_code IS NULL
),
ranked AS (
  SELECT
    id,
    prefix,
    row_number() OVER (PARTITION BY prefix ORDER BY id) AS sequence
  FROM prefixes
),
existing AS (
  SELECT
    left(participant_code, 2) AS prefix,
    max(substring(participant_code FROM 3)::integer) AS sequence
  FROM participants
  WHERE participant_code ~ '^[A-Z]{2}[0-9]+$'
  GROUP BY left(participant_code, 2)
)
UPDATE participants AS participant
SET participant_code = ranked.prefix || lpad(
  (coalesce(existing.sequence, 0) + ranked.sequence)::text,
  3,
  '0'
)
FROM ranked
LEFT JOIN existing USING (prefix)
WHERE participant.id = ranked.id;
ALTER TABLE participants ALTER COLUMN participant_code SET NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS ux_participants_code ON participants(participant_code);

CREATE TABLE IF NOT EXISTS attempts (
  id INT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  participant_id INT NOT NULL REFERENCES participants(id),
  attempt_no INT NOT NULL,
  status VARCHAR(12) NOT NULL DEFAULT 'IN_PROGRESS' CHECK (status IN ('IN_PROGRESS','COMPLETED','ABANDONED')),
  token_hash CHAR(64) NOT NULL UNIQUE,
  started_at TIMESTAMP NOT NULL DEFAULT (now() AT TIME ZONE 'utc'),
  timer_started_at TIMESTAMP,
  finished_at TIMESTAMP,
  score NUMERIC(5,2),
  correct_count INT,
  wrong_count INT,
  UNIQUE (participant_id, attempt_no)
);
ALTER TABLE attempts ADD COLUMN IF NOT EXISTS timer_started_at TIMESTAMP;
CREATE INDEX IF NOT EXISTS ix_attempt_status ON attempts(status);

CREATE TABLE IF NOT EXISTS answers (
  id INT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  attempt_id INT NOT NULL REFERENCES attempts(id) ON DELETE CASCADE,
  question_id INT NOT NULL,
  answer CHAR(1) NOT NULL CHECK (answer IN ('A','B','C','D')),
  is_correct BOOLEAN,
  UNIQUE (attempt_id, question_id)
);

CREATE TABLE IF NOT EXISTS admins (
  id INT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  username VARCHAR(50) NOT NULL UNIQUE,
  password_hash VARCHAR(255) NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT (now() AT TIME ZONE 'utc')
);

CREATE TABLE IF NOT EXISTS audit_logs (
  id INT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  admin_username VARCHAR(50) NOT NULL,
  action VARCHAR(50) NOT NULL,
  participant_id INT,
  detail VARCHAR(255),
  created_at TIMESTAMP NOT NULL DEFAULT (now() AT TIME ZONE 'utc')
);
CREATE INDEX IF NOT EXISTS ix_audit_created ON audit_logs(created_at);
