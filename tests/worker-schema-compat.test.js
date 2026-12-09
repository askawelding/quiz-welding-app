import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import worker, {
  adminAttemptDetail,
  adminAttempts,
  adminSettings,
} from "../worker/index.js";

const TOKEN = "token-schema-compat";

// Adapter tipis D1 di atas SQLite asli (database terpisah per test, bukan production).
function makeD1(db) {
  const prepare = (sql) => {
    let params = [];
    const statement = {
      sql,
      get values() {
        return params;
      },
      bind(...args) {
        params = args;
        return statement;
      },
      async first() {
        const row = db.prepare(sql).get(...params);
        return row ?? null;
      },
      async all() {
        return { results: db.prepare(sql).all(...params), meta: { changes: 0 } };
      },
      async run() {
        const info = db.prepare(sql).run(...params);
        return { meta: { changes: Number(info.changes) } };
      },
    };
    return statement;
  };
  return {
    prepare,
    async batch(statements) {
      db.exec("BEGIN");
      try {
        const results = statements.map(({ sql, values }) => {
          const statement = db.prepare(sql);
          if (
            /^\s*(SELECT|PRAGMA|WITH)\b/i.test(sql) ||
            /\bRETURNING\b/i.test(sql)
          ) {
            return { results: statement.all(...values), meta: { changes: 0 } };
          }
          const info = statement.run(...values);
          return { results: [], meta: { changes: Number(info.changes) } };
        });
        db.exec("COMMIT");
        return results;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
  };
}

function makeEnv({ withTimerLimitColumn }) {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE participants (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name_original TEXT NOT NULL,
      name_norm TEXT NOT NULL UNIQUE,
      department TEXT NOT NULL,
      first_attempt_available INTEGER NOT NULL DEFAULT 1,
      retry_allowed INTEGER NOT NULL DEFAULT 0,
      retry_granted_by TEXT,
      retry_granted_at INTEGER,
      created_at INTEGER NOT NULL,
      participant_code TEXT
    );
    CREATE TABLE attempts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      participant_id INTEGER NOT NULL,
      attempt_no INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'IN_PROGRESS',
      token_hash TEXT NOT NULL UNIQUE,
      started_at INTEGER NOT NULL,
      timer_started_at INTEGER,
      ${withTimerLimitColumn ? "timer_limit_ms INTEGER," : ""}
      finished_at INTEGER,
      score REAL,
      correct_count INTEGER,
      wrong_count INTEGER,
      UNIQUE (participant_id, attempt_no)
    );
    CREATE TABLE answers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      attempt_id INTEGER NOT NULL,
      question_id INTEGER NOT NULL,
      answer TEXT NOT NULL,
      is_correct INTEGER,
      UNIQUE (attempt_id, question_id)
    );
    CREATE TABLE quiz_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE question_sets (id INTEGER PRIMARY KEY, name TEXT UNIQUE, is_active INTEGER DEFAULT 0);
    CREATE TABLE question_questions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      set_id INTEGER NOT NULL,
      question_id INTEGER NOT NULL,
      text TEXT NOT NULL,
      options TEXT NOT NULL,
      answer TEXT NOT NULL,
      UNIQUE (set_id, question_id)
    );
    CREATE TABLE rate_hits (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      scope TEXT NOT NULL,
      client_ip TEXT NOT NULL,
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
  `);
  db.exec(`
    INSERT INTO participants
      (name_original, name_norm, department, first_attempt_available, retry_allowed, created_at, participant_code)
    VALUES ('Puji Utomo', 'puji utomo', 'Welding', 1, 0, 0, 'WD001'),
           ('Siti Aminah', 'siti aminah', 'Welding', 1, 0, 0, 'WD002');
    INSERT INTO quiz_settings (key, value) VALUES
      ('active_question_set_id', '1'),
      ('quiz_paused', 'false'),
      ('time_limit_ms', '600000');
    INSERT INTO question_sets (id, name, is_active) VALUES (1, 'Ujian 1', 1);
    INSERT INTO question_questions (set_id, question_id, text, options, answer)
      VALUES (1, 1, 'Soal tes?', '{"A":"a","B":"b","C":"c","D":"d"}', 'A');
  `);
  return { env: { DB: makeD1(db) }, db };
}

const request = (env, path, { method = "GET", token, body } = {}) =>
  worker.fetch(
    new Request(`https://quiz.test${path}`, {
      method,
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    env,
  );

async function startExam(env, participantCode = "WD001") {
  const response = await request(env, "/api/start", {
    method: "POST",
    body: { participant_code: participantCode },
  });
  assert.equal(response.status, 200);
  return (await response.json()).token;
}

const readState = async (env, token) => {
  const response = await request(env, "/api/attempt", { token });
  return { status: response.status, body: await response.json() };
};

const shiftTimer = (db, seconds) =>
  db
    .prepare(
      "UPDATE attempts SET timer_started_at = timer_started_at - ? WHERE id = 1",
    )
    .run(seconds * 1000);

test("schema lengkap: limit 10 menit tersimpan per attempt dan tidak berakhir di menit ke-7", async () => {
  const { env, db } = makeEnv({ withTimerLimitColumn: true });
  const token = await startExam(env);

  const row = db
    .prepare("SELECT timer_limit_ms FROM attempts WHERE id = 1")
    .get();
  assert.equal(row.timer_limit_ms, 600000);
  assert.equal(
    db
      .prepare("SELECT COUNT(*) AS total FROM quiz_settings WHERE key LIKE 'attempt_limit_ms:%'")
      .get().total,
    0,
  );

  shiftTimer(db, 7 * 60);
  const { status, body } = await readState(env, token);
  assert.equal(status, 200);
  assert.equal(body.status, "IN_PROGRESS");
  assert.ok(
    body.remaining_ms > 170000 && body.remaining_ms <= 180000,
    `sisa waktu 3 menit, dapat ${body.remaining_ms}ms`,
  );

  const auto = await request(env, "/api/attempt/submit", {
    method: "POST",
    token,
    body: { auto: true },
  });
  assert.equal(auto.status, 409);
  assert.equal((await auto.json()).detail.code, "TIME_REMAINING");
});

test("schema lengkap: auto-submit setelah habis menilai jawaban yang dikirim", async () => {
  const { env, db } = makeEnv({ withTimerLimitColumn: true });
  const token = await startExam(env);

  const saved = await request(env, "/api/attempt/answers", {
    method: "PUT",
    token,
    body: { question_id: 1, answer: "A" },
  });
  assert.equal(saved.status, 200);

  shiftTimer(db, 601);
  const auto = await request(env, "/api/attempt/submit", {
    method: "POST",
    token,
    body: { auto: true },
  });
  assert.equal(auto.status, 200);

  const row = db.prepare("SELECT status, score FROM attempts WHERE id = 1").get();
  assert.equal(row.status, "COMPLETED");
  assert.equal(row.score, 100);
});

test("tanpa kolom: fallback quiz_settings dan snapshot per attempt dipakai", async () => {
  const { env, db } = makeEnv({ withTimerLimitColumn: false });
  const token = await startExam(env);

  const snapshot = db
    .prepare("SELECT value FROM quiz_settings WHERE key = 'attempt_limit_ms:1'")
    .get();
  assert.equal(snapshot.value, "600000");

  const settingsResponse = await adminSettings(env, "admin");
  const settings = await settingsResponse.json();
  assert.equal(settings.settings.time_limit_ms, "600000");
  assert.equal(
    Object.keys(settings.settings).some((key) =>
      key.startsWith("attempt_limit_ms:"),
    ),
    false,
  );

  shiftTimer(db, 7 * 60);
  const { body } = await readState(env, token);
  assert.equal(body.status, "IN_PROGRESS");
  assert.ok(
    body.remaining_ms > 170000 && body.remaining_ms <= 180000,
    `sisa waktu 3 menit, dapat ${body.remaining_ms}ms`,
  );

  const auto = await request(env, "/api/attempt/submit", {
    method: "POST",
    token,
    body: { auto: true },
  });
  assert.equal(auto.status, 409);
  assert.equal((await auto.json()).detail.code, "TIME_REMAINING");
});

test("tanpa kolom: perubahan setting admin tidak memperpendek attempt berjalan", async () => {
  const { env, db } = makeEnv({ withTimerLimitColumn: false });
  const token = await startExam(env);
  shiftTimer(db, 7 * 60);

  db.prepare("UPDATE quiz_settings SET value = '300000' WHERE key = 'time_limit_ms'").run();

  const first = await readState(env, token);
  const second = await readState(env, token);
  assert.equal(first.body.status, "IN_PROGRESS");
  assert.equal(second.body.status, "IN_PROGRESS");
  assert.ok(first.body.remaining_ms > 170000 && first.body.remaining_ms <= 180000);
  assert.ok(second.body.remaining_ms <= first.body.remaining_ms);
  assert.equal(
    db
      .prepare("SELECT value FROM quiz_settings WHERE key = 'attempt_limit_ms:1'")
      .get().value,
    "600000",
  );
});

test("tanpa kolom: auto-submit setelah waktu server habis tetap menilai jawaban", async () => {
  const { env, db } = makeEnv({ withTimerLimitColumn: false });
  const token = await startExam(env);

  const saved = await request(env, "/api/attempt/answers", {
    method: "PUT",
    token,
    body: { question_id: 1, answer: "A" },
  });
  assert.equal(saved.status, 200);

  shiftTimer(db, 601);
  const auto = await request(env, "/api/attempt/submit", {
    method: "POST",
    token,
    body: { auto: true },
  });
  assert.equal(auto.status, 200);

  const row = db.prepare("SELECT status, score FROM attempts WHERE id = 1").get();
  assert.equal(row.status, "COMPLETED");
  assert.equal(row.score, 100);

  const review = await request(env, "/api/result", { token });
  const result = await review.json();
  assert.equal(result.review[0].answer, "A");
});

test("tanpa kolom: attempt lama tanpa snapshot memakai setting, bukan default 5 menit", async () => {
  const { env, db } = makeEnv({ withTimerLimitColumn: false });
  const token = TOKEN;
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(token),
  );
  const tokenHash = Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  const now = Date.now();
  const inserted = db.prepare(
    `INSERT INTO attempts
      (participant_id, attempt_no, status, token_hash, started_at, timer_started_at)
     VALUES (2, 1, 'IN_PROGRESS', ?, ?, ?)`,
  ).run(tokenHash, now - 120000, now - 120000);
  const attemptId = Number(inserted.lastInsertRowid);

  const { body } = await readState(env, token);
  assert.equal(body.status, "IN_PROGRESS");
  assert.ok(
    body.remaining_ms > 470000 && body.remaining_ms <= 480000,
    `sisa waktu 8 menit, dapat ${body.remaining_ms}ms`,
  );
  assert.equal(
    db
      .prepare("SELECT value FROM quiz_settings WHERE key = ?")
      .get(`attempt_limit_ms:${attemptId}`).value,
    "600000",
  );
});

for (const withTimerLimitColumn of [true, false]) {
  test(`admin list & detail kompatibel (kolom ${withTimerLimitColumn ? "ada" : "tidak ada"})`, async () => {
    const { env } = makeEnv({ withTimerLimitColumn });
    const token = await startExam(env);

    const listResponse = await adminAttempts(
      new URL("https://quiz.test/api/admin/attempts?page=1&size=10"),
      env,
    );
    assert.equal(listResponse.status, 200);
    const list = await listResponse.json();
    assert.equal(list.total, 1);
    assert.equal(list.rows[0].status, "IN_PROGRESS");
    assert.equal("timer_limit_ms" in list.rows[0], false);

    const detailResponse = await adminAttemptDetail(1, env);
    assert.equal(detailResponse.status, 200);
    const detail = await detailResponse.json();
    assert.equal(detail.status, "IN_PROGRESS");
    assert.equal(detail.review.length, 1);

    const state = await readState(env, token);
    assert.equal(state.body.status, "IN_PROGRESS");
  });
}
