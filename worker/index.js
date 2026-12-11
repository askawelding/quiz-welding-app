import {
  createWorkbook,
  parseParticipantWorkbook,
  ParticipantWorkbookError,
} from "./xlsx.js";
import {
  buildQuestionBank,
  extractDocumentText,
  QuestionImportError,
} from "./question-import.js";

// Questions di-load hanya dari database (tidak ada fallback hardcoded,
// agar soal & kunci jawaban tidak bocor ke repo publik).
let ACTIVE_QUESTION_IDS = [];
let ACTIVE_ANSWER_KEY = {};
let ACTIVE_QUESTION_BY_ID = new Map();

async function loadActiveQuestions(env) {
  const setId = Number(await getSetting(env, 'active_question_set_id'));
  if (!setId) {
    ACTIVE_QUESTION_IDS = [];
    ACTIVE_ANSWER_KEY = {};
    ACTIVE_QUESTION_BY_ID = new Map();
    return;
  }
  const result = await env.DB.prepare(
    `SELECT question_id, text, options, answer
     FROM question_questions
     WHERE set_id = ?
     ORDER BY question_id`
  ).bind(setId).all();

  const ids = result.results.map(r => r.question_id);
  const answers = {};
  const byId = new Map();
  const texts = {};
  const options = {};

  for (const r of result.results) {
    answers[r.question_id] = r.answer;
    texts[r.question_id] = r.text;
    const parsedOptions = JSON.parse(r.options);
    options[r.question_id] = parsedOptions;
    byId.set(r.question_id, { id: r.question_id, text: r.text, options: parsedOptions, answer: r.answer });
  }

  ACTIVE_QUESTION_IDS = ids;
  ACTIVE_ANSWER_KEY = answers;
  ACTIVE_QUESTION_BY_ID = byId;
}

// Settings functions
async function getSetting(env, key) {
  const row = await env.DB.prepare('SELECT value FROM quiz_settings WHERE key = ?')
    .bind(key).first();
  return row?.value;
}

async function setSetting(env, key, value) {
  await env.DB.prepare(`
    INSERT INTO quiz_settings (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `).bind(key, value).run();
}

const DEFAULT_TIME_LIMIT_MS = 5 * 60 * 1000;
const MIN_TIME_LIMIT_MS = 60 * 1000;
const MAX_TIME_LIMIT_MS = 24 * 60 * 60 * 1000;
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

function remainingTimeMs(timerStartedAt, now = Date.now(), timerLimitMs = DEFAULT_TIME_LIMIT_MS) {
  return Math.max(0, timerStartedAt + timerLimitMs - now);
}

// Batas waktu selalu disimpan dalam milidetik. Nilai yang tidak masuk akal
// (mis. tersimpan dalam detik/menit) tidak boleh memperpendek ujian.
function resolveTimeLimitMs(value) {
  const ms = Number(value);
  return Number.isSafeInteger(ms) &&
    ms >= MIN_TIME_LIMIT_MS &&
    ms <= MAX_TIME_LIMIT_MS
    ? ms
    : DEFAULT_TIME_LIMIT_MS;
}

// Beberapa database D1 tidak memiliki kolom attempts.timer_limit_ms (dibuat
// manual atau belum dimigrasikan). Kemampuan schema dideteksi sekali per isolate
// supaya semua query tetap valid pada kedua bentuk schema.
const TIMER_LIMIT_SNAPSHOT_PREFIX = "attempt_limit_ms:";
const timerLimitColumnCache = new WeakMap();

function isValidTimerLimit(value) {
  return Number.isSafeInteger(value) && value > 0;
}

async function hasTimerLimitColumn(env) {
  const cached = timerLimitColumnCache.get(env.DB);
  if (cached !== undefined) return cached;
  let present = false;
  try {
    const info = await env.DB.prepare("PRAGMA table_info(attempts)").all();
    present =
      Array.isArray(info?.results) &&
      info.results.some((row) => row?.name === "timer_limit_ms");
  } catch {
    // Probe gagal: anggap kolom tidak ada supaya semua query tetap valid.
    // Limit tetap benar lewat snapshot quiz_settings.
    present = false;
  }
  timerLimitColumnCache.set(env.DB, present);
  return present;
}

// Pengganti snapshot per-attempt saat kolom tidak tersedia: bekukan limit pada
// kontak pertama attempt yang sedang berjalan, agar perubahan setting admin
// tidak memperpendek attempt tersebut.
async function snapshotTimerLimit(attempt, env) {
  const key = TIMER_LIMIT_SNAPSHOT_PREFIX + attempt.id;
  const saved = await env.DB.prepare(
    "SELECT value FROM quiz_settings WHERE key = ?",
  )
    .bind(key)
    .first();
  if (saved) return resolveTimeLimitMs(saved.value);
  const limitMs = resolveTimeLimitMs(await getSetting(env, "time_limit_ms"));
  await setSetting(env, key, String(limitMs));
  return limitMs;
}

async function attemptTimerLimit(attempt, env) {
  if (isValidTimerLimit(attempt.timer_limit_ms)) return attempt.timer_limit_ms;
  if (await hasTimerLimitColumn(env)) {
    const row = await env.DB.prepare(
      "SELECT timer_limit_ms FROM attempts WHERE id = ?",
    )
      .bind(attempt.id)
      .first();
    if (isValidTimerLimit(row?.timer_limit_ms)) return row.timer_limit_ms;
  }
  return snapshotTimerLimit(attempt, env);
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
  if (attempt.timer_started_at !== null && attempt.timer_started_at !== undefined) {
    return {
      timerStartedAt: attempt.timer_started_at,
      timerLimitMs: await attemptTimerLimit(attempt, env),
    };
  }
  const now = Date.now();
  await env.DB.prepare(
    "UPDATE attempts SET timer_started_at = ? WHERE id = ? AND timer_started_at IS NULL",
  )
    .bind(now, attempt.id)
    .run();
  const withTimerLimit = await hasTimerLimitColumn(env);
  const row = await env.DB.prepare(
    `SELECT timer_started_at${withTimerLimit ? ", timer_limit_ms" : ""} FROM attempts WHERE id = ?`,
  )
    .bind(attempt.id)
    .first();
  const timerLimitMs = isValidTimerLimit(row?.timer_limit_ms)
    ? row.timer_limit_ms
    : await attemptTimerLimit(attempt, env);
  return { timerStartedAt: row.timer_started_at, timerLimitMs };
}

export async function completeAttempt(attempt, env, onlyIfExpired = false) {
  if (!ACTIVE_QUESTION_IDS.length) await loadActiveQuestions(env);
  const { timerStartedAt, timerLimitMs } = await ensureTimerStarted(attempt, env);
  const now = Date.now();
  const expired = remainingTimeMs(timerStartedAt, now, timerLimitMs) === 0;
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
  for (const id of ACTIVE_QUESTION_IDS) {
    if (answers[id] === ACTIVE_ANSWER_KEY[id]) correct += 1;
  }
  const score = Math.round((correct / ACTIVE_QUESTION_IDS.length) * 10000) / 100;
  const finishedAt = Math.min(now, timerStartedAt + timerLimitMs);
  const cases = ACTIVE_QUESTION_IDS.map(() => "WHEN ? THEN ?").join(" ");
  const bindings = ACTIVE_QUESTION_IDS.flatMap((id) => [
    id,
    answers[id] === ACTIVE_ANSWER_KEY[id] ? 1 : 0,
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
      ACTIVE_QUESTION_IDS.length - correct,
      attempt.id,
      onlyIfExpired ? 1 : 0,
      timerLimitMs,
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
  
  // Settings check
  const quizPaused = (await getSetting(env, 'quiz_paused')) === 'true';
  if (quizPaused) {
    fail(400, 'Evaluasi sedang dalam mode maintenance.');
  }

  const body = await requestJson(request);
  if (!validString(body.participant_code, 5, 20)) {
    fail(422, "Data tidak valid.");
  }
  const participantCode = body.participant_code.trim().toUpperCase();
  const token = encodeBase64Url(crypto.getRandomValues(new Uint8Array(32)));
  const tokenHash = await digestHex(token);
  const now = Date.now();

  // Load questions
  await loadActiveQuestions(env);

  const timerLimitMs = resolveTimeLimitMs(await getSetting(env, 'time_limit_ms'));
  const withTimerLimit = await hasTimerLimitColumn(env);

  const insertAttempt = env.DB.prepare(
    `INSERT INTO attempts
     (participant_id, attempt_no, status, token_hash, started_at, timer_started_at${
       withTimerLimit ? ", timer_limit_ms" : ""
     })
     SELECT p.id, COALESCE(MAX(a.attempt_no), 0) + 1, 'IN_PROGRESS', ?, ?, ?${
       withTimerLimit ? ", ?" : ""
     }
     FROM participants p LEFT JOIN attempts a ON a.participant_id = p.id
     WHERE p.participant_code = ?
       AND (p.first_attempt_available = 1 OR p.retry_allowed = 1)
     GROUP BY p.id
     RETURNING id`,
  ).bind(
    ...(withTimerLimit
      ? [tokenHash, now, now, timerLimitMs, participantCode]
      : [tokenHash, now, now, participantCode]),
  );
  const statements = [insertAttempt];
  if (!withTimerLimit) {
    // Simpan snapshot limit per attempt di quiz_settings (tanpa perubahan schema).
    statements.push(
      env.DB.prepare(
        `INSERT INTO quiz_settings (key, value)
         SELECT ? || id, ? FROM attempts WHERE token_hash = ?
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      ).bind(TIMER_LIMIT_SNAPSHOT_PREFIX, String(timerLimitMs), tokenHash),
    );
  }
  statements.push(
    env.DB.prepare(
      `UPDATE participants SET first_attempt_available = 0, retry_allowed = 0
       WHERE participant_code = ?
       AND (first_attempt_available = 1 OR retry_allowed = 1)
       AND EXISTS (SELECT 1 FROM attempts WHERE token_hash = ?)`,
    ).bind(participantCode, tokenHash),
  );
  const batch = await env.DB.batch(statements);
  if (batch[0].results?.length) return json({ token });

  const participant = await env.DB.prepare(
    "SELECT id FROM participants WHERE participant_code = ?",
  )
    .bind(participantCode)
    .first();
  if (!participant) fail(404, "Peserta tidak terdaftar. Hubungi administrator.");

  let previous = await env.DB.prepare(
    `SELECT a.id, a.status, a.timer_started_at${withTimerLimit ? ", a.timer_limit_ms" : ""}
     FROM participants p JOIN attempts a ON a.participant_id = p.id
     WHERE p.participant_code = ? ORDER BY a.attempt_no DESC LIMIT 1`,
  )
    .bind(participantCode)
    .first();
  if (
    previous?.status === "IN_PROGRESS" &&
    previous.timer_started_at !== null &&
    remainingTimeMs(
      previous.timer_started_at,
      Date.now(),
      await attemptTimerLimit(previous, env),
    ) === 0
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
  const page = Math.max(1, Number(url.searchParams.get("page") || 1));
  const limit = 50;
  const offset = (page - 1) * limit;
  const clause = query ? "WHERE name_norm LIKE ?" : "";
  const bindings = query ? [`%${query}%`] : [];
  const total = await env.DB.prepare(
    `SELECT COUNT(*) AS total FROM participants ${clause}`,
  )
    .bind(...bindings)
    .first();
  const rows = await env.DB.prepare(
    `SELECT id AS participant_id, participant_code, name_original, department, is_hidden
     FROM participants ${clause} ORDER BY name_norm LIMIT ? OFFSET ?`,
  )
    .bind(...bindings, limit, offset)
    .all();
  return json({ total: total.total, rows: rows.results, page, limit });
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

// Settings handlers
export async function adminSettings(env, username) {
  const rows = await env.DB.prepare(
    "SELECT key, value FROM quiz_settings WHERE key NOT LIKE 'attempt_limit_ms:%'",
  ).all();
  return json({ settings: Object.fromEntries(rows.results.map(r => [r.key, r.value])) });
}

async function updateSetting(request, env, username) {
  const body = await requestJson(request);
  if (!body.key || !body.value) fail(422, "Key and value required");
  if (body.key === "time_limit_ms") {
    const ms = Number(body.value);
    if (resolveTimeLimitMs(ms) !== ms) {
      fail(422, "Batas waktu harus dalam milidetik (minimal 1 menit).");
    }
  }
  await setSetting(env, body.key, body.value);
  if (body.key === 'active_question_set_id') {
    await loadActiveQuestions(env);
  }
  await env.DB.prepare(
    "INSERT INTO audit_logs (admin_username, action, detail, created_at) VALUES (?, 'UPDATE_SETTING', ?, ?)"
  ).bind(username, `${body.key} = ${body.value}`, Date.now()).run();
  return json({ success: true });
}

// Manual participant add
async function addParticipant(request, env, username) {
  const body = await requestJson(request);
  const name = cleanDisplay(body.name || "");
  const department = cleanDisplay(body.department || "");
  if (name.length < 3 || name.length > 100 || department.length < 2 || department.length > 100) {
    fail(422, "Nama (3-100 karakter) dan departemen (2-100 karakter) wajib diisi.");
  }
  const nameNorm = normalizeName(name);
  const existing = await env.DB.prepare("SELECT id FROM participants WHERE name_norm = ?")
    .bind(nameNorm).first();
  if (existing) fail(409, "Peserta dengan nama yang sama sudah terdaftar.");
  const current = await env.DB.prepare("SELECT participant_code FROM participants").all();
  const sequences = new Map();
  for (const row of current.results) {
    const match = /^([A-Z]{2})(\d+)$/.exec(row.participant_code || "");
    if (match) {
      sequences.set(match[1], Math.max(sequences.get(match[1]) || 0, Number(match[2])));
    }
  }
  const prefix = departmentPrefix(department);
  const next = (sequences.get(prefix) || 0) + 1;
  sequences.set(prefix, next);
  const participantCode = `${prefix}${String(next).padStart(3, "0")}`;
  await env.DB.prepare(
    `INSERT INTO participants (participant_code, name_original, name_norm, department, created_at)
     VALUES (?, ?, ?, ?, ?)`
  ).bind(participantCode, name, nameNorm, department, Date.now()).run();
  await env.DB.prepare(
    `INSERT INTO audit_logs (admin_username, action, detail, created_at) VALUES (?, 'ADD_PARTICIPANT', ?, ?)`
  ).bind(username, `Added ${participantCode} - ${name} (${department})`, Date.now()).run();
  return json({ participant_code: participantCode, name, department });
}

// Pause quiz toggle
async function togglePause(request, env, username) {
  const current = (await getSetting(env, 'quiz_paused')) === 'true';
  const newValue = (!current).toString();
  await setSetting(env, 'quiz_paused', newValue);
  await env.DB.prepare(
    "INSERT INTO audit_logs (admin_username, action, detail, created_at) VALUES (?, 'TOGGLE_PAUSE', ?, ?)"
  ).bind(username, `paused=${newValue}`, Date.now()).run();
  return json({ quiz_paused: newValue === 'true' });
}

// Question set handlers
async function adminQuizzes(env) {
  const sets = await env.DB.prepare(
    `SELECT qs.id, qs.name, qs.is_active,
            (SELECT COUNT(*) FROM question_questions qq WHERE qq.set_id = qs.id) as question_count
     FROM question_sets qs ORDER BY qs.id`
  ).all();
  return json({
    quizzes: sets.results.map((q) => ({ ...q, is_active: Boolean(q.is_active) })),
  });
}

async function createQuiz(request, env, username) {
  const body = await requestJson(request);
  const name = cleanDisplay(body.name || "");
  if (!name) fail(422, "Nama ujian wajib diisi.");
  const result = await env.DB.prepare(
    "INSERT INTO question_sets (name, is_active) VALUES (?, FALSE)"
  ).bind(name).run();
  if (!result.meta.last_row_id) fail(500, "Gagal membuat ujian.");
  await env.DB.prepare(
    "INSERT INTO audit_logs (admin_username, action, detail, created_at) VALUES (?, 'CREATE_QUIZ', ?, ?)"
  ).bind(username, `Created quiz: ${name}`, Date.now()).run();
  return json({ id: result.meta.last_row_id, name, is_active: false, question_count: 0 });
}

async function updateQuiz(request, env, username, quizId) {
  const body = await requestJson(request);
  const name = body.name ? cleanDisplay(body.name) : null;
  const isActive = typeof body.is_active === 'boolean' ? body.is_active : null;
  const updates = [];
  const bindings = [];
  if (name) { updates.push("name = ?"); bindings.push(name); }
  if (isActive !== null) {
    if (isActive) {
      const other = await env.DB.prepare(
        "SELECT name FROM question_sets WHERE is_active = 1 AND id != ?",
      ).bind(quizId).first();
      if (other) {
        fail(409, `Ujian "${other.name}" masih berjalan. Hentikan dulu sebelum mengaktifkan ujian lain.`);
      }
      const count = await env.DB.prepare(
        "SELECT COUNT(*) AS total FROM question_questions WHERE set_id = ?",
      ).bind(quizId).first();
      if (!Number(count?.total)) {
        fail(422, "Ujian belum punya soal. Import soal dulu sebelum diaktifkan.");
      }
    }
    updates.push("is_active = ?");
    bindings.push(isActive ? 1 : 0);
    if (isActive) {
      await setSetting(env, "active_question_set_id", String(quizId));
    } else if (Number(await getSetting(env, "active_question_set_id")) === Number(quizId)) {
      await setSetting(env, "active_question_set_id", "0");
    }
  }
  if (!updates.length) fail(422, "Tidak ada perubahan.");
  bindings.push(quizId);
  await env.DB.prepare(`UPDATE question_sets SET ${updates.join(", ")} WHERE id = ?`).bind(...bindings).run();
  if (isActive !== null) await loadActiveQuestions(env);
  await env.DB.prepare(
    "INSERT INTO audit_logs (admin_username, action, detail, created_at) VALUES (?, 'UPDATE_QUIZ', ?, ?)"
  ).bind(username, `Updated quiz ${quizId}`, Date.now()).run();
  return json({ success: true });
}

async function deleteQuiz(request, env, username, quizId) {
  // Prevent deleting the active set
  const activeSetId = await getSetting(env, 'active_question_set_id');
  if (Number(activeSetId) === Number(quizId)) {
    fail(409, "Tidak bisa menghapus ujian yang sedang aktif. Nonaktifkan terlebih dahulu.");
  }
  await env.DB.prepare("DELETE FROM question_sets WHERE id = ?").bind(quizId).run();
  await env.DB.prepare(
    "INSERT INTO audit_logs (admin_username, action, detail, created_at) VALUES (?, 'DELETE_QUIZ', ?, ?)"
  ).bind(username, `Deleted quiz ${quizId}`, Date.now()).run();
  return json({ success: true });
}

const MAX_IMPORT_BYTES = 10 * 1024 * 1024;

// Import soal dari file soal (+ file kunci bila terpisah): .docx atau .txt.
async function importQuizQuestions(request, env, username, quizId) {
  const quiz = await env.DB.prepare("SELECT id FROM question_sets WHERE id = ?").bind(quizId).first();
  if (!quiz) fail(404, "Ujian tidak ditemukan.");

  let form;
  try {
    form = await request.formData();
  } catch {
    fail(422, "Unggahan tidak valid.");
  }
  const file = form.get("file");
  const keyFile = form.get("key");
  if (!file || typeof file === "string" || !file.size) fail(422, "File soal wajib diunggah.");
  const hasKey = keyFile && typeof keyFile !== "string" && keyFile.size > 0;
  if (file.size > MAX_IMPORT_BYTES || (hasKey && keyFile.size > MAX_IMPORT_BYTES)) {
    fail(422, "File melebihi 10 MB.");
  }

  let parsed;
  try {
    const questionText = extractDocumentText(new Uint8Array(await file.arrayBuffer()));
    const keyText = hasKey ? extractDocumentText(new Uint8Array(await keyFile.arrayBuffer())) : null;
    parsed = buildQuestionBank(questionText, keyText);
  } catch (e) {
    if (e instanceof QuestionImportError) fail(422, e.message);
    throw e;
  }

  const existing = await env.DB.prepare(
    "SELECT question_id FROM question_questions WHERE set_id = ?",
  ).bind(quizId).all();
  const existingIds = new Set(existing.results.map((r) => r.question_id));
  const duplicates = parsed.filter((q) => existingIds.has(q.question_id)).map((q) => q.question_id);
  if (duplicates.length) {
    fail(409, `Soal nomor ${duplicates.join(", ")} sudah ada di ujian ini.`);
  }

  const insert = env.DB.prepare(
    "INSERT INTO question_questions (set_id, question_id, text, options, answer) VALUES (?, ?, ?, ?, ?)",
  );
  for (let i = 0; i < parsed.length; i += 50) {
    await env.DB.batch(
      parsed.slice(i, i + 50).map((q) =>
        insert.bind(quizId, q.question_id, q.text, JSON.stringify(q.options), q.answer),
      ),
    );
  }

  const activeSetId = await getSetting(env, "active_question_set_id");
  if (Number(activeSetId) === Number(quizId)) await loadActiveQuestions(env);

  await env.DB.prepare(
    "INSERT INTO audit_logs (admin_username, action, detail, created_at) VALUES (?, 'IMPORT_QUESTIONS', ?, ?)",
  ).bind(username, `Imported ${parsed.length} questions to quiz ${quizId}`, Date.now()).run();
  return json({ imported: parsed.length, total_in_quiz: existingIds.size + parsed.length });
}

async function deleteQuizQuestion(request, env, username, quizId, questionId) {
  await env.DB.prepare("DELETE FROM question_questions WHERE set_id = ? AND question_id = ?")
    .bind(quizId, questionId).run();
  const activeSetId = await getSetting(env, "active_question_set_id");
  if (Number(activeSetId) === Number(quizId)) await loadActiveQuestions(env);
  return json({ success: true });
}

async function updateQuizQuestion(request, env, username, quizId, questionId) {
  const body = await requestJson(request);
  const text = cleanDisplay(body.text || "");
  if (text.length < 3) fail(422, "Teks soal minimal 3 karakter.");
  const options = {};
  for (const letter of ["A", "B", "C", "D"]) {
    const value = cleanDisplay(body.options?.[letter] || "");
    if (!value) fail(422, `Pilihan ${letter} wajib diisi.`);
    options[letter] = value;
  }
  const answer = String(body.answer || "").toUpperCase();
  if (!["A", "B", "C", "D"].includes(answer)) fail(422, "Kunci jawaban harus A, B, C, atau D.");

  const updated = await env.DB.prepare(
    "UPDATE question_questions SET text = ?, options = ?, answer = ? WHERE set_id = ? AND question_id = ?"
  ).bind(text, JSON.stringify(options), answer, quizId, questionId).run();
  if (!updated.meta.changes) fail(404, "Soal tidak ditemukan.");

  const activeSetId = await getSetting(env, "active_question_set_id");
  if (Number(activeSetId) === Number(quizId)) await loadActiveQuestions(env);
  return json({ success: true });
}

async function attemptState(request, env) {
  const attempt = await getAttempt(request, env);
  if (attempt.status !== "IN_PROGRESS") return json({ status: attempt.status });
  const quizPaused = (await getSetting(env, 'quiz_paused')) === 'true';
  if (quizPaused) {
    return json({ status: "PAUSED", message: "Evaluasi dijeda oleh administrator." });
  }
  await loadActiveQuestions(env);
  const timerInfo = await ensureTimerStarted(attempt, env);
  if (remainingTimeMs(timerInfo.timerStartedAt, Date.now(), timerInfo.timerLimitMs) === 0) {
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
    questions: Array.from(ACTIVE_QUESTION_BY_ID.values()),
    answers,
    remaining_ms: remainingTimeMs(timerInfo.timerStartedAt, Date.now(), timerInfo.timerLimitMs),
  });
}

async function saveAnswer(request, env) {
  await rateLimit(request, env, "save", 240);
  const body = await requestJson(request);
  if (
    !Number.isInteger(body.question_id) ||
    !ACTIVE_QUESTION_BY_ID.has(body.question_id) ||
    !["A", "B", "C", "D"].includes(body.answer)
  ) {
    fail(422, "Soal atau jawaban tidak valid.");
  }
  const attempt = await getAttempt(request, env);
  if (attempt.status !== "IN_PROGRESS") fail(409, "Evaluasi sudah selesai.");
  if ((await getSetting(env, 'quiz_paused')) === 'true') {
    fail(409, { code: "PAUSED", message: "Evaluasi dijeda oleh administrator." });
  }
  const timerInfo = await ensureTimerStarted(attempt, env);
  if (remainingTimeMs(timerInfo.timerStartedAt, Date.now(), timerInfo.timerLimitMs) === 0) {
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
      timerInfo.timerLimitMs,
      Date.now(),
    )
    .run();
  if (!result.meta.changes) fail(409, "Evaluasi sudah selesai.");
    return json({ ok: true });
}

async function submitAttempt(request, env) {
  await rateLimit(request, env, "submit", 20);
  const body = await request.json().catch(() => ({}));
  const autoSubmit = body?.auto === true;
  const attempt = await getAttempt(request, env);
  if (attempt.status === "COMPLETED") return json({ ok: true });
  if (attempt.status !== "IN_PROGRESS") fail(409, "Sesi tidak aktif.");
  if ((await getSetting(env, 'quiz_paused')) === 'true') {
    fail(409, { code: "PAUSED", message: "Evaluasi dijeda oleh administrator." });
  }
  const timerInfo = await ensureTimerStarted(attempt, env);
  const remainingMs = remainingTimeMs(timerInfo.timerStartedAt, Date.now(), timerInfo.timerLimitMs);
  const expired = remainingMs === 0;
  // Auto-submit tidak boleh mengakhiri ujian sebelum waktu server habis,
  // walaupun jam/deadline di browser peserta keliru.
  if (autoSubmit && !expired) {
    fail(409, {
      code: "TIME_REMAINING",
      message: "Waktu evaluasi belum habis.",
      remaining_ms: remainingMs,
    });
  }
  const saved = await env.DB.prepare(
    "SELECT question_id, answer FROM answers WHERE attempt_id = ?",
  )
    .bind(attempt.id)
    .all();
  const answers = Object.fromEntries(
    saved.results.map((row) => [row.question_id, row.answer]),
  );
  const missing = ACTIVE_QUESTION_IDS.filter((id) => !Object.hasOwn(answers, id));
  if (missing.length && !expired) {
    fail(422, { message: "Masih ada soal yang belum dijawab.", missing });
  }
  if (!(await completeAttempt(attempt, env, expired))) {
    fail(409, "Sesi tidak aktif.");
  }
  return json({ ok: true });
}

function reviewRows(answers) {
  return Array.from(ACTIVE_QUESTION_BY_ID.values()).map((question) => {
    const answer = answers[question.id] ?? null;
    return {
      id: question.id,
      text: question.text,
      options: question.options,
      answer,
      correct: ACTIVE_ANSWER_KEY[question.id],
      is_correct: answer === ACTIVE_ANSWER_KEY[question.id],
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
    total: ACTIVE_QUESTION_IDS.length,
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

export async function adminAttempts(url, env) {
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
  const withTimerLimit = await hasTimerLimitColumn(env);
  const loadRows = () =>
    env.DB.prepare(
      `SELECT a.id, a.attempt_no, a.status, a.score, a.correct_count, a.wrong_count,
       a.started_at, a.finished_at, a.timer_started_at${
         withTimerLimit ? ", a.timer_limit_ms" : ""
       },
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
      remainingTimeMs(
        row.timer_started_at,
        Date.now(),
        await attemptTimerLimit(row, env),
      ) === 0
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
    rows: rows.results.map(({ timer_started_at, timer_limit_ms, ...row }) => ({
      ...row,
      score: row.score === null ? null : Number(row.score),
      started_at: timestampIso(row.started_at),
      finished_at: timestampIso(row.finished_at),
    })),
  });
}

export async function adminAttemptDetail(attemptId, env) {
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
    remainingTimeMs(
      attempt.timer_started_at,
      Date.now(),
      await attemptTimerLimit(attempt, env),
    ) === 0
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
  await loadActiveQuestions(env);
  const questions = Array.from(ACTIVE_QUESTION_BY_ID.values());
  const answerKey = ACTIVE_ANSWER_KEY;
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
  const updates = [];
  const bindings = [];
  const now = Date.now();
  let detail = "";
  
  if (typeof body.is_hidden === 'boolean') {
    updates.push("is_hidden = ?");
    bindings.push(body.is_hidden ? 1 : 0);
    detail = `Hide/Show participant ${participantId}: ${body.is_hidden ? 'hidden' : 'shown'}`;
  }
  
  if (body.name && body.department) {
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
    ).bind(participantId).first();
    if (!current) fail(404, "Peserta tidak ditemukan.");
    const nameNorm = normalizeName(name);
    const duplicate = await env.DB.prepare(
      "SELECT id FROM participants WHERE name_norm = ? AND id != ?",
    ).bind(nameNorm, participantId).first();
    if (duplicate) fail(409, "Nama tersebut sudah digunakan peserta lain.");
    
    updates.push("name_original = ?");
    updates.push("name_norm = ?");
    updates.push("department = ?");
    bindings.push(name);
    bindings.push(nameNorm);
    bindings.push(department);
    
    detail = `Ubah peserta: ${current.name_original} / ${current.department} -> ${name} / ${department}`.slice(0, 250);
  }
  
  if (!updates.length) return json({ success: true });
  bindings.push(participantId);
  
  const result = await env.DB.batch([
    env.DB.prepare(`UPDATE participants SET ${updates.join(", ")} WHERE id = ?`).bind(...bindings),
    env.DB.prepare(
      `INSERT INTO audit_logs (admin_username, action, participant_id, detail, created_at)
       VALUES (?, 'UPDATE_PARTICIPANT', ?, ?, ?)`,
    ).bind(adminUsername, participantId, detail || `Updated participant ${participantId}`, now),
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
    if (path === "/api/admin/participants" && method === "POST") {
      return addParticipant(request, env, username);
    }
    if (path === "/api/admin/participants/import" && method === "POST") {
      return importParticipants(request, env, username);
    }
    if (path === "/api/admin/settings" && method === "GET") {
      return adminSettings(env, username);
    }
    if (path === "/api/admin/settings" && method === "PUT") {
      return updateSetting(request, env, username);
    }
    if (path === "/api/admin/quiz/toggle-pause" && method === "POST") {
      return togglePause(request, env, username);
    }
    if (path === "/api/admin/quizzes" && method === "GET") {
      return adminQuizzes(env);
    }
    if (path === "/api/admin/quizzes" && method === "POST") {
      return createQuiz(request, env, username);
    }
    const quizMatch = path.match(/^\/api\/admin\/quizzes\/(\d+)$/);
    if (quizMatch && method === "PUT") {
      return updateQuiz(request, env, username, Number(quizMatch[1]));
    }
    if (quizMatch && method === "DELETE") {
      return deleteQuiz(request, env, username, Number(quizMatch[1]));
    }
    const quizImportMatch = path.match(/^\/api\/admin\/quizzes\/(\d+)\/import$/);
    if (quizImportMatch && method === "POST") {
      return importQuizQuestions(request, env, username, Number(quizImportMatch[1]));
    }
    const quizQuestionsMatch = path.match(/^\/api\/admin\/quizzes\/(\d+)\/questions$/);
    if (quizQuestionsMatch && method === "GET") {
      const quizId = Number(quizQuestionsMatch[1]);
      const questions = await env.DB.prepare(
        `SELECT question_id, text, options, answer
         FROM question_questions
         WHERE set_id = ?
         ORDER BY question_id`
      ).bind(quizId).all();
      return json({ questions: questions.results.map(r => ({
        question_id: r.question_id,
        text: r.text,
        options: JSON.parse(r.options),
        answer: r.answer,
      })) });
    }
    const quizQuestionMatch = path.match(/^\/api\/admin\/quizzes\/(\d+)\/questions\/(\d+)$/);
    if (quizQuestionMatch && method === "DELETE") {
      return deleteQuizQuestion(request, env, username, Number(quizQuestionMatch[1]), Number(quizQuestionMatch[2]));
    }
    if (quizQuestionMatch && method === "PUT") {
      return updateQuizQuestion(request, env, username, Number(quizQuestionMatch[1]), Number(quizQuestionMatch[2]));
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
