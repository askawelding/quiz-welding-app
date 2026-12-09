import assert from "node:assert/strict";
import test from "node:test";
import worker from "../worker/index.js";

async function attemptFixture(ageMs, answers = []) {
  const token = `attempt-${ageMs}-test-token`;
  const tokenDigest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(token),
  );
  const tokenHash = Array.from(new Uint8Array(tokenDigest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  const timerStartedAt = Date.now() - ageMs;
  const attempt = {
    id: 1,
    participant_id: 1,
    attempt_no: 1,
    status: "IN_PROGRESS",
    token_hash: tokenHash,
    started_at: timerStartedAt,
    timer_started_at: timerStartedAt,
    timer_limit_ms: 300000,
    name_original: "Puji Utomo",
    department: "Welding",
    score: null,
  };
  const makeStatement = (sql) => {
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
        if (sql.includes("WHERE a.token_hash = ?")) {
          return values[0] === tokenHash ? { ...attempt } : null;
        }
        if (sql === "SELECT status FROM attempts WHERE id = ?") {
          return { status: attempt.status };
        }
        if (sql === "SELECT value FROM quiz_settings WHERE key = ?") {
          if (values[0] === "active_question_set_id") return { value: "1" };
          return { value: "false" };
        }
        throw new Error(`Unexpected first() query: ${sql}`);
      },
      async all() {
        if (sql.includes("FROM question_questions")) {
          return {
            results: [
              {
                question_id: 1,
                text: "Soal tes?",
                options: '{"A":"a","B":"b","C":"c","D":"d"}',
                answer: "A",
              },
            ],
          };
        }
        if (sql.includes("FROM answers WHERE attempt_id = ?")) {
          return { results: answers };
        }
        throw new Error(`Unexpected all() query: ${sql}`);
      },
    };
  };
  const env = {
    DB: {
      prepare: makeStatement,
      async batch(statements) {
        const results = [];
        for (const statement of statements) {
          if (statement.sql.startsWith("UPDATE answers")) {
            results.push({ meta: { changes: answers.length } });
          } else if (statement.sql.startsWith("UPDATE attempts")) {
            const [finishedAt, score, correct, wrong, id, onlyIfExpired, limit, time] =
              statement.values;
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
            throw new Error(`Unexpected batch query: ${statement.sql}`);
          }
        }
        return results;
      },
    },
  };
  return { attempt, env, token };
}

async function getAttemptState({ env, token }) {
  return worker.fetch(
    new Request("https://quiz.test/api/attempt", {
      headers: { Authorization: `Bearer ${token}` },
    }),
    env,
  );
}

test("expired attempt is graded when questions are not loaded yet", async () => {
  const cold = await import(`../worker/index.js?cold=${Date.now()}`);
  const fixture = await attemptFixture(400_000, [
    { question_id: 1, answer: "A" },
  ]);

  assert.equal(
    await cold.completeAttempt(fixture.attempt, fixture.env, true),
    true,
  );
  assert.equal(fixture.attempt.status, "COMPLETED");
  assert.equal(fixture.attempt.score, 100);
});

test("expired attempt is finalized when its saved session is reopened", async () => {
  const fixture = await attemptFixture(400_000, [
    { question_id: 1, answer: "A" },
  ]);
  const response = await getAttemptState(fixture);

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { status: "COMPLETED" });
  assert.equal(fixture.attempt.status, "COMPLETED");
  assert.ok(fixture.attempt.finished_at);
  assert.ok(Number.isFinite(fixture.attempt.score));
});

test("a session still has time at four minutes and thirty seconds", async () => {
  const response = await getAttemptState(await attemptFixture(270_000));
  const state = await response.json();

  assert.equal(response.status, 200);
  assert.equal(state.status, "IN_PROGRESS");
  assert.ok(state.remaining_ms > 25_000 && state.remaining_ms <= 30_000);
});
