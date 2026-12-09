import assert from "node:assert/strict";
import test from "node:test";
import worker from "../worker/index.js";

const QUESTIONS = [
  {
    question_id: 1,
    text: "Soal tes?",
    options: '{"A":"a","B":"b","C":"c","D":"d"}',
    answer: "A",
  },
];

async function hashToken(token) {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(token),
  );
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

async function makeEnv({ ageMs, timerLimitMs = 600000, answers = [], settings = {} } = {}) {
  const token = `token-${ageMs}-${timerLimitMs}`;
  const timerStartedAt = Date.now() - ageMs;
  const attempt = {
    id: 1,
    participant_id: 1,
    attempt_no: 1,
    status: "IN_PROGRESS",
    token_hash: await hashToken(token),
    started_at: timerStartedAt,
    timer_started_at: timerStartedAt,
    timer_limit_ms: timerLimitMs,
    finished_at: null,
    score: null,
    correct_count: null,
    wrong_count: null,
    name_original: "Puji Utomo",
    department: "Welding",
  };
  const stored = new Map(answers.map((row) => [row.question_id, row.answer]));
  const state = {
    settings: {
      active_question_set_id: "1",
      quiz_paused: "false",
      time_limit_ms: String(timerLimitMs),
      ...settings,
    },
    inserts: [],
  };

  const statement = (sql) => {
    let values = [];
    return {
      sql,
      get values() {
        return values;
      },
      bind(...args) {
        values = args;
        return this;
      },
      async first() {
        if (sql.includes("WHERE a.token_hash = ?"))
          return values[0] === attempt.token_hash ? { ...attempt } : null;
        if (sql === "SELECT value FROM quiz_settings WHERE key = ?")
          return state.settings[values[0]] === undefined
            ? null
            : { value: state.settings[values[0]] };
        if (sql === "SELECT timer_started_at, timer_limit_ms FROM attempts WHERE id = ?")
          return {
            timer_started_at: attempt.timer_started_at,
            timer_limit_ms: attempt.timer_limit_ms,
          };
        if (sql === "SELECT status FROM attempts WHERE id = ?")
          return { status: attempt.status };
        if (sql === "SELECT id FROM participants WHERE participant_code = ?")
          return { id: 1 };
        throw new Error(`Unexpected first(): ${sql}`);
      },
      async all() {
        if (sql === "PRAGMA table_info(attempts)")
          return { results: [{ name: "timer_limit_ms" }] };
        if (sql.includes("FROM question_questions"))
          return { results: QUESTIONS };
        if (sql.includes("FROM answers WHERE attempt_id = ?"))
          return {
            results: [...stored].map(([question_id, answer]) => ({
              question_id,
              answer,
            })),
          };
        throw new Error(`Unexpected all(): ${sql}`);
      },
      async run() {
        return { meta: { changes: 1 } };
      },
    };
  };

  const env = {
    DB: {
      prepare: statement,
      async batch(statements) {
        const results = [];
        for (const item of statements) {
          if (item.sql.startsWith("INSERT INTO attempts")) {
            state.inserts.push({ sql: item.sql, values: [...item.values] });
            results.push({ results: [{ id: attempt.id }], meta: { changes: 1 } });
          } else if (item.sql.startsWith("UPDATE answers")) {
            results.push({ meta: { changes: stored.size } });
          } else if (item.sql.startsWith("UPDATE participants")) {
            results.push({ meta: { changes: 1 } });
          } else if (item.sql.startsWith("UPDATE attempts SET status = 'COMPLETED'")) {
            const [finishedAt, score, correct, wrong, id, onlyIfExpired, limit, time] =
              item.values;
            const canFinish =
              id === attempt.id &&
              attempt.status === "IN_PROGRESS" &&
              (!onlyIfExpired || attempt.timer_started_at + limit <= time);
            if (canFinish) {
              Object.assign(attempt, {
                status: "COMPLETED",
                finished_at: finishedAt,
                score,
                correct_count: correct,
                wrong_count: wrong,
              });
            }
            results.push({ meta: { changes: canFinish ? 1 : 0 } });
          } else {
            throw new Error(`Unexpected batch(): ${item.sql}`);
          }
        }
        return results;
      },
    },
  };
  return { attempt, env, token, state };
}

const getState = (fixture) =>
  worker.fetch(
    new Request("https://quiz.test/api/attempt", {
      headers: { Authorization: `Bearer ${fixture.token}` },
    }),
    fixture.env,
  );

const submit = (fixture, body) =>
  worker.fetch(
    new Request("https://quiz.test/api/attempt/submit", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${fixture.token}`,
        "Content-Type": "application/json",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    fixture.env,
  );

test("ujian 10 menit masih berjalan pada menit ke-7", async () => {
  const fixture = await makeEnv({ ageMs: 7 * 60 * 1000, timerLimitMs: 600000 });
  const response = await getState(fixture);
  const state = await response.json();

  assert.equal(response.status, 200);
  assert.equal(state.status, "IN_PROGRESS");
  assert.ok(
    state.remaining_ms > 170000 && state.remaining_ms <= 180000,
    `sisa waktu sekitar 3 menit, dapat ${state.remaining_ms}ms`,
  );
  assert.equal(fixture.attempt.status, "IN_PROGRESS");
});

test("reload setelah 7 menit melanjutkan sisa waktu, bukan mengulang durasi", async () => {
  const fixture = await makeEnv({ ageMs: 7 * 60 * 1000, timerLimitMs: 600000 });
  const timerStartedAt = fixture.attempt.timer_started_at;

  const first = await (await getState(fixture)).json();
  const second = await (await getState(fixture)).json();

  assert.equal(first.status, "IN_PROGRESS");
  assert.equal(second.status, "IN_PROGRESS");
  assert.ok(second.remaining_ms <= first.remaining_ms);
  assert.ok(second.remaining_ms <= 180000);
  assert.equal(fixture.attempt.timer_started_at, timerStartedAt);
  assert.equal(fixture.attempt.timer_limit_ms, 600000);
});

test("auto-submit sebelum waktu server habis ditolak", async () => {
  const fixture = await makeEnv({
    ageMs: 7 * 60 * 1000,
    timerLimitMs: 600000,
    answers: [{ question_id: 1, answer: "A" }],
  });
  const response = await submit(fixture, { auto: true });
  const body = await response.json();

  assert.equal(response.status, 409);
  assert.equal(body.detail.code, "TIME_REMAINING");
  assert.ok(body.detail.remaining_ms > 0);
  assert.equal(fixture.attempt.status, "IN_PROGRESS");
});

test("auto-submit setelah waktu server habis menilai jawaban tersimpan", async () => {
  const fixture = await makeEnv({
    ageMs: 601000,
    timerLimitMs: 600000,
    answers: [{ question_id: 1, answer: "A" }],
  });
  const response = await submit(fixture, { auto: true });

  assert.equal(response.status, 200);
  assert.equal(fixture.attempt.status, "COMPLETED");
  assert.equal(fixture.attempt.score, 100);
});

test("submit manual sebelum waktu habis tetap dapat dilakukan", async () => {
  const fixture = await makeEnv({
    ageMs: 60000,
    timerLimitMs: 600000,
    answers: [{ question_id: 1, answer: "A" }],
  });
  const response = await submit(fixture);

  assert.equal(response.status, 200);
  assert.equal(fixture.attempt.status, "COMPLETED");
});

test("attempt baru memakai durasi yang dipilih admin", async () => {
  const fixture = await makeEnv({
    ageMs: 0,
    settings: { time_limit_ms: "600000" },
  });
  const response = await worker.fetch(
    new Request("https://quiz.test/api/start", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ participant_code: "WD001" }),
    }),
    fixture.env,
  );

  assert.equal(response.status, 200);
  assert.equal(fixture.state.inserts.length, 1);
  assert.ok(
    fixture.state.inserts[0].values.includes(600000),
    "timer_limit_ms attempt harus 600000",
  );
});

test("durasi tersimpan dalam satuan salah tidak memperpendek ujian", async () => {
  const fixture = await makeEnv({
    ageMs: 0,
    settings: { time_limit_ms: "10" },
  });
  const response = await worker.fetch(
    new Request("https://quiz.test/api/start", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ participant_code: "WD001" }),
    }),
    fixture.env,
  );

  assert.equal(response.status, 200);
  assert.ok(
    fixture.state.inserts[0].values.includes(300000),
    "nilai tidak valid harus jatuh ke default, bukan 10ms",
  );
});
