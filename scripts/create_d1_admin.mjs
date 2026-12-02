import { spawn } from "node:child_process";
import { webcrypto } from "node:crypto";
import { stdin, stdout } from "node:process";
import { fileURLToPath } from "node:url";
import path from "node:path";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PBKDF2_ITERATIONS = 100000;
const args = process.argv.slice(2);
const remote = args.includes("--remote");
const username = args.find((arg) => arg !== "--remote" && arg !== "--");

if (!username || username.length > 50) {
  console.error("Pemakaian: node scripts/create_d1_admin.mjs [--remote] USERNAME");
  process.exit(1);
}

function hiddenPrompt(prompt) {
  if (!stdin.isTTY || typeof stdin.setRawMode !== "function") {
    throw new Error("Jalankan perintah ini langsung dari terminal interaktif.");
  }
  stdout.write(prompt);
  stdin.setRawMode(true);
  stdin.resume();
  return new Promise((resolve, reject) => {
    let value = "";
    const finish = (error) => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.removeListener("data", onData);
      stdout.write("\n");
      if (error) reject(error);
      else resolve(value);
    };
    const onData = (chunk) => {
      for (const character of new TextDecoder().decode(chunk)) {
        if (character === "\u0003") {
          finish(new Error("Dibatalkan."));
          return;
        }
        if (character === "\r" || character === "\n") {
          finish();
          return;
        }
        if (character === "\u007f" || character === "\b") {
          value = Array.from(value).slice(0, -1).join("");
        } else {
          value += character;
        }
      }
    };
    stdin.on("data", onData);
  });
}

function sqlString(value) {
  return `'${value.replace(/'/g, "''")}'`;
}

try {
  const password = await hiddenPrompt("Password admin (min 10 karakter): ");
  const confirmation = await hiddenPrompt("Ulangi password: ");
  if (password.length < 10 || password !== confirmation) {
    throw new Error("Password terlalu pendek atau tidak sama.");
  }

  const salt = webcrypto.getRandomValues(new Uint8Array(16));
  const key = await webcrypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(password),
    "PBKDF2",
    false,
    ["deriveBits"],
  );
  const hash = new Uint8Array(
    await webcrypto.subtle.deriveBits(
      { name: "PBKDF2", hash: "SHA-256", salt, iterations: PBKDF2_ITERATIONS },
      key,
      256,
    ),
  );
  const hex = (bytes) =>
    Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  const passwordHash = `pbkdf2$${PBKDF2_ITERATIONS}$${hex(salt)}$${hex(hash)}`;
  const sql =
    `INSERT INTO admins (username, password_hash, created_at) VALUES (` +
    `${sqlString(username)}, ${sqlString(passwordHash)}, ${Date.now()}) ` +
    "ON CONFLICT(username) DO UPDATE SET password_hash = excluded.password_hash " +
    `RETURNING username, password_hash = ${sqlString(passwordHash)} AS hash_matches;`;
  const wrangler = path.join(root, "node_modules", "wrangler", "bin", "wrangler.js");
  const child = spawn(
    process.execPath,
    [
      wrangler,
      "d1",
      "execute",
      "quiz-welding",
      remote ? "--remote" : "--local",
      "--command",
      sql,
    ],
    { cwd: root, stdio: "inherit" },
  );
  child.on("error", (error) => {
    console.error("Gagal menjalankan Wrangler:", error.message);
    process.exitCode = 1;
  });
  child.on("close", async (code) => {
    if (code !== 0) {
      process.exitCode = code ?? 1;
      return;
    }
    if (!remote) {
      console.log(`Password admin '${username}' diperbarui di D1 lokal.`);
      return;
    }
    try {
      const response = await fetch(
        "https://quiz-welding-app.askawelding.workers.dev/api/admin/login",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ username, password }),
        },
      );
      if (!response.ok) {
        console.error(
          `Password tersimpan di D1 remote, tetapi Worker menolak login (HTTP ${response.status}).`,
        );
        process.exitCode = 1;
        return;
      }
      await response.body?.cancel();
      console.log(`Password admin '${username}' tersimpan dan berhasil diverifikasi.`);
    } catch (error) {
      console.error(
        "Password tersimpan di D1 remote, tetapi verifikasi Worker gagal:",
        error.message,
      );
      process.exitCode = 1;
    }
  });
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
