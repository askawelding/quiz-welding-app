import questions from "../backend/data/questions.json" with { type: "json" };
import rawAnswerKey from "../backend/data/answer_key.json" with { type: "json" };
import {
  createWorkbook,
  parseParticipantWorkbook,
  ParticipantWorkbookError,
} from "./xlsx.js";

const questionIds = questions.map((question) => question.id);
const answerKey = Object.fromEntries(
  Object.entries(rawAnswerKey).map(([id, answer]) => [Number(id), answer]),
);
const questionById = new Map(questions.map((question) => [question.id, question]));
const TIME_LIMIT_MS = 5 * 60 * 1000;
const MSG_DONE =
  "Anda sudah pernah mengikuti evaluasi ini. Jika ingin melakukan pengulangan, silakan hubungi administrator.";
const MSG_PROGRESS =
  "Evaluasi dengan nama ini sedang berjalan. Lanjutkan di perangkat/browser yang sama. Jika tidak bisa melanjutkan, hubungi administrator.";
const encoder = new TextEncoder();

class ApiError extends Error {
  constructor(status, detail) {
    super(typeof detail === "string" ? detail : "Permintaan tidak dapat diproses.");
    this.status = status;
    this.detail = detail;
  }
}

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...headers,
    },
  });
}

function fail(status, detail) {
  throw new ApiError(status, detail);
}

function cleanDisplay(value) {
  return value.normalize("NFKC").replace(/\s+/gu, " ").trim();
}

function normalizeName(value) {
  return cleanDisplay(value)
    .toLowerCase()
    .replace(/ß/g, "ss")
    .replace(/ς/g, "σ");
}

function departmentPrefix(value) {
  const compact = cleanDisplay(value).replace(/[^\p{L}\p{N}]/gu, "");
  if (compact.toLowerCase().startsWith("welding")) return "WD";
  return Array.from(compact.toUpperCase()).slice(0, 2).join("").padEnd(2, "X");
}

function validString(value, min, max) {
  return typeof value === "string" && value.length >= min && value.length <= max;
}

async function requestJson(request) {
  try {
    const body = await request.json();
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      fail(422, "Data tidak valid.");
    }
    return body;
  } catch (error) {
    if (error instanceof ApiError) throw error;
    fail(422, "Data tidak valid.");
  }
}

function timestampIso(timestamp) {
  return timestamp === null || timestamp === undefined
    ? null
    : new Date(timestamp).toISOString();
}

function remainingTimeMs(timerStartedAt, now = Date.now()) {
  return Math.max(0, timerStartedAt + TIME_LIMIT_MS - now);
}

function clientIp(request) {
  return request.headers.get("CF-Connecting-IP") || "unknown";
}

async function rateLimit(request, env, scope, limit) {
  const now = Date.now();
  const ip = clientIp(request);
  const result = await env.DB.prepare(
    `INSERT INTO rate_hits (scope, client_ip, created_at)
     SELECT ?, ?, ?
     WHERE (SELECT COUNT(*) FROM rate_hits
       WHERE scope = ? AND client_ip = ? AND created_at > ?) < ?`,
  )
    .bind(scope, ip, now, scope, ip, now - 60000, limit)
    .run();
  if (!result.meta.changes) {
    fail(429, "Terlalu banyak permintaan. Coba lagi sebentar.");
  }
  if (Math.random() < 0.02) {
    await env.DB.prepare("DELETE FROM rate_hits WHERE created_at <= ?")
      .bind(now - 86400000)
      .run();
  }
}

function bytesToHex(bytes) {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function hexToBytes(hex) {
  if (!/^(?:[0-9a-f]{2})+$/i.test(hex)) return null;
  return Uint8Array.from(hex.match(/.{2}/g), (byte) => Number.parseInt(byte, 16));
}

function encodeBase64Url(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}

function decodeBase64Url(value) {
  const base64 = value.replace(/-/g, "+").replace(/_/g, "/");
  return Uint8Array.from(atob(base64), (character) => character.charCodeAt(0));
}

async function digestHex(value) {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(value));
  return bytesToHex(new Uint8Array(digest));
}

function getSecret(env) {
  if (typeof env.SECRET_KEY !== "string" || env.SECRET_KEY.length < 32) {
    throw new Error("SECRET_KEY wajib diisi (minimal 32 karakter).");
  }
  return encoder.encode(env.SECRET_KEY);
}

async function signAdminBody(body, env) {
  const key = await crypto.subtle.importKey(
    "raw",
    getSecret(env),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return new Uint8Array(
    await crypto.subtle.sign("HMAC", key, encoder.encode(body)),
  );
}

async function createAdminToken(username, env) {
  const hours = Number(env.ADMIN_TOKEN_HOURS || 8);
  const body = encodeBase64Url(
    encoder.encode(
      JSON.stringify({ u: username, exp: Math.floor(Date.now() / 1000 + hours * 3600) }),
    ),
  );
  return `${body}.${bytesToHex(await signAdminBody(body, env))}`;
}

async function verifyAdminToken(token, env) {
  try {
    const separator = token.lastIndexOf(".");
    if (separator <= 0) return null;
    const body = token.slice(0, separator);
    const signature = hexToBytes(token.slice(separator + 1));
    if (!signature) return null;
    const key = await crypto.subtle.importKey(
      "raw",
      getSecret(env),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["verify"],
    );
    const valid = await crypto.subtle.verify(
      "HMAC",
      key,
      signature,
      encoder.encode(body),
    );
    if (!valid) return null;
    const payload = JSON.parse(new TextDecoder().decode(decodeBase64Url(body)));
    return typeof payload.u === "string" && payload.exp > Date.now() / 1000
      ? payload.u
      : null;
  } catch (error) {
    if (error instanceof Error && error.message.includes("SECRET_KEY")) throw error;
    return null;
  }
}

function constantTimeEqual(left, right) {
  if (typeof left !== "string" || typeof right !== "string") return false;
  let difference = left.length ^ right.length;
  const maxLength = Math.max(left.length, right.length);
  for (let index = 0; index < maxLength; index += 1) {
    difference |= (left.charCodeAt(index) || 0) ^ (right.charCodeAt(index) || 0);
  }
  return difference === 0;
}

async function hashPassword(password) {
  const iterations = 100000;
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(password),
    "PBKDF2",
    false,
    ["deriveBits"],
  );
  const hash = new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: "PBKDF2", hash: "SHA-256", salt, iterations },
      key,
      256,
    ),
  );
  return `pbkdf2$${iterations}$${bytesToHex(salt)}$${bytesToHex(hash)}`;
}

async function verifyPassword(password, stored) {
  const [scheme, iterationText, saltText, hashText] = stored.split("$");
  const iterations = Number(iterationText);
  const salt = hexToBytes(saltText);
  const expected = hexToBytes(hashText);
  if (
    scheme !== "pbkdf2" ||
    !Number.isInteger(iterations) ||
    iterations < 10000 ||
    iterations > 100000 ||
    !salt ||
    !expected
  ) {
    return false;
  }
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(password),
    "PBKDF2",
    false,
    ["deriveBits"],
  );
  const actual = new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: "PBKDF2", hash: "SHA-256", salt, iterations },
      key,
      expected.length * 8,
    ),
  );
  return constantTimeEqual(bytesToHex(actual), bytesToHex(expected));
}

function bearer(request) {
  const authorization = request.headers.get("Authorization");
  if (!authorization || !authorization.startsWith("Bearer ")) {
    fail(401, "Tidak diizinkan.");
  }
  return authorization.slice(7);
}

async function requireAdmin(request, env) {
  const username = await verifyAdminToken(bearer(request), env);
  if (!username) fail(401, "Sesi admin berakhir. Login ulang.");
  return username;
}

async function requireAdminCsrf(request, env) {
  const username = await requireAdmin(request, env);
  const headerToken = request.headers.get("X-CSRF-Token");
  const cookie = request.headers.get("Cookie") || "";
  const cookieToken = cookie
    .split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith("csrf_token="))
    ?.slice("csrf_token=".length);
  if (!constantTimeEqual(cookieToken, headerToken)) {
    fail(403, "CSRF token tidak valid.");
  }
  const csrf = await env.DB.prepare(
    "SELECT token FROM csrf_tokens WHERE token = ? AND expires_at > ?",
  )
    .bind(cookieToken, Date.now())
    .first();
  if (!csrf) fail(403, "CSRF token tidak valid.");
  return username;
}

async function getAttempt(request, env) {
  const tokenHash = await digestHex(bearer(request));
  const attempt = await env.DB.prepare(
    `SELECT a.*, p.name_original, p.department
     FROM attempts a JOIN participants p ON p.id = a.participant_id
     WHERE a.token_hash = ?`,
  )
    .bind(tokenHash)
    .first();
  if (!attempt) fail(401, "Sesi tidak valid.");
  return attempt;
}

async function ensureTimerStarted(attempt, env) {
  if (attempt.timer_started_at !== null) return attempt.timer_started_at;
  const now = Date.now();
  await env.DB.prepare(
    "UPDATE attempts SET timer_started_at = ? WHERE id = ? AND timer_started_at IS NULL",
  )
    .bind(now, attempt.id)
    .run();
  const row = await env.DB.prepare("SELECT timer_started_at FROM attempts WHERE id = ?")
    .bind(attempt.id)
    .first();
  return row.timer_started_at;
}

async function completeAttempt(attempt, env, onlyIfExpired = false) {
  const timerStartedAt = await ensureTimerStarted(attempt, env);
  const now = Date.now();
  const expired = remainingTimeMs(timerStartedAt, now) === 0;
  if (onlyIfExpired && !expired) return false;

  const saved = await env.DB.prepare(
    "SELECT question_id, answer FROM answers WHERE attempt_id = ?",
  )
    .bind(attempt.id)
    .all();
  const answers = Object.fromEntries(
    saved.results.map((row) => [row.question_id, row.answer]),
  );
  let correct = 0;
  for (const id of questionIds) {
    if (answers[id] === answerKey[id]) correct += 1;
  }
  const score = Math.round((correct / questions.length) * 10000) / 100;
  const finishedAt = Math.min(now, timerStartedAt + TIME_LIMIT_MS);
  const cases = questionIds.map(() => "WHEN ? THEN ?").join(" ");
  const bindings = questionIds.flatMap((id) => [
    id,
    answers[id] === answerKey[id] ? 1 : 0,
  ]);
  const statements = [];
  if (saved.results.length) {
    statements.push(
      env.DB.prepare(
        `UPDATE answers SET is_correct = CASE question_id ${cases} ELSE 0 END
         WHERE attempt_id = ?`,
      ).bind(...bindings, attempt.id),
    );
  }
  statements.push(
    env.DB.prepare(
      `UPDATE attempts SET status = 'COMPLETED', finished_at = ?, score = ?,
       correct_count = ?, wrong_count = ?
       WHERE id = ? AND status = 'IN_PROGRESS'
         AND (? = 0 OR timer_started_at + ? <= ?)`,
    ).bind(
      finishedAt,
      score,
      correct,
      questions.length - correct,
      attempt.id,
      onlyIfExpired ? 1 : 0,
      TIME_LIMIT_MS,
      now,
    ),
  );
  const result = await env.DB.batch(statements);
  if (result[result.length - 1].meta.changes) return true;

  const current = await env.DB.prepare("SELECT status FROM attempts WHERE id = ?")
    .bind(attempt.id)
    .first();
  return current?.status === "COMPLETED";
}

async function startAttempt(request, env) {
  await rateLimit(request, env, "start", 20);
  const body = await requestJson(request);
  if (!validString(body.participant_code, 5, 20)) {
    fail(422, "Data tidak valid.");
  }
  const participantCode = body.participant_code.trim().toUpperCase();
  const token = encodeBase64Url(crypto.getRandomValues(new Uint8Array(32)));
  const tokenHash = await digestHex(token);
  const now = Date.now();
  const batch = await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO attempts
       (participant_id, attempt_no, status, token_hash, started_at, timer_started_at)
       SELECT p.id, COALESCE(MAX(a.attempt_no), 0) + 1, 'IN_PROGRESS', ?, ?, ?
       FROM participants p LEFT JOIN attempts a ON a.participant_id = p.id
       WHERE p.participant_code = ?
         AND (p.first_attempt_available = 1 OR p.retry_allowed = 1)
       GROUP BY p.id
       RETURNING id`,
    ).bind(tokenHash, now, now, participantCode),
    env.DB.prepare(
      `UPDATE participants SET first_attempt_available = 0, retry_allowed = 0
       WHERE participant_code = ?
       AND (first_attempt_available = 1 OR retry_allowed = 1)
       AND EXISTS (SELECT 1 FROM attempts WHERE token_hash = ?)`,
    ).bind(participantCode, tokenHash),
  ]);
  if (batch[0].results?.length) return json({ token });

  const participant = await env.DB.prepare(
    "SELECT id FROM participants WHERE participant_code = ?",
  )
    .bind(participantCode)
    .first();
  if (!participant) fail(404, "Peserta tidak terdaftar. Hubungi administrator.");

  let previous = await env.DB.prepare(
    `SELECT a.id, a.status, a.timer_started_at
     FROM participants p JOIN attempts a ON a.participant_id = p.id
     WHERE p.participant_code = ? ORDER BY a.attempt_no DESC LIMIT 1`,
  )
    .bind(participantCode)
    .first();
  if (
    previous?.status === "IN_PROGRESS" &&
    previous.timer_started_at !== null &&
    remainingTimeMs(previous.timer_started_at) === 0
  ) {
    await completeAttempt(previous, env, true);
    previous = await env.DB.prepare(
      `SELECT a.status FROM participants p JOIN attempts a ON a.participant_id = p.id
       WHERE p.participant_code = ? ORDER BY a.attempt_no DESC LIMIT 1`,
    )
      .bind(participantCode)
      .first();
  }
  if (previous?.status === "IN_PROGRESS") {
    fail(409, { code: "IN_PROGRESS", message: MSG_PROGRESS });
  }
  fail(409, { code: "COMPLETED", message: MSG_DONE });
}

async function findParticipants(url, env) {
  const query = normalizeName(url.searchParams.get("q") || "").replace(/[%_]/g, "");
  if (query.length < 2) return json({ rows: [] });
  const rows = await env.DB.prepare(
    `SELECT participant_code, name_original, department
     FROM participants WHERE name_norm LIKE ? ORDER BY name_norm LIMIT 20`,
  )
    .bind(`%${query}%`)
    .all();
  return json({ rows: rows.results });
}

async function adminParticipants(url, env) {
  const query = normalizeName(url.searchParams.get("q") || "").replace(/[%_]/g, "");
  const clause = query ? "WHERE name_norm LIKE ?" : "";
  const bindings = query ? [`%${query}%`] : [];
  const total = await env.DB.prepare(
    `SELECT COUNT(*) AS total FROM participants ${clause}`,
  )
    .bind(...bindings)
    .first();
  const rows = await env.DB.prepare(
    `SELECT id AS participant_id, participant_code, name_original, department
     FROM participants ${clause} ORDER BY name_norm LIMIT 50`,
  )
    .bind(...bindings)
    .all();
  return json({ total: total.total, rows: rows.results });
}

async function importParticipants(request, env, username) {
  const contentLength = Number(request.headers.get("Content-Length") || 0);
  if (contentLength > 5 * 1024 * 1024) fail(413, "Ukuran file maksimal 5 MB.");
  const bytes = new Uint8Array(await request.arrayBuffer());
  if (!bytes.length || bytes.length > 5 * 1024 * 1024) {
    fail(422, "File Excel kosong atau melebihi 5 MB.");
  }
  let records;
  try {
    records = parseParticipantWorkbook(bytes);
  } catch (error) {
    if (error instanceof ParticipantWorkbookError) fail(422, error.message);
    throw error;
  }
  if (records.length > 5000) fail(422, "Maksimal 5.000 baris peserta per impor.");

  const current = await env.DB.prepare(
    "SELECT participant_code, name_norm FROM participants",
  ).all();
  const names = new Set(current.results.map((row) => row.name_norm));
  const sequences = new Map();
  for (const row of current.results) {
    const match = /^([A-Z]{2})(\d+)$/.exec(row.participant_code || "");
    if (match) {
      sequences.set(
        match[1],
        Math.max(sequences.get(match[1]) || 0, Number(match[2])),
      );
    }
  }

  const prepared = [];
  const rejected = [];
  const fileNames = new Set();
  for (const record of records) {
    const name = cleanDisplay(record.name);
    const department = cleanDisplay(record.department);
    if (
      name.length < 3 ||
      name.length > 100 ||
      department.length < 2 ||
      department.length > 100
    ) {
      rejected.push(record.row);
      continue;
    }
    const nameNorm = normalizeName(name);
    if (names.has(nameNorm) || fileNames.has(nameNorm)) continue;
    fileNames.add(nameNorm);
    const prefix = departmentPrefix(department);
    const next = (sequences.get(prefix) || 0) + 1;
    sequences.set(prefix, next);
    prepared.push({
      name,
      nameNorm,
      department,
      participantCode: `${prefix}${String(next).padStart(3, "0")}`,
    });
  }

  let imported = 0;
  for (let index = 0; index < prepared.length; index += 100) {
    const rows = prepared.slice(index, index + 100);
    const batch = await env.DB.batch(
      rows.map((row) =>
        env.DB.prepare(
          `INSERT INTO participants
           (participant_code, name_original, name_norm, department, created_at)
           VALUES (?, ?, ?, ?, ?)`,
        ).bind(
          row.participantCode,
          row.name,
          row.nameNorm,
          row.department,
          Date.now(),
        ),
      ),
    );
    imported += batch.reduce((total, result) => total + result.meta.changes, 0);
  }
  await env.DB.prepare(
    `INSERT INTO audit_logs (admin_username, action, detail, created_at)
     VALUES (?, 'IMPORT_PARTICIPANTS', ?, ?)`,
  )
    .bind(
      username,
      `${imported} peserta ditambahkan; ${records.length - imported - rejected.length} duplikat dilewati; ${rejected.length} baris tidak valid`,
      Date.now(),
    )
    .run();
  return json({
    imported,
    skipped: records.length - imported - rejected.length,
    rejected_count: rejected.length,
  });
}

async function attemptState(request, env) {
  const attempt = await getAttempt(request, env);
  if (attempt.status !== "IN_PROGRESS") return json({ status: attempt.status });
  const timerStartedAt = await ensureTimerStarted(attempt, env);
  if (remainingTimeMs(timerStartedAt) === 0) {
    await completeAttempt(attempt, env, true);
    const current = await env.DB.prepare("SELECT status FROM attempts WHERE id = ?")
      .bind(attempt.id)
      .first();
    return json({ status: current?.status || "ABANDONED" });
  }
  const saved = await env.DB.prepare(
    "SELECT question_id, answer FROM answers WHERE attempt_id = ?",
  )
    .bind(attempt.id)
    .all();
  const answers = Object.fromEntries(
    saved.results.map((row) => [row.question_id, row.answer]),
  );
  return json({
    status: "IN_PROGRESS",
    name: attempt.name_original,
    department: attempt.department,
    questions,
    answers,
    remaining_ms: remainingTimeMs(timerStartedAt),
  });
}

async function saveAnswer(request, env) {
  await rateLimit(request, env, "save", 240);
  const body = await requestJson(request);
  if (
    !Number.isInteger(body.question_id) ||
    !questionById.has(body.question_id) ||
    !["A", "B", "C", "D"].includes(body.answer)
  ) {
    fail(422, "Soal atau jawaban tidak valid.");
  }
  const attempt = await getAttempt(request, env);
  if (attempt.status !== "IN_PROGRESS") fail(409, "Evaluasi sudah selesai.");
  const timerStartedAt = await ensureTimerStarted(attempt, env);
  if (remainingTimeMs(timerStartedAt) === 0) {
    fail(409, { code: "TIME_EXPIRED", message: "Waktu evaluasi telah habis." });
  }
  const result = await env.DB.prepare(
    `INSERT INTO answers (attempt_id, question_id, answer)
     SELECT id, ?, ? FROM attempts
     WHERE id = ? AND status = 'IN_PROGRESS' AND timer_started_at + ? > ?
     ON CONFLICT(attempt_id, question_id) DO UPDATE SET answer = excluded.answer`,
  )
    .bind(
      body.question_id,
      body.answer,
      attempt.id,
      TIME_LIMIT_MS,
      Date.now(),
    )
    .run();
  if (!result.meta.changes) fail(409, "Evaluasi sudah selesai.");
    return json({ ok: true });
}

async function submitAttempt(request, env) {
  await rateLimit(request, env, "submit", 20);
  const attempt = await getAttempt(request, env);
  if (attempt.status === "COMPLETED") return json({ ok: true });
  if (attempt.status !== "IN_PROGRESS") fail(409, "Sesi tidak aktif.");
  const timerStartedAt = await ensureTimerStarted(attempt, env);
  const expired = remainingTimeMs(timerStartedAt) === 0;
  const saved = await env.DB.prepare(
    "SELECT question_id, answer FROM answers WHERE attempt_id = ?",
  )
    .bind(attempt.id)
    .all();
  const answers = Object.fromEntries(
    saved.results.map((row) => [row.question_id, row.answer]),
  );
  const missing = questionIds.filter((id) => !Object.hasOwn(answers, id));
  if (missing.length && !expired) {
    fail(422, { message: "Masih ada soal yang belum dijawab.", missing });
  }
  if (!(await completeAttempt(attempt, env, expired))) {
    fail(409, "Sesi tidak aktif.");
  }
  return json({ ok: true });
}

function reviewRows(answers) {
  return questions.map((question) => {
    const answer = answers[question.id] ?? null;
    return {
      id: question.id,
      text: question.text,
      options: question.options,
      answer,
      correct: answerKey[question.id],
      is_correct: answer === answerKey[question.id],
    };
  });
}

async function result(request, env) {
  const attempt = await getAttempt(request, env);
  if (attempt.status !== "COMPLETED") fail(409, "Evaluasi belum selesai.");
  const saved = await env.DB.prepare(
    "SELECT question_id, answer FROM answers WHERE attempt_id = ?",
  )
    .bind(attempt.id)
    .all();
  const answers = Object.fromEntries(
    saved.results.map((row) => [row.question_id, row.answer]),
  );
  const timerStartedAt = attempt.timer_started_at ?? attempt.started_at;
  const durationSeconds = Math.trunc(
    (attempt.finished_at - timerStartedAt) / 1000,
  );
  return json({
    name: attempt.name_original,
    department: attempt.department,
    started_at: timestampIso(attempt.started_at),
    finished_at: timestampIso(attempt.finished_at),
    duration_seconds: durationSeconds,
    score: Number(attempt.score),
    total: questions.length,
    correct: attempt.correct_count,
    wrong: attempt.wrong_count,
    percent: Number(attempt.score),
    review: reviewRows(answers),
  });
}

async function adminLogin(request, env) {
  await rateLimit(request, env, "login", 8);
  const body = await requestJson(request);
  if (!validString(body.username, 1, 50) || !validString(body.password, 1, 200)) {
    fail(422, "Data tidak valid.");
  }
  const admin = await env.DB.prepare(
    "SELECT id, username, password_hash FROM admins WHERE username = ?",
  )
    .bind(body.username)
    .first();
  const fallbackHash =
    "pbkdf2$100000$00000000000000000000000000000000$0000000000000000000000000000000000000000000000000000000000000000";
  const passwordValid = await verifyPassword(
    body.password,
    admin?.password_hash || fallbackHash,
  );
  if (!admin || !passwordValid) {
    fail(401, "Username atau password salah.");
  }
  const hours = Number(env.ADMIN_TOKEN_HOURS || 8);
  if (!Number.isFinite(hours) || hours <= 0) {
    throw new Error("ADMIN_TOKEN_HOURS harus berupa angka positif.");
  }
  const token = await createAdminToken(admin.username, env);
  const csrfToken = encodeBase64Url(crypto.getRandomValues(new Uint8Array(32)));
  const maxAge = Math.floor(hours * 3600);
  await env.DB.batch([
    env.DB.prepare("DELETE FROM csrf_tokens WHERE expires_at <= ?").bind(Date.now()),
    env.DB.prepare("INSERT INTO csrf_tokens (token, expires_at) VALUES (?, ?)").bind(
      csrfToken,
      Date.now() + maxAge * 1000,
    ),
  ]);
  const secure = new URL(request.url).protocol === "https:" ? "; Secure" : "";
  return json(
    { token },
    200,
    {
      "Set-Cookie": `csrf_token=${csrfToken}; Path=/; Max-Age=${maxAge}; SameSite=Lax${secure}`,
    },
  );
}

async function changeAdminPassword(request, env, username) {
  await rateLimit(request, env, "password-change", 5);
  const body = await requestJson(request);
  if (
    !validString(body.current_password, 1, 200) ||
    !validString(body.new_password, 10, 200)
  ) {
    fail(422, "Password baru harus terdiri dari 10 sampai 200 karakter.");
  }
  const admin = await env.DB.prepare(
    "SELECT id, password_hash FROM admins WHERE username = ?",
  )
    .bind(username)
    .first();
  if (!admin) fail(401, "Akun admin tidak ditemukan. Login ulang.");
  if (!(await verifyPassword(body.current_password, admin.password_hash))) {
    fail(400, "Password saat ini tidak sesuai.");
  }
  if (await verifyPassword(body.new_password, admin.password_hash)) {
    fail(422, "Password baru harus berbeda dari password saat ini.");
  }
  const passwordHash = await hashPassword(body.new_password);
  const updated = await env.DB.prepare(
    "UPDATE admins SET password_hash = ? WHERE id = ? AND password_hash = ?",
  )
    .bind(passwordHash, admin.id, admin.password_hash)
    .run();
  if (!updated.meta.changes) fail(409, "Password admin berubah. Silakan coba lagi.");
  return json({ ok: true });
}

async function adminSummary(env) {
  const latest = await env.DB.prepare(
    `SELECT COUNT(*) AS started,
       SUM(CASE WHEN a.status = 'COMPLETED' THEN 1 ELSE 0 END) AS completed,
       AVG(CASE WHEN a.status = 'COMPLETED' THEN a.score END) AS avg_s,
       MAX(CASE WHEN a.status = 'COMPLETED' THEN a.score END) AS max_s,
       MIN(CASE WHEN a.status = 'COMPLETED' THEN a.score END) AS min_s
     FROM attempts a
     JOIN (SELECT participant_id, MAX(attempt_no) AS latest_no FROM attempts GROUP BY participant_id) l
       ON l.participant_id = a.participant_id AND l.latest_no = a.attempt_no`,
  ).first();
  const departments = await env.DB.prepare(
    "SELECT DISTINCT department FROM participants ORDER BY department",
  ).all();
  const round = (value) => (value === null ? null : Math.round(value * 100) / 100);
  const completed = Number(latest.completed || 0);
  const started = Number(latest.started || 0);
  return json({
    started,
    completed,
    not_completed: started - completed,
    avg: round(latest.avg_s),
    max: round(latest.max_s),
    min: round(latest.min_s),
    departments: departments.results.map((row) => row.department),
  });
}

function parseInteger(value, defaultValue, field) {
  if (value === null) return defaultValue;
  if (!/^-?\d+$/.test(value)) fail(422, `Parameter ${field} harus berupa bilangan bulat.`);
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) fail(422, `Parameter ${field} tidak valid.`);
  return parsed;
}

async function adminAttempts(url, env) {
  let page = parseInteger(url.searchParams.get("page"), 1, "page");
  let size = parseInteger(url.searchParams.get("size"), 20, "size");
  size = Math.max(1, Math.min(size, 100));
  page = Math.max(1, page);
  const where = [];
  const bindings = [];
  const query = url.searchParams.get("q") || "";
  const department = url.searchParams.get("department") || "";
  const status = url.searchParams.get("status") || "";
  if (query.trim()) {
    where.push("p.name_norm LIKE ?");
    bindings.push(
      `%${normalizeName(query).replace(/[%_]/g, "")}%`,
    );
  }
  if (department) {
    where.push("p.department = ?");
    bindings.push(department);
  }
  if (["IN_PROGRESS", "COMPLETED", "ABANDONED"].includes(status)) {
    where.push("a.status = ?");
    bindings.push(status);
  }
  const clause = where.length ? where.join(" AND ") : "1 = 1";
  const sortBy = {
    date_desc: "a.started_at DESC",
    date_asc: "a.started_at ASC",
    score_desc: "a.score IS NULL, a.score DESC",
    score_asc: "a.score IS NULL, a.score ASC",
  }[url.searchParams.get("sort")] || "a.started_at DESC";
  const loadCount = () =>
    env.DB.prepare(
      `SELECT COUNT(*) AS total FROM attempts a
       JOIN participants p ON p.id = a.participant_id WHERE ${clause}`,
    )
      .bind(...bindings)
      .first();
  const loadRows = () =>
    env.DB.prepare(
      `SELECT a.id, a.attempt_no, a.status, a.score, a.correct_count, a.wrong_count,
       a.started_at, a.finished_at, a.timer_started_at,
       p.id AS participant_id, p.name_original,
       p.department, p.retry_allowed
     FROM attempts a JOIN participants p ON p.id = a.participant_id
     WHERE ${clause} ORDER BY ${sortBy} LIMIT ? OFFSET ?`,
    )
      .bind(...bindings, size, (page - 1) * size)
      .all();
  let count = await loadCount();
  let rows = await loadRows();
  let refresh = false;
  for (const row of rows.results) {
    if (
      row.status === "IN_PROGRESS" &&
      row.timer_started_at !== null &&
      remainingTimeMs(row.timer_started_at) === 0
    ) {
      await completeAttempt(row, env, true);
      refresh = true;
    }
  }
  if (refresh) {
    [count, rows] = await Promise.all([loadCount(), loadRows()]);
  }
  return json({
    total: count.total,
    page,
    size,
    rows: rows.results.map(({ timer_started_at, ...row }) => ({
      ...row,
      score: row.score === null ? null : Number(row.score),
      started_at: timestampIso(row.started_at),
      finished_at: timestampIso(row.finished_at),
    })),
  });
}

async function adminAttemptDetail(attemptId, env) {
  let attempt = await env.DB.prepare(
    `SELECT a.*, p.name_original, p.department
     FROM attempts a JOIN participants p ON p.id = a.participant_id WHERE a.id = ?`,
  )
    .bind(attemptId)
    .first();
  if (!attempt) fail(404, "Tidak ditemukan.");
  if (
    attempt.status === "IN_PROGRESS" &&
    attempt.timer_started_at !== null &&
    remainingTimeMs(attempt.timer_started_at) === 0
  ) {
    await completeAttempt(attempt, env, true);
    attempt = await env.DB.prepare(
      `SELECT a.*, p.name_original, p.department
       FROM attempts a JOIN participants p ON p.id = a.participant_id WHERE a.id = ?`,
    )
      .bind(attemptId)
      .first();
  }
  const saved = await env.DB.prepare(
    "SELECT question_id, answer FROM answers WHERE attempt_id = ?",
  )
    .bind(attemptId)
    .all();
  const answers = Object.fromEntries(
    saved.results.map((row) => [row.question_id, row.answer]),
  );
  const timerStartedAt = attempt.timer_started_at ?? attempt.started_at;
  const durationSeconds =
    attempt.finished_at === null
      ? null
      : Math.trunc((attempt.finished_at - timerStartedAt) / 1000);
  return json({
    name: attempt.name_original,
    department: attempt.department,
    attempt_no: attempt.attempt_no,
    status: attempt.status,
    score: attempt.score === null ? null : Number(attempt.score),
    correct: attempt.correct_count,
    wrong: attempt.wrong_count,
    started_at: timestampIso(attempt.started_at),
    finished_at: timestampIso(attempt.finished_at),
    duration_seconds: durationSeconds,
    review: reviewRows(answers),
  });
}

async function allowRetry(request, participantId, env, adminUsername) {
  const participant = await env.DB.prepare(
    "SELECT id, name_original FROM participants WHERE id = ?",
  )
    .bind(participantId)
    .first();
  if (!participant) fail(404, "Peserta tidak ditemukan.");
  const active = await env.DB.prepare(
    "SELECT COUNT(*) AS total FROM attempts WHERE participant_id = ? AND status = 'IN_PROGRESS'",
  )
    .bind(participantId)
    .first();
  const now = Date.now();
  const update = await env.DB.batch([
    env.DB.prepare(
      "UPDATE attempts SET status = 'ABANDONED' WHERE participant_id = ? AND status = 'IN_PROGRESS'",
    ).bind(participantId),
    env.DB.prepare(
      "UPDATE participants SET retry_allowed = 1, retry_granted_by = ?, retry_granted_at = ? WHERE id = ?",
    ).bind(adminUsername, now, participantId),
    env.DB.prepare(
      `INSERT INTO audit_logs (admin_username, action, participant_id, detail, created_at)
       VALUES (?, 'ALLOW_RETRY', ?, ?, ?)`,
    ).bind(
      adminUsername,
      participantId,
      `${participant.name_original}; sesi berjalan dihentikan: ${active.total}; ip ${clientIp(request)}`,
      now,
    ),
  ]);
  if (!update[1].meta.changes) fail(404, "Peserta tidak ditemukan.");
  return json({ ok: true });
}

async function exportWorkbook(env) {
  const rows = await env.DB.prepare(
    `SELECT a.id, a.attempt_no, a.status, a.score, a.correct_count, a.wrong_count,
       a.started_at, p.name_original, p.department
     FROM attempts a JOIN participants p ON p.id = a.participant_id
     ORDER BY p.name_norm, a.attempt_no`,
  ).all();
  const saved = await env.DB.prepare(
    "SELECT attempt_id, question_id, answer FROM answers",
  ).all();
  const answerMap = new Map();
  for (const row of saved.results) {
    const answers = answerMap.get(row.attempt_id) || {};
    answers[row.question_id] = row.answer;
    answerMap.set(row.attempt_id, answers);
  }
  const offset = Number(env.EXPORT_UTC_OFFSET_HOURS || 7);
  if (!Number.isFinite(offset) || offset < -12 || offset > 14) {
    throw new Error("EXPORT_UTC_OFFSET_HOURS tidak valid.");
  }
  const attempts = rows.results.map((row) => ({
    ...row,
    score: row.score === null ? null : Number(row.score),
  }));
  const bytes = createWorkbook(attempts, answerMap, questions, answerKey, offset);
  return new Response(bytes, {
    headers: {
      "Content-Type":
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "Content-Disposition": 'attachment; filename="rekap-evaluasi.xlsx"',
      "Cache-Control": "no-store",
    },
  });
}

async function deleteAttempt(request, attemptId, env, adminUsername) {
  const attempt = await env.DB.prepare(
    `SELECT a.id, a.participant_id, a.status, p.name_original
     FROM attempts a JOIN participants p ON p.id = a.participant_id WHERE a.id = ?`,
  )
    .bind(attemptId)
    .first();
  if (!attempt) fail(404, "Tidak ditemukan.");
  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare("DELETE FROM answers WHERE attempt_id = ?").bind(attemptId),
    env.DB.prepare("DELETE FROM attempts WHERE id = ?").bind(attemptId),
    env.DB.prepare(
      `INSERT INTO audit_logs (admin_username, action, participant_id, detail, created_at)
       VALUES (?, 'DELETE_ATTEMPT', ?, ?, ?)`,
    ).bind(
      adminUsername,
      attempt.participant_id,
      `Hapus attempt ${attemptId} (${attempt.status}) - ${attempt.name_original} - ip ${clientIp(request)}`,
      now,
    ),
  ]);
  return json({ ok: true });
}

async function deleteParticipant(request, participantId, env, adminUsername) {
  const participant = await env.DB.prepare(
    "SELECT id FROM participants WHERE id = ?",
  )
    .bind(participantId)
    .first();
  if (!participant) fail(404, "Peserta tidak ditemukan.");
  const count = await env.DB.prepare(
    "SELECT COUNT(*) AS total FROM attempts WHERE participant_id = ?",
  )
    .bind(participantId)
    .first();
  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare(
      "UPDATE audit_logs SET participant_id = NULL, detail = 'Data peserta terkait dihapus' WHERE participant_id = ?",
    ).bind(participantId),
    env.DB.prepare(
      "DELETE FROM answers WHERE attempt_id IN (SELECT id FROM attempts WHERE participant_id = ?)",
    ).bind(participantId),
    env.DB.prepare("DELETE FROM attempts WHERE participant_id = ?").bind(participantId),
    env.DB.prepare("DELETE FROM participants WHERE id = ?").bind(participantId),
    env.DB.prepare(
      `INSERT INTO audit_logs (admin_username, action, participant_id, detail, created_at)
       VALUES (?, 'DELETE_PARTICIPANT', NULL, ?, ?)`,
    ).bind(
      adminUsername,
      `Peserta #${participantId}; ${count.total} percobaan dihapus; ip ${clientIp(request)}`,
      now,
    ),
  ]);
  return json({ ok: true, deleted_attempts: count.total });
}

async function updateParticipant(request, participantId, env, adminUsername) {
  const body = await requestJson(request);
  if (!validString(body.name, 3, 100) || !validString(body.department, 2, 100)) {
    fail(422, "Nama dan departemen wajib diisi.");
  }
  const name = cleanDisplay(body.name);
  const department = cleanDisplay(body.department);
  if (name.length < 3 || department.length < 2) {
    fail(422, "Nama dan departemen terlalu pendek.");
  }
  const current = await env.DB.prepare(
    "SELECT name_original, department FROM participants WHERE id = ?",
  )
    .bind(participantId)
    .first();
  if (!current) fail(404, "Peserta tidak ditemukan.");
  const nameNorm = normalizeName(name);
  const duplicate = await env.DB.prepare(
    "SELECT id FROM participants WHERE name_norm = ? AND id != ?",
  )
    .bind(nameNorm, participantId)
    .first();
  if (duplicate) fail(409, "Nama tersebut sudah digunakan peserta lain.");

  const detail = `Ubah peserta: ${current.name_original} / ${current.department} -> ${name} / ${department}`.slice(
    0,
    250,
  );
  const now = Date.now();
  const result = await env.DB.batch([
    env.DB.prepare(
      "UPDATE participants SET name_original = ?, name_norm = ?, department = ? WHERE id = ?",
    ).bind(name, nameNorm, department, participantId),
    env.DB.prepare(
      `INSERT INTO audit_logs (admin_username, action, participant_id, detail, created_at)
       VALUES (?, 'UPDATE_PARTICIPANT', ?, ?, ?)`,
    ).bind(adminUsername, participantId, detail, now),
  ]);
  if (!result[0].meta.changes) fail(404, "Peserta tidak ditemukan.");
  return json({ ok: true });
}

async function route(request, env) {
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method;

  if (path === "/api/participants" && method === "GET") {
    return findParticipants(url, env);
  }
  if (path === "/api/start" && method === "POST") return startAttempt(request, env);
  if (path === "/api/attempt" && method === "GET") return attemptState(request, env);
  if (path === "/api/attempt/answers" && method === "PUT") {
    return saveAnswer(request, env);
  }
  if (path === "/api/attempt/submit" && method === "POST") {
    return submitAttempt(request, env);
  }
  if (path === "/api/result" && method === "GET") return result(request, env);
  if (path === "/api/admin/login" && method === "POST") {
    return adminLogin(request, env);
  }

  if (path.startsWith("/api/admin/")) {
    const username =
      method === "POST" || method === "PUT" || method === "DELETE"
        ? await requireAdminCsrf(request, env)
        : await requireAdmin(request, env);
    if (path === "/api/admin/password" && method === "POST") {
      return changeAdminPassword(request, env, username);
    }
    if (path === "/api/admin/summary" && method === "GET") {
      return adminSummary(env);
    }
    if (path === "/api/admin/participants" && method === "GET") {
      return adminParticipants(url, env);
    }
    if (path === "/api/admin/participants/import" && method === "POST") {
      return importParticipants(request, env, username);
    }
    if (path === "/api/admin/attempts" && method === "GET") {
      return adminAttempts(url, env);
    }
    if (path === "/api/admin/export.xlsx" && method === "GET") {
      return exportWorkbook(env);
    }
    const detailMatch = path.match(/^\/api\/admin\/attempts\/(\d+)$/);
    if (detailMatch && method === "GET") {
      return adminAttemptDetail(Number(detailMatch[1]), env);
    }
    const retryMatch = path.match(/^\/api\/admin\/participants\/(\d+)\/allow-retry$/);
    if (retryMatch && method === "POST") {
      return allowRetry(request, Number(retryMatch[1]), env, username);
    }
    const deleteAttemptMatch = path.match(/^\/api\/admin\/attempts\/(\d+)$/);
    if (deleteAttemptMatch && method === "DELETE") {
      return deleteAttempt(
        request,
        Number(deleteAttemptMatch[1]),
        env,
        username,
      );
    }
    const deleteParticipantMatch = path.match(
      /^\/api\/admin\/participants\/(\d+)$/,
    );
    if (deleteParticipantMatch && method === "DELETE") {
      return deleteParticipant(
        request,
        Number(deleteParticipantMatch[1]),
        env,
        username,
      );
    }
    if (deleteParticipantMatch && method === "PUT") {
      return updateParticipant(
        request,
        Number(deleteParticipantMatch[1]),
        env,
        username,
      );
    }
  }
  return json({ detail: "Tidak ditemukan." }, 404);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith("/api/")) {
      return env.ASSETS.fetch(request);
    }
    try {
      return await route(request, env);
    } catch (error) {
      if (error instanceof ApiError) return json({ detail: error.detail }, error.status);
      console.error("API request failed:", error);
      return json({ detail: "Terjadi kesalahan pada server." }, 500);
    }
  },
};
