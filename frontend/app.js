import { el, api, ApiError, fmtDate, fmtDur, brand, alertModal } from "./common.js";
import { createAnswerQueue } from "./answer-queue.js";
const root = document.getElementById("app");
const KEY = "quiz_token";
const tok = () => localStorage.getItem(KEY);
const show = (...n) => {
  const canTransition =
    typeof document.startViewTransition === "function" &&
    !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const screen = el(
    "div",
    { class: canTransition ? "" : "screen-transition" },
    ...n,
  );
  const update = () => {
    root.replaceChildren(screen);
    window.scrollTo(0, 0);
  };
  if (canTransition) {
    try {
      const transition = document.startViewTransition(update);
      const reportError = (error) => {
        if (error.name !== "InvalidStateError") console.error(error);
      };
      transition.ready.catch(reportError);
      transition.finished.catch(reportError);
    } catch (error) {
      if (error.name !== "InvalidStateError") throw error;
      update();
    }
  } else update();
};

async function boot() {
  if (!tok()) return landing();
  try {
    const s = await api("/api/attempt", { token: tok() });
    if (s.status === "COMPLETED") return result();
    if (s.status === "IN_PROGRESS") return quiz(s);
    localStorage.removeItem(KEY);
    landing();
  } catch (e) {
    if (e.status === 401) {
      localStorage.removeItem(KEY);
      return landing();
    }
    show(
      brand(""),
      el(
        "div",
        { class: "wrap" },
        el(
          "div",
          { class: "card" },
          el("div", { class: "err", role: "alert" }, e.message),
          el("button", { onclick: boot }, "Coba lagi"),
        ),
      ),
    );
  }
}

function landing(msg) {
  let selectedCode = "";
  let lookupTimer;
  let lookupSequence = 0;
  const name = el("input", {
    id: "n",
    name: "name",
    type: "search",
    required: true,
    maxlength: 100,
    placeholder: "Ketik nama untuk mencari",
    "aria-describedby": "participant-search-help participant-search-status",
    autocorrect: "off",
    autocapitalize: "off",
    spellcheck: false,
    oninput: () => {
      selectedCode = "";
      dep.textContent = "Pilih nama peserta terlebih dahulu";
      results.replaceChildren();
      name.setCustomValidity("");
      name.removeAttribute("aria-invalid");
      err.hidden = true;
      clearTimeout(lookupTimer);
      const sequence = ++lookupSequence;
      const query = name.value.trim();
      if (query.length < 2) {
        searchStatus.textContent = "Ketik minimal 2 karakter untuk mencari nama.";
        return;
      }
      searchStatus.textContent = "Mencari peserta…";
      lookupTimer = setTimeout(async () => {
        try {
          const response = await api(
            "/api/participants?" + new URLSearchParams({ q: query }),
          );
          if (sequence !== lookupSequence) return;
          results.replaceChildren(
            ...response.rows.map((participant) =>
              el(
                "li",
                {},
                el(
                  "button",
                  {
                    class: "participant-option",
                    type: "button",
                    onclick: () => {
                      selectedCode = participant.participant_code;
                      name.value = participant.name_original;
                      dep.textContent = participant.department;
                      results.replaceChildren();
                      searchStatus.textContent = `Peserta dipilih · ${participant.participant_code}`;
                      name.setCustomValidity("");
                      name.removeAttribute("aria-invalid");
                    },
                  },
                  el("span", {}, participant.name_original),
                  el(
                    "small",
                    {},
                    `${participant.department} · ${participant.participant_code}`,
                  ),
                ),
              ),
            ),
          );
          searchStatus.textContent = response.rows.length
            ? `${response.rows.length} nama ditemukan. Pilih nama yang sesuai.`
            : "Nama tidak ditemukan. Hubungi administrator untuk menambahkan peserta.";
        } catch (error) {
          if (sequence !== lookupSequence) return;
          searchStatus.textContent = error.message;
          results.replaceChildren();
        }
      }, 200);
    },
  });
  const dep = el(
    "output",
    {
      id: "d",
      class: "participant-department-value",
      "aria-label": "Departemen peserta yang dipilih",
      "aria-live": "polite",
    },
    "Belum dipilih",
  );
  const results = el("ul", {
    class: "participant-results",
    "aria-label": "Hasil pencarian peserta",
  });
  const searchStatus = el(
    "p",
    { class: "small muted participant-search-status", id: "participant-search-status", role: "status", "aria-live": "polite" },
    "Ketik minimal 2 karakter untuk mencari nama.",
  );
  const err = el("div", { class: "err", role: "alert", hidden: !msg }, msg);
  const btn = el("button", { type: "submit" }, "Mulai Evaluasi");
  const form = el(
    "form",
    {
      onsubmit: async (ev) => {
        ev.preventDefault();
        if (!selectedCode) {
          name.setCustomValidity("Pilih nama dari daftar peserta yang terdaftar.");
          name.setAttribute("aria-invalid", "true");
          name.reportValidity();
          return;
        }
        btn.disabled = true;
        err.hidden = true;
        try {
          const r = await api("/api/start", {
            method: "POST",
            body: { participant_code: selectedCode },
          });
          localStorage.setItem(KEY, r.token);
          boot();
        } catch (e) {
          err.textContent = e.message;
          err.hidden = false;
          btn.disabled = false;
        }
      },
      class: "card admin-login-card evaluation-form-card",
      "aria-labelledby": "evaluation-form-title",
    },
    el("p", { class: "eyebrow" }, "DATA PESERTA"),
    el("h1", { id: "evaluation-form-title" }, "Mulai evaluasi"),
    el("p", { class: "muted" }, "Cari dan pilih nama peserta yang terdaftar."),
    el(
      "search",
      { class: "participant-search" },
      el("label", { for: "n" }, "Nama lengkap"),
      name,
      el(
        "p",
        { class: "small muted", id: "participant-search-help" },
        "Pilih nama dari hasil pencarian untuk mengisi departemen otomatis.",
      ),
      results,
      searchStatus,
    ),
    el(
      "div",
      { class: "participant-department-display" },
      el("span", { class: "small muted" }, "Departemen"),
      dep,
    ),
    err,
    el("div", { class: "form-actions" }, btn),
  );
  show(
    el(
      "main",
      { class: "admin-login-layout evaluation-layout" },
      el(
        "section",
        {
          class: "evaluation-form-wrap",
          "aria-label": "Data peserta evaluasi",
        },
        el(
          "div",
          { class: "evaluation-mobile-header" },
          el(
            "a",
            { class: "login-brand", href: "/" },
            el("img", { src: "/icon.svg", alt: "", class: "login-logo" }),
            el(
              "span",
              {},
              el("b", {}, "Welding Department"),
              el("small", {}, "PT. Auto Aska Indonesia"),
            ),
          ),
          el("a", { class: "top-link", href: "/admin.html" }, "Akses admin"),
        ),
        el(
          "a",
          {
            class: "top-link login-back evaluation-desktop-admin",
            href: "/admin.html",
          },
          "Akses admin",
        ),
        form,
      ),
      el(
        "section",
        {
          class: "login-story evaluation-story",
          "aria-labelledby": "evaluation-story-title",
        },
        el(
          "a",
          { class: "login-brand", href: "/" },
          el("img", { src: "/icon.svg", alt: "", class: "login-logo" }),
          el(
            "span",
            {},
            el("b", {}, "Welding Department"),
            el("small", {}, "PT. Auto Aska Indonesia"),
          ),
        ),
        el(
          "div",
          { class: "login-story-copy" },
          el("p", { class: "eyebrow" }, "EVALUASI POINT CHECK"),
          el(
            "h2",
            { id: "evaluation-story-title" },
            "Uji pemahaman. Perkuat proses.",
          ),
          el(
            "p",
            { class: "muted" },
            "Kerjakan evaluasi mesin Stationary Spot Welding SS-E melalui 25 soal pilihan ganda.",
          ),
          el(
            "ul",
            { class: "login-features" },
            [
              "Waktu pengerjaan 10:00 untuk 25 soal",
              "Setiap nama hanya dapat mengikuti evaluasi satu kali",
            ].map((label) =>
              el(
                "li",
                {},
                el("span", { class: "feature-dot", "aria-hidden": "true" }),
                label,
              ),
            ),
          ),
        ),
      ),
    ),
  );
}

function quiz(s) {
  const remainingMs = Number(s.remaining_ms);
  if (!Number.isSafeInteger(remainingMs) || remainingMs < 0)
    throw new ApiError(0, "Sisa waktu evaluasi tidak valid. Muat ulang halaman.");
  const Q = s.questions,
    ans = {
      ...Object.fromEntries(Object.entries(s.answers).map(([k, v]) => [+k, v])),
    };
  let timerDeadline = performance.now() + remainingMs;
  let i = Math.max(
    0,
    Q.findIndex((q) => !ans[q.id]),
  );
  const status = el("span", { class: "save", "aria-live": "polite" });
  const timer = el("span", {
    class: "quiz-timer",
    role: "timer",
    "aria-live": "off",
  });
  const dlg = el("dialog", {});
  const body = el("div");
  let saveInterval;
  let timerInterval;
  let syncInterval;
  let retryTimeout;
  let timeoutStarted = false;
  let timeoutRequestInFlight = false;
  const stopTimers = () => {
    clearInterval(saveInterval);
    clearInterval(timerInterval);
    clearInterval(syncInterval);
    clearTimeout(retryTimeout);
  };
  show(
    brand(s.name + " · " + s.department),
    el("main", { class: "wrap" }, body),
    dlg,
  );

  const queue = createAnswerQueue(
    async (qid, answer) => {
      try {
        await api("/api/attempt/answers", {
          method: "PUT",
          token: tok(),
          body: { question_id: qid, answer },
        });
      } catch (e) {
        // Sesi berakhir, dijeda, atau waktu habis: serahkan ke server.
        if (e.status === 401 || e.status === 409) {
          stopTimers();
          boot();
        }
        throw e;
      }
    },
    ({ pending, saving, failed }) => {
      status.textContent = saving
        ? "Menyimpan…"
        : failed
          ? "Belum tersimpan, akan dicoba lagi"
          : pending
            ? "Menunggu tersimpan"
            : "Tersimpan";
      status.className = "save" + (failed || pending ? " bad" : "");
    },
  );
  saveInterval = setInterval(() => queue.retry(), 5000);
  const flush = () => queue.flush();
  const answered = () => Q.filter((q) => ans[q.id]).length;

  async function submitAtTimeout() {
    if (timeoutRequestInFlight) return;
    timeoutRequestInFlight = true;
    try {
      // Waktu server yang menentukan. Simpan dulu jawaban yang masih tertunda;
      // server tetap menolak jawaban yang datang setelah waktu habis.
      await flush();
      await api("/api/attempt/submit", {
        method: "POST",
        token: tok(),
        body: { auto: true },
      });
      stopTimers();
      if (dlg.open) dlg.close();
      result();
    } catch (e) {
      if (e.status === 409 && e.detail && e.detail.code === "TIME_REMAINING") {
        // Deadline lokal keliru: server masih punya waktu. Ambil ulang dari server.
        stopTimers();
        timeoutRequestInFlight = false;
        return boot();
      }
      if (e.status === 401 || e.status === 409) {
        stopTimers();
        return boot();
      }
      timeoutRequestInFlight = false;
      status.textContent =
        "Waktu habis. Pengiriman otomatis gagal; akan dicoba lagi.";
      retryTimeout = setTimeout(() => {
        timeoutRequestInFlight = false;
        submitAtTimeout();
      }, 5000);
    }
  }

  async function resyncTimer() {
    if (timeoutStarted) return;
    try {
      const s = await api("/api/attempt", { token: tok() });
      if (s.status !== "IN_PROGRESS") {
        stopTimers();
        return boot();
      }
      const ms = Number(s.remaining_ms);
      if (Number.isSafeInteger(ms) && ms >= 0) {
        timerDeadline = performance.now() + ms;
        updateTimer();
      }
    } catch (e) {
      if (e.status === 401 || e.status === 409) {
        stopTimers();
        boot();
      }
    }
  }

  function expire() {
    if (timeoutStarted) return;
    timeoutStarted = true;
    clearInterval(timerInterval);
    if (dlg.open) dlg.close();
    body.querySelectorAll("input, button").forEach((control) => {
      control.disabled = true;
    });
    status.textContent = "Waktu habis. Jawaban dikirim otomatis...";
    submitAtTimeout();
  }

  function updateTimer() {
    const remaining = Math.max(0, timerDeadline - performance.now());
    const seconds = Math.ceil(remaining / 1000);
    const minutes = Math.floor(seconds / 60);
    const remainder = seconds % 60;
    timer.textContent = `${String(minutes).padStart(2, "0")}:${String(remainder).padStart(2, "0")}`;
    timer.setAttribute(
      "aria-label",
      `Waktu tersisa ${minutes} menit ${remainder} detik`,
    );
    timer.classList.toggle("urgent", seconds <= 30);
    if (remaining === 0) expire();
  }

  function draw() {
    const q = Q[i],
      n = answered();
    body.replaceChildren(
      el(
        "div",
        { class: "card" },
        el(
          "div",
          { class: "qhead" },
          el("span", {}, `Soal ${i + 1} dari ${Q.length}`),
          el("span", {}, `${n}/${Q.length} terjawab`),
          timer,
          status,
        ),
        el(
          "div",
          {
            class: "bar",
            role: "progressbar",
            "aria-valuemin": 0,
            "aria-valuemax": Q.length,
            "aria-valuenow": n,
          },
          el("i", { style: `width:${(n / Q.length) * 100}%` }),
        ),
        el("div", { class: "qtext", id: "qt" }, q.text),
        el(
          "div",
          { role: "radiogroup", "aria-labelledby": "qt" },
          Object.entries(q.options).map(([k, t]) =>
            el(
              "label",
              { class: "opt" + (ans[q.id] === k ? " sel" : "") },
              el("input", {
                type: "radio",
                name: "o",
                value: k,
                checked: ans[q.id] === k,
                onchange: () => {
                  ans[q.id] = k;
                  queue.enqueue(q.id, k);
                  draw();
                },
              }),
              el("span", {}, el("b", {}, k + "."), " " + t),
            ),
          ),
        ),
        el(
          "div",
          { class: "nav" },
          el(
            "button",
            {
              class: "ghost",
              disabled: i === 0,
              onclick: () => {
                i--;
                draw();
              },
            },
            "← Kembali",
          ),
          i < Q.length - 1
            ? el(
                "button",
                {
                  onclick: () => {
                    i++;
                    draw();
                  },
                },
                "Lanjut →",
              )
            : el("button", { onclick: confirmSubmit }, "Kirim Jawaban"),
        ),
      ),
      el(
        "div",
        { class: "card question-map" },
        el("h2", {}, "Navigasi soal"),
        el(
          "div",
          { class: "grid" },
          Q.map((x, j) =>
            el(
              "button",
              {
                class: (ans[x.id] ? "done " : "") + (j === i ? "cur" : ""),
                "aria-label": `Soal ${j + 1}${ans[x.id] ? ", sudah dijawab" : ", belum dijawab"}`,
                onclick: () => {
                  i = j;
                  draw();
                },
              },
              j + 1,
            ),
          ),
        ),
        el(
          "p",
          { class: "small muted" },
          "Oranye = sudah dijawab. Kotak hitam = soal saat ini.",
        ),
        el(
          "div",
          { class: "form-actions" },
          el(
            "button",
            { class: "ghost", onclick: confirmSubmit },
            "Kirim Jawaban",
          ),
        ),
      ),
    );
  }

  function confirmSubmit() {
    const miss = Q.findIndex((q) => !ans[q.id]);
    if (miss >= 0) {
      i = miss;
      draw();
      const c = Q.length - answered();
      return alertModal(
        `Masih ada ${c} soal yang belum dijawab. Anda dipindahkan ke soal pertama yang kosong.`,
      );
    }
    const err = el("div", { class: "err", role: "alert", hidden: true });
    const go = el(
      "button",
      {
        onclick: async () => {
          go.disabled = true;
          err.hidden = true;
          try {
            if (!(await flush()))
              throw new ApiError(
                0,
                "Beberapa jawaban belum tersimpan. Periksa koneksi lalu coba lagi.",
              );
            await api("/api/attempt/submit", { method: "POST", token: tok() });
            stopTimers();
            dlg.close();
            result();
          } catch (e) {
            err.textContent = e.message;
            err.hidden = false;
            go.disabled = false;
          }
        },
      },
      "Ya, kirim",
    );
    dlg.replaceChildren(
      el("h2", {}, "Kirim jawaban final?"),
      el(
        "p",
        {},
        "Setelah dikirim, jawaban tidak dapat diubah dan Anda tidak bisa mengulang.",
      ),
      err,
      el(
        "div",
        { class: "row" },
        el(
          "button",
          { class: "ghost", onclick: () => dlg.close() },
          "Periksa lagi",
        ),
        go,
      ),
    );
    dlg.showModal();
  }
  draw();
  timerInterval = setInterval(updateTimer, 250);
  syncInterval = setInterval(resyncTimer, 30000);
  updateTimer();
}

async function result() {
  try {
    const r = await api("/api/result", { token: tok() });
    show(
      brand("Hasil evaluasi"),
      el(
        "main",
        { class: "wrap" },
        el(
          "div",
          { class: "card" },
          el("h1", {}, "Hasil Evaluasi"),
          el("p", { class: "muted" }, `${r.name} · ${r.department}`),
          el(
            "div",
            { class: "sum" },
            el(
              "div",
              {
                class: "ring",
                style: `--p:${r.percent}`,
                role: "img",
                "aria-label": `Nilai ${r.score}`,
              },
              el("div", {}, String(r.score)),
            ),
            el(
              "div",
              { class: "stats" },
              [
                ["Nilai akhir", r.score],
                ["Jumlah soal", r.total],
                ["Benar", r.correct],
                ["Salah", r.wrong],
                ["Persentase benar", r.percent + "%"],
                ["Tanggal", fmtDate(r.started_at)],
                ["Waktu penyelesaian", fmtDur(r.duration_seconds)],
              ].map(([a, b]) =>
                el(
                  "div",
                  { class: "stat" },
                  el("small", {}, a),
                  el("b", {}, String(b)),
                ),
              ),
            ),
          ),
        ),
        el("h2", { class: "review-title" }, "Pembahasan per soal"),
        ...r.review.map((q) =>
          el(
            "div",
            { class: "rv " + (q.is_correct ? "ok" : "no") },
            el("p", {}, el("b", {}, `${q.id}. `), q.text),
            el(
              "p",
              { class: "a" },
              el(
                "span",
                { class: "tag " + (q.is_correct ? "ok" : "no") },
                q.is_correct ? "✓ Benar" : "✗ Salah",
              ),
            ),
            el(
              "p",
              { class: "a" },
              "Jawaban Anda: ",
              el("b", {}, `${q.answer}. `),
              q.options[q.answer] || "-",
            ),
            !q.is_correct &&
              el(
                "p",
                { class: "a" },
                "Jawaban benar: ",
                el("b", {}, `${q.correct}. `),
                q.options[q.correct],
              ),
          ),
        ),
      ),
    );
  } catch (e) {
    e.status === 401
      ? (localStorage.removeItem(KEY), landing())
      : show(
          brand(""),
          el("div", { class: "wrap" }, el("div", { class: "err" }, e.message)),
        );
  }
}

boot();
