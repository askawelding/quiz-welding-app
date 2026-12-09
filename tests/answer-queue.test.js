import assert from "node:assert/strict";
import test from "node:test";
import { createAnswerQueue } from "../frontend/answer-queue.js";

const tick = () => new Promise((resolve) => setImmediate(resolve));

test("jawaban yang langsung dikirim sebelum submit tetap tersimpan", async () => {
  const saved = [];
  const queue = createAnswerQueue(async (qid, answer) => {
    saved.push([qid, answer]);
  });

  queue.enqueue(4, "D");
  assert.equal(await queue.flush(), true);
  assert.deepEqual(saved, [[4, "D"]]);
  assert.equal(queue.hasPending(), false);
});

test("submit menunggu seluruh request jawaban yang masih berjalan", async () => {
  const calls = [];
  let release;
  const queue = createAnswerQueue(async (qid, answer) => {
    calls.push([qid, answer]);
    if (answer === "A")
      await new Promise((resolve) => {
        release = resolve;
      });
  });

  queue.enqueue(1, "A");
  queue.enqueue(1, "B");
  let settled = false;
  const flushing = queue.flush().then((ok) => {
    settled = true;
    return ok;
  });
  await tick();
  assert.equal(settled, false, "flush tidak boleh selesai saat request berjalan");

  release();
  assert.equal(await flushing, true);
  assert.deepEqual(calls, [
    [1, "A"],
    [1, "B"],
  ]);
});

test("flush menunggu semua soal yang masih dalam proses", async () => {
  const releases = new Map();
  const saved = [];
  const queue = createAnswerQueue(
    (qid, answer) =>
      new Promise((resolve) => {
        releases.set(qid, () => {
          saved.push([qid, answer]);
          resolve();
        });
      }),
  );

  queue.enqueue(1, "A");
  queue.enqueue(2, "B");
  queue.enqueue(3, "C");
  let settled = false;
  const flushing = queue.flush().then((ok) => {
    settled = true;
    return ok;
  });
  await tick();
  assert.equal(settled, false);
  assert.equal(saved.length, 0);

  for (const release of releases.values()) release();
  assert.equal(await flushing, true);
  assert.deepEqual(saved.sort(), [
    [1, "A"],
    [2, "B"],
    [3, "C"],
  ]);
});

test("penyimpanan gagal tidak dianggap tersimpan", async () => {
  let attempts = 0;
  const queue = createAnswerQueue(async () => {
    attempts += 1;
    throw new Error("offline");
  });

  queue.enqueue(2, "C");
  assert.equal(await queue.flush(), false);
  assert.equal(queue.hasPending(), true);
  assert.ok(attempts >= 1);
});

test("perubahan beruntun untuk soal yang sama menyimpan pilihan terakhir", async () => {
  const stored = new Map();
  let concurrent = 0;
  let maxConcurrent = 0;
  const queue = createAnswerQueue(async (qid, answer) => {
    concurrent += 1;
    maxConcurrent = Math.max(maxConcurrent, concurrent);
    await tick();
    stored.set(qid, answer);
    concurrent -= 1;
  });

  queue.enqueue(7, "A");
  queue.enqueue(7, "B");
  queue.enqueue(7, "D");
  assert.equal(await queue.flush(), true);
  assert.equal(stored.get(7), "D");
  assert.equal(maxConcurrent, 1, "satu request aktif per soal");
});

test("retry menyimpan ulang jawaban yang sebelumnya gagal", async () => {
  let online = false;
  const stored = new Map();
  const queue = createAnswerQueue(async (qid, answer) => {
    if (!online) throw new Error("offline");
    stored.set(qid, answer);
  });

  queue.enqueue(3, "B");
  assert.equal(await queue.flush(), false);
  online = true;
  queue.retry();
  assert.equal(await queue.flush(), true);
  assert.equal(stored.get(3), "B");
});
