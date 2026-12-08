import { webcrypto } from "node:crypto";
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const PBKDF2_ITERATIONS = 100000;
const username = "admin";
const password = "123456";

const salt = webcrypto.getRandomValues(new Uint8Array(16));
const key = await webcrypto.subtle.importKey(
  "raw",
  new TextEncoder().encode(password),
  "PBKDF2",
  false,
  ["deriveBits"]
);
const hash = new Uint8Array(
  await webcrypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt, iterations: PBKDF2_ITERATIONS },
    key,
    256
  )
);
const hex = (bytes) =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
const passwordHash = `pbkdf2$${PBKDF2_ITERATIONS}$${hex(salt)}$${hex(hash)}`;

const sql = `INSERT INTO admins (username, password_hash, created_at) VALUES ('${username}', '${passwordHash}', ${Date.now()}) ON CONFLICT(username) DO UPDATE SET password_hash = excluded.password_hash;`;

const wrangler = path.join(__dirname, "..", "node_modules", "wrangler", "bin", "wrangler.js");
const child = spawn(
  process.execPath,
  [wrangler, "d1", "execute", "quiz-welding", "--local", "--command", sql],
  { stdio: "inherit" }
);
child.on("exit", (code) => process.exit(code));