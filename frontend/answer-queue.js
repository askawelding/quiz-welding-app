// Antrean penyimpanan jawaban: satu request aktif per soal, jawaban terbaru menang.
// Hanya nilai yang benar-benar diterima server yang dianggap tersimpan.
export function createAnswerQueue(saveAnswer, onChange = () => {}) {
  const latest = new Map(); // question_id -> jawaban yang belum tersimpan
  const running = new Map(); // question_id -> promise request aktif
  const failed = new Map(); // question_id -> error terakhir

  const notify = () =>
    onChange({
      pending: latest.size,
      saving: running.size,
      failed: failed.size,
    });

  function pump(qid) {
    const active = running.get(qid);
    if (active) return active;
    const task = (async () => {
      try {
        while (latest.has(qid)) {
          const answer = latest.get(qid);
          try {
            await saveAnswer(qid, answer);
          } catch (error) {
            // Biarkan nilai terbaru tetap di antrean supaya bisa dicoba lagi.
            failed.set(qid, error);
            notify();
            return;
          }
          failed.delete(qid);
          if (latest.get(qid) === answer) latest.delete(qid);
          notify();
        }
      } finally {
        running.delete(qid);
        notify();
      }
    })();
    running.set(qid, task);
    notify();
    return task;
  }

  function enqueue(qid, answer) {
    latest.set(qid, answer);
    return pump(qid);
  }

  function retry() {
    for (const qid of [...latest.keys()]) pump(qid);
  }

  async function settle() {
    while (running.size) await Promise.allSettled([...running.values()]);
  }

  async function flush() {
    await settle();
    if (latest.size) {
      retry();
      await settle();
    }
    return latest.size === 0 && failed.size === 0;
  }

  const hasPending = () => latest.size > 0 || running.size > 0;

  return { enqueue, retry, flush, hasPending };
}
