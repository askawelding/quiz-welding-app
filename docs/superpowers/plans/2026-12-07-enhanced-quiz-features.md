# Enhanced Quiz Features Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add timer control, manual user add, quiz pause, multi-exam support, and hide participants to the existing Cloudflare Worker quiz app.

**Architecture:** Extend existing Worker + D1 database with new settings table and question_sets structure. Migrate hardcoded questions to D1. Add new admin API endpoints and enhance frontend admin dashboard.

**Tech Stack:** Cloudflare Workers, D1 (SQLite), JavaScript (ESM), vanilla JS frontend, xlsx.js (existing), jsdom test runner.

**Spec:** docs/superpowers/specs/2026-12-07-enhanced-quiz-design.md

## Global Constraints

- Cloudflare Workers runtime with single D1 database (no temp schemas).
- All changes in current working directory `C:\Users\HP ENVY\Downloads\BUILD\quiz-app`.
- Must use existing patterns from worker/index.js and frontend/admin.js.
- No external services or database trials.
- Changes must NOT be pushed to GitHub remote.
- Timer change affects only NEW attempts; existing attempts not force-updated.
- Pause quiz blocks NEW attempts AND prevents continuing existing attempts.
- Import format: `.txt` + `.docx` (not `.doc` binary).

## Review Focus

- Timer value correctly read from settings for new attempts.
- Manual user add generates participant_code following same logic as Excel import.
- Pause mode returns proper 400 error message when starting attempt.
- Questions correctly migrated from JSON to database with set_id=1.
- Hide/Show toggle correctly filters participants list.

---

## Task 0: Prepare - Create Migration SQL

**Files:**
- Create: `migrations/0003-enhanced-quiz.sql`
- Modify: N/A

**Interfaces:**
- Consumes: Nothing (base migration)
- Produces: Migration file with schema changes

- [ ] **Step 1: Create migration file `migrations/0003-enhanced-quiz.sql`**

Content:
```sql
-- 0003-enhanced-quiz.sql
-- Add is_hidden to participants
ALTER TABLE participants ADD COLUMN IF NOT EXISTS is_hidden BOOLEAN NOT NULL DEFAULT FALSE;

-- Quiz settings table
CREATE TABLE IF NOT EXISTS quiz_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- Insert default settings
INSERT INTO quiz_settings (key, value) VALUES
  ('time_limit_ms', '300000'),
  ('quiz_paused', 'false'),
  ('active_question_set_id', '1')
ON CONFLICT (key) DO NOTHING;

-- Question sets and questions tables
CREATE TABLE IF NOT EXISTS question_sets (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  is_active BOOLEAN NOT NULL DEFAULT FALSE
);

CREATE TABLE IF NOT EXISTS question_questions (
  id SERIAL PRIMARY KEY,
  set_id INTEGER NOT NULL REFERENCES question_sets(id) ON DELETE CASCADE,
  question_id INTEGER NOT NULL,
  text TEXT NOT NULL,
  options JSONB NOT NULL DEFAULT '[]'::jsonb,
  answer CHAR(1) NOT NULL CHECK (answer IN ('A','B','C','D')),
  UNIQUE (set_id, question_id)
);

-- Create defaults index
CREATE INDEX IF NOT EXISTS ix_settings_key ON quiz_settings(key);
```

- [ ] **Step 2: Verify migration syntax**

Run: Check file exists and SQL is valid.

---

## Task 1: Migrate Questions to Database

**Files:**
- Create: `scripts/migrate_questions_to_d1.py` (Python script for local dev)
- New: D1 table content (will be inserted via migration)

**Interfaces:**
- Consumes: `backend/data/questions.json`
- Produces: SQL INSERT statements for `question_questions`

- [ ] **Step 1: Create Python migration script**

Script location: `scripts/migrate_questions_to_d1.py`
Purpose: Read `questions.json`, generate SQL INSERT batch for D1 migration.

```python
# scripts/migrate_questions_to_d1.py
import json
from pathlib import Path

questions_path = Path(__file__).parent.parent / "backend" / "data" / "questions.json"

with open(questions_path) as f:
    questions = json.load(f)

print("-- Seed question_sets and question_questions")
print("INSERT INTO question_sets (id, name, is_active) VALUES (1, 'Ujian 1', TRUE);")
print()
print("-- Seed questions from questions.json")

values = []
for q in questions:
    qid = q['id']
    text = q['text'].replace("'", "''")
    options = json.dumps(q['options'])
    answer = q['answer']
    values.append(f"({1}, {qid}, '{text}', '{options}'::jsonb, '{answer}')")

print("INSERT INTO question_questions (set_id, question_id, text, options, answer) VALUES")
print(",\n".join(f"  {v}" for v in values) + ";")
```

- [ ] **Step 2: Run script to generate SQL**

Command: `python scripts/migrate_questions_to_d1.py`
Expected: SQL output with INSERT statements for 25 questions.

- [ ] **Step 3: Integrate into migration**

Add generated SQL to end of `migrations/0003-enhanced-quiz.sql`.

---

## Task 2: Worker - Settings System

**Files:**
- Modify: `worker/index.js`

**Interfaces:**
- Consumes: D1 database via `env.DB`
- Produces: `getSetting()`, `setSetting()` utility functions, read in `startAttempt()`, `route()`

- [ ] **Step 1: Add settings utility functions**

At top of `worker/index.js`, after `function hexToBytes()`:
```javascript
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
```

- [ ] **Step 2: Modify startAttempt() to check paused and read timer**

In `startAttempt()`, after rate limit check:
```javascript
const quizPaused = (await getSetting(env, 'quiz_paused')) === 'true';
if (quizPaused) {
  fail(400, 'Evaluasi sedang dalam mode maintenance.');
}

const timerMs = Number(await getSetting(env, 'time_limit_ms') || '300000');
// Use timerMs instead of TIME_LIMIT_MS constant for new attempts
```

- [ ] **Step 3: Add GET/PUT admin settings endpoint**

In `route()` admin handlers section:
```javascript
if (path === '/api/admin/settings' && method === 'GET') {
  return adminSettings(env, username);
}
if (path === '/api/admin/settings' && method === 'PUT') {
  return updateSetting(request, env, username);
}

async function adminSettings(env, username) {
  const rows = await env.DB.prepare('SELECT key, value FROM quiz_settings').all();
  return json({ settings: Object.fromEntries(rows.results) });
}

async function updateSetting(request, env, username) {
  await authRequired(request, env);
  const body = await requestJson(request);
  await setSetting(env, body.key, body.value);
  await env.DB.prepare(
    "INSERT INTO audit_logs (admin_username, action, detail) VALUES (?, 'UPDATE_SETTING', ?)"
  ).bind(username, `${body.key} = ${body.value}`).run();
  return json({ success: true });
}
```

---

## Task 3: Worker - Manual Participant Add

**Files:**
- Modify: `worker/index.js`

**Interfaces:**
- Consumes: Admin authenticated request
- Produces: `addParticipant()` function, POST `/api/admin/participants` endpoint

- [ ] **Step 1: Add addParticipant() function**

Extract the core logic from `importParticipants()` into `addParticipant()`:
```javascript
async function addParticipant(request, env, username, body = null) {
  // If body provided (from import), use it; else parse JSON
  const records = body ? [body] : await request.json().then(b => [b]);
  // ... shared logic from line 510-534
}
```

- [ ] **Step 2: Add POST endpoint**

In `route()` admin section:
```javascript
if (path === '/api/admin/participants' && method === 'POST') {
  return addParticipant(request, env, username);
}
```

---

## Task 4: Worker - Pause Quiz Toggle

**Files:**
- Modify: `worker/index.js`

**Interfaces:**
- Produces: Admin can toggle `quiz_paused` setting via PUT endpoint (covered in Task 2)
- Produces: UI toggle in frontend (handled in Task 7)

- [ ] **Step 1: Add admin toggle endpoint**

In `route()` admin section:
```javascript
if (path === '/api/admin/quiz/toggle-pause' && method === 'POST') {
  return togglePause(request, env, username);
}

async function togglePause(request, env, username) {
  const current = (await getSetting(env, 'quiz_paused')) === 'true';
  const newValue = (!current).toString();
  await setSetting(env, 'quiz_paused', newValue);
  await env.DB.prepare(
    "INSERT INTO audit_logs (admin_username, action, detail) VALUES (?, 'TOGGLE_PAUSE', ?)"
  ).bind(username, `paused=${newValue}`).run();
  return json({ quiz_paused: newValue === 'true' });
}
```

---

## Task 5: Worker - Question Sets (Multi-Exam)

**Files:**
- Modify: `worker/index.js`

**Interfaces:**
- Consumes: Settings from quiz_settings table
- Produces: Question loading from DB, import endpoint, CRUD endpoints

- [ ] **Step 1: Add load questions function**

```javascript
async function loadActiveQuestions(env) {
  const setId = await getSetting(env, 'active_question_set_id');
  const result = await env.DB.prepare(
    `SELECT question_id, text, options, answer
     FROM question_questions
     WHERE set_id = ?
     ORDER BY question_id`
  ).bind(Number(setId)).all();
  
  const ids = result.results.map(r => r.question_id);
  const texts = result.results.map(r => r.text);
  const options = result.results.map(r => r.options);
  const answers = Object.fromEntries(result.results.map(r => [r.question_id, r.answer]));
  
  return { ids, texts, options, answers };
}
```

- [ ] **Step 2: Replace hardcoded questions import**

Change line 1-12 of index.js:
```javascript
// Remove:
// import questions from "../backend/data/questions.json" with { type: "json" };
// import rawAnswerKey from "../backend/data/answer_key.json" with { type: "json" };
// const questionIds = questions.map((question) => question.id);
// const answerKey = Object.fromEntries(...)
// const questionById = new Map(questions.map(...));

// Add:
let ACTIVE_QUESTIONS = null;
async function refreshActiveQuestions(env) {
  ACTIVE_QUESTIONS = await loadActiveQuestions(env);
}
```

- [ ] **Step 3: Update reviewRows and scoreAttempt to use ACTIVE_QUESTIONS**

Modify references to `questions`, `answerKey`, `questionIds` to use `ACTIVE_QUESTIONS.ids`, `ACTIVE_QUESTIONS.answers`, etc.

- [ ] **Step 4: Add question set CRUD endpoints**

```javascript
// Routes:
// GET /api/admin/quizzes - list all sets
// POST /api/admin/quizzes - create new set
// PUT /api/admin/quizzes/{id} - update name/is_active
// DELETE /api/admin/quizzes/{id} - delete set
// POST /api/admin/quizzes/{id}/import - import .txt content
// DELETE /api/admin/quizzes/{id}/questions/{qid} - delete single question
```

---

## Task 6: Worker - .txt/.docx Import Parser

**Files:**
- Modify: `worker/index.js`

**Interfaces:**
- Produces: `parseQuestionText(text)` function
- Consumes: Plain text or .docx XML content

- [ ] **Step 1: Add .txt import parser function**

```javascript
function parseQuestionText(text) {
  const lines = text.split('\n').map(l => l.trim()).filter(l => l.length > 0);
  const questions = [];
  let current = null;
  
  for (const line of lines) {
    if (/^\d+\.\s*/.test(line)) {
      if (current) questions.push(current);
      const idMatch = line.match(/^(\d+)\.\s*(.*)/);
      if (idMatch) {
        current = {
          question_id: Number(idMatch[1]),
          text: idMatch[2],
          options: [],
          answer: null
        };
      }
    } else if (/^\[A\]/.test(line)) {
      if (current) current.options.push({ A: line.slice(3).trim() });
    } else if (/^\[B\]/.test(line)) {
      if (current) current.options.push({ B: line.slice(3).trim() });
    } else if (/^\[C\]/.test(line)) {
      if (current) current.options.push({ C: line.slice(3).trim() });
    } else if (/^\[D\]/.test(line)) {
      if (current) current.options.push({ D: line.slice(3).trim() });
    } else if (/^JAWABAN:\s*[A-D]/i.test(line)) {
      if (current) current.answer = line.match(/[A-D])?.[0];
    }
  }
  if (current) questions.push(current);
  
  // Convert options array to object and flatten
  return questions.map(q => ({
    ...q,
    options: Object.assign({}, ...q.options)
  }));
}
```

- [ ] **Step 2: Handle .docx format (if jszip available)**

If `jszip` imported, add:
```javascript
async function parseDocx(buffer) {
  const zip = await JSZip.loadAsync(buffer);
  const xml = await zip.file('word/document.xml')?.async('text');
  if (!xml) throw new Error('Invalid .docx format');
  // Simple: extract text content from XML
  const text = xml.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  return parseQuestionText(text);
}
```

---

## Task 7: Frontend - Admin Dashboard Enhancements

**Files:**
- Modify: `frontend/admin.js`
- Modify: `frontend/common.js` (optional: utilities)

**Interfaces:**
- Consumes: Admin API endpoints
- Produces: Settings panel, manual add form, quiz panel, hide toggle

- [ ] **Step 1: Add settings panel to dash()**

Add controls for timer input and pause toggle.

- [ ] **Step 2: Add manual participant add form**

Popup/modal with name + department fields, save via POST `/api/admin/participants`.

- [ ] **Step 3: Add quiz management panel**

List ujians, toggle active, import button (.txt/.docx), edit/delete questions.

- [ ] **Step 4: Add hide/show toggle to participant row**

Checkbox in roster row: PUT `/api/admin/participants/{id}` with `is_hidden`.

---

## Task 8: Tests

**Files:**
- Create: `tests/integrated/features/0003-enhanced-quiz.test.js` or `worker/__tests__/enhanced.test.js`

**Interfaces:**
- Consumes: Worker fetch handler, D1 test database
- Produces: End-to-end tests for new features

- [ ] **Step 1: Write test for pause quiz**

- [ ] **Step 2: Write test for timer setting**

- [ ] **Step 3: Write test for manual add participant**

- [ ] **Step 4: Write test for hide/show participant**

---

## Task 9: Migration Apply (Local)

**Files:**
- N/A (shell commands)

- [ ] **Step 1: Apply migration locally**

Command: `npm run db:local` (runs all migrations in order).
Expected: Tables created, 25 questions inserted.

- [ ] **Step 2: Create admin test user**

Command: `npm run admin:create -- admin-test`
Expected: Password set, admin user in D1.

- [ ] **Step 3: Run worker locally and test**

Command: `npm run dev`
Visit: `http://localhost:5173/` (frontend) and `http://localhost:5173/admin.html` (admin)
Expected: Login works, dashboard loads, features accessible.

---

## Commit Checklist

- Migration file
- Worker changes
- Frontend changes
- Test file
- README update (optional, mention new features)