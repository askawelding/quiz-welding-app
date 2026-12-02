PRAGMA foreign_keys = ON;

CREATE TABLE participants (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name_original TEXT NOT NULL,
  name_norm TEXT NOT NULL UNIQUE,
  department TEXT NOT NULL,
  first_attempt_available INTEGER NOT NULL DEFAULT 1 CHECK (first_attempt_available IN (0, 1)),
  retry_allowed INTEGER NOT NULL DEFAULT 0 CHECK (retry_allowed IN (0, 1)),
  retry_granted_by TEXT,
  retry_granted_at INTEGER,
  created_at INTEGER NOT NULL
);

CREATE TABLE attempts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  participant_id INTEGER NOT NULL REFERENCES participants(id),
  attempt_no INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'IN_PROGRESS'
    CHECK (status IN ('IN_PROGRESS', 'COMPLETED', 'ABANDONED')),
  token_hash TEXT NOT NULL UNIQUE,
  started_at INTEGER NOT NULL,
  timer_started_at INTEGER,
  finished_at INTEGER,
  score REAL,
  correct_count INTEGER,
  wrong_count INTEGER,
  UNIQUE (participant_id, attempt_no)
);

CREATE INDEX ix_attempt_status ON attempts(status);
CREATE INDEX ix_attempt_participant_started ON attempts(participant_id, started_at);

CREATE TABLE answers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  attempt_id INTEGER NOT NULL REFERENCES attempts(id) ON DELETE CASCADE,
  question_id INTEGER NOT NULL,
  answer TEXT NOT NULL CHECK (answer IN ('A', 'B', 'C', 'D')),
  is_correct INTEGER CHECK (is_correct IS NULL OR is_correct IN (0, 1)),
  UNIQUE (attempt_id, question_id)
);

CREATE TABLE admins (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE audit_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  admin_username TEXT NOT NULL,
  action TEXT NOT NULL,
  participant_id INTEGER,
  detail TEXT,
  created_at INTEGER NOT NULL
);

CREATE INDEX ix_audit_created ON audit_logs(created_at);
CREATE INDEX ix_audit_participant ON audit_logs(participant_id);

CREATE TABLE csrf_tokens (
  token TEXT PRIMARY KEY,
  expires_at INTEGER NOT NULL
);

CREATE TABLE rate_hits (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  scope TEXT NOT NULL,
  client_ip TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX ix_rate_hits_window ON rate_hits(scope, client_ip, created_at);
