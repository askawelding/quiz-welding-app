import {
  el,
  api,
  fmtDate,
  fmtDur,
  brand,
  confirmModal,
  alertModal,
} from "./common.js";
const root = document.getElementById("app"),
  KEY = "admin_token";
const tok = () => sessionStorage.getItem(KEY);
const call = async (p, o = {}) => {
  try {
    // pass admin: true for mutating requests to include CSRF token
    const isMutating = o.method === "POST" || o.method === "PUT" || o.method === "DELETE";
    return await api(p, { ...o, token: tok(), admin: isMutating });
  } catch (e) {
    if (e.status === 401) {
      sessionStorage.removeItem(KEY);
      login(e.message);
    }
    if (e.status === 403) {
      sessionStorage.removeItem(KEY);
      login("Sesi tidak valid. Login ulang.");
    }
    throw e;
  }
};
const show = (...n) => {
  const canTransition =
    typeof document.startViewTransition === "function" &&
    !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const screen = el(
    "div",
    { class: canTransition ? "" : "screen-transition" },
    ...n,
  );
  const update = () => root.replaceChildren(screen);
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

function login(msg) {
  const u = el("input", {
      id: "u",
      name: "username",
      type: "text",
      autocomplete: "username",
      autocorrect: "off",
      autocapitalize: "none",
      spellcheck: false,
      enterkeyhint: "next",
      required: true,
    }),
    p = el("input", {
      id: "p",
      name: "password",
      type: "password",
      autocomplete: "current-password",
      enterkeyhint: "done",
      required: true,
    });
  const err = el("div", { class: "err", role: "alert", hidden: !msg }, msg);
  const submit = el("button", { type: "submit" }, "Masuk ke dashboard");
  const brandLink = () =>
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
    );
  show(
    el(
      "main",
      { class: "admin-login-layout" },
      el(
        "section",
        { class: "login-story", "aria-labelledby": "login-story-title" },
        brandLink(),
        el(
          "div",
          { class: "login-story-copy" },
          el("p", { class: "eyebrow" }, "PORTAL ADMINISTRATOR"),
          el("h2", { id: "login-story-title" }, "Evaluasi lebih terarah."),
          el(
            "p",
            { class: "muted" },
            "Pantau progres, tinjau jawaban peserta, dan tindak lanjuti hasil dalam satu dashboard.",
          ),
          el(
            "ul",
            { class: "login-features" },
            [
              "Ringkasan hasil dan progres",
              "Tinjau jawaban per peserta",
              "Ekspor rekap ke Excel",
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
      el(
        "section",
        {
          class: "admin-login-wrap",
          "aria-label": "Masuk sebagai administrator",
        },
        el(
          "div",
          { class: "admin-login-mobile-header" },
          el("a", { class: "top-link", href: "/" }, "Kembali ke evaluasi"),
          brandLink(),
        ),
        el("a", { class: "top-link login-back", href: "/" }, "Kembali ke evaluasi"),
        el(
          "form",
          {
            class: "card admin-login-card",
            "aria-label": "Login administrator",
            onsubmit: async (ev) => {
              ev.preventDefault();
              err.hidden = true;
              submit.disabled = true;
              try {
                const r = await api("/api/admin/login", {
                  method: "POST",
                  body: { username: u.value, password: p.value },
                });
                sessionStorage.setItem(KEY, r.token);
                dash();
              } catch (e) {
                err.textContent = e.message;
                err.hidden = false;
              } finally {
                submit.disabled = false;
              }
            },
          },
          el("p", { class: "eyebrow" }, "AKSES ADMIN"),
          el("h1", {}, "Selamat datang"),
          el(
            "p",
            { class: "muted" },
            "Masuk untuk mengelola evaluasi dan hasil peserta.",
          ),
          el("label", { for: "u" }, "Username"),
          u,
          el("label", { for: "p" }, "Password"),
          p,
          err,
          el("div", { class: "form-actions" }, submit),
        ),
      ),
    ),
  );
}

const st = { q: "", department: "", status: "", sort: "date_desc", page: 1, showHidden: true, rosterPage: 1 };
async function dash() {
  const body = el("div", { class: "admin-data" }),
    kp = el("div", {
      class: "kpis admin-kpis",
      id: "overview",
      "aria-label": "Ringkasan evaluasi",
    }),
    rosterBody = el("tbody"),
    rosterCount = el("p", { class: "small muted", role: "status", "aria-live": "polite" }),
    rosterError = el("p", { class: "err", role: "alert", hidden: true }),
    error = el("p", { class: "err", role: "alert", hidden: true });
  let rosterQuery = "";
  let rosterTimer;
  const rosterSearch = el("input", {
    type: "search",
    name: "participant-search",
    placeholder: "Cari nama peserta",
    "aria-label": "Cari peserta terdaftar",
    oninput: () => {
      clearTimeout(rosterTimer);
      rosterTimer = setTimeout(() => {
        rosterQuery = rosterSearch.value.trim();
        loadRoster();
      }, 250);
    },
  });
  const importHint = el(
    "p",
    { class: "small muted participant-import-hint" },
    "Sheet pertama, baris pertama: kolom Nama dan Departemen. ID dibuat otomatis.",
  );
  const rosterFile = el("input", {
    id: "participant-xlsx",
    name: "participant-file",
    type: "file",
    accept: ".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    required: true,
    onchange: () => {
      importHint.hidden = false;
    },
  });
  const importButton = el(
    "button",
    { type: "submit", class: "participant-import-button" },
    "Import peserta",
  );
  // Manual participant add button
  const addParticipantBtn = el(
    "button",
    { type: "button", class: "sm", onclick: () => openAddParticipantModal() },
    "Tambah peserta manual",
  );

  async function openAddParticipantModal() {
    const nameInput = el("input", {
      id: "participant-add-name",
      name: "name",
      type: "text",
      minlength: 3,
      maxlength: 100,
      required: true,
      autocomplete: "name",
      placeholder: "Nama lengkap",
    });
    const deptInput = el("input", {
      type: "text",
      minlength: 2,
      maxlength: 100,
      required: true,
      placeholder: "Departemen",
      list: "participant-department-options",
      "aria-label": "Departemen",
    });
    const deptOptions = el("datalist", { id: "participant-department-options" });
    const addError = el("p", { class: "err", role: "alert", hidden: true });
    const addSubmit = el("button", { type: "submit" }, "Tambah peserta");
    const addDialog = el(
      "dialog",
      {
        class: "app-dialog participant-add-dialog",
        "aria-labelledby": "participant-add-title",
      },
      el("h1", { id: "participant-add-title" }, "Tambah peserta baru"),
      el(
        "form",
        {
          class: "participant-add-form",
          "aria-labelledby": "participant-add-title",
          onsubmit: async (event) => {
            event.preventDefault();
            addError.hidden = true;
            addSubmit.disabled = true;
            try {
              const result = await call("/api/admin/participants", {
                method: "POST",
                body: {
                  name: nameInput.value,
                  department: deptInput.value,
                },
              });
              addDialog.close();
              await load();
              alertModal(`Peserta "${result.name}" ditambahkan dengan ID ${result.participant_code}.`);
            } catch (e) {
              if (e.status === 401 || e.status === 403) return;
              addError.textContent = e.message;
              addError.hidden = false;
              if (e.status === 409) nameInput.focus();
            } finally {
              addSubmit.disabled = false;
            }
          },
        },
        el("label", { for: nameInput.id }, "Nama lengkap"),
        nameInput,
        el("label", { for: deptInput.id }, "Departemen"),
        deptInput,
        deptOptions,
        addError,
        el(
          "div",
          { class: "dialog-actions" },
          el(
            "button",
            { class: "ghost", type: "button", onclick: () => addDialog.close() },
            "Batal",
          ),
          addSubmit,
        ),
      ),
    );
    document.body.append(addDialog);
    addDialog.showModal();
    document.addEventListener("keydown", function escHandler(e) {
      if (e.key === "Escape") {
        addDialog.close();
        addDialog.remove();
        document.removeEventListener("keydown", escHandler);
      }
    });
    // Load departments for datalist suggestions
    try {
      const s = await call("/api/admin/summary");
      s.departments.forEach((d) =>
        deptOptions.append(el("option", { value: d })),
      );
    } catch (e) {
      // ignore
    }
  }

  const importForm = el(
    "form",
    {
      class: "participant-import-form",
      "aria-labelledby": "participant-import-title",
      onsubmit: async (event) => {
        event.preventDefault();
        rosterError.hidden = true;
        const file = rosterFile.files?.[0];
        if (!file) {
          rosterError.textContent = "Pilih file Excel .xlsx terlebih dahulu.";
          rosterError.hidden = false;
          rosterFile.focus();
          return;
        }
        importButton.disabled = true;
        try {
          const result = await call("/api/admin/participants/import", {
            method: "POST",
            rawBody: file,
            contentType:
              file.type ||
              "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
          });
          const invalidRows = result.rejected_count
            ? ` ${result.rejected_count} baris tidak valid dilewati.`
            : "";
          rosterFile.value = "";
          importHint.hidden = true;
          await load();
          alertModal(
            `Impor selesai: ${result.imported} peserta baru ditambahkan, ${result.skipped} nama yang sudah terdaftar dilewati.${invalidRows}`,
          );
        } catch (e) {
          if (e.status === 401 || e.status === 403) return;
          rosterError.textContent = e.message;
          rosterError.hidden = false;
        } finally {
          importButton.disabled = false;
        }
      },
    },
    el(
      "div",
      { class: "participant-file-field" },
      el("label", { for: "participant-xlsx" }, "Pilih file Excel (.xlsx)"),
      rosterFile,
    ),
    el("div", { class: "participant-import-actions" }, importButton),
    importHint,
    rosterError,
  );
  const field = (label, control) =>
    el("label", { class: "filter-field" }, el("span", {}, label), control);
  const depSel = el(
    "select",
    {
      "aria-label": "Filter departemen",
      onchange: (e) => {
        st.department = e.target.value;
        st.page = 1;
        load();
      },
    },
    el("option", { value: "" }, "Semua departemen"),
  );
  const search = el("input", {
    type: "search",
    placeholder: "Nama peserta",
    "aria-label": "Cari nama",
    oninput: (e) => {
      clearTimeout(search.t);
      search.t = setTimeout(() => {
        st.q = e.target.value;
        st.page = 1;
        load();
      }, 300);
    },
  });
  const sel = (label, key, opts) =>
    el(
      "select",
      {
        "aria-label": label,
        onchange: (e) => {
          st[key] = e.target.value;
          st.page = 1;
          load();
        },
      },
      opts.map(([v, t]) =>
        el("option", { value: v, selected: st[key] === v }, t),
      ),
    );
  const dl = el(
    "button",
    {
      class: "admin-export",
      type: "button",
      onclick: async () => {
        dl.disabled = true;
        error.hidden = true;
        try {
          const r = await call("/api/admin/export.xlsx", { raw: true });
          const url = URL.createObjectURL(await r.blob());
          const a = el("a", { href: url, download: "rekap-evaluasi.xlsx" });
          document.body.append(a);
          a.click();
          a.remove();
          window.setTimeout(() => URL.revokeObjectURL(url), 1000);
        } catch (e) {
          error.textContent = e.message;
          error.hidden = false;
        } finally {
          dl.disabled = false;
        }
      },
    },
    "Unduh Excel",
  );

  // Settings panel elements
  const settingsError = el("p", { class: "err", role: "alert", hidden: true });
  const timerInput = el("input", {
    type: "number",
    id: "timer-input",
    min: 1,
    max: 60,
    step: 1,
    placeholder: "5",
    "aria-label": "Batas waktu evaluasi (menit)",
  });
  const timerLabel = el("label", { for: "timer-input" }, "Timer evaluasi (menit):");
  const timerHelp = el(
    "p",
    { class: "small muted" },
    "Default: 5 menit. Ubah hanya terapkan untuk percobaan baru.",
  );
  // Pause toggle switch (like Tampilkan Tersembunyi)
  const pauseToggleCheckbox = el("input", {
    type: "checkbox",
    id: "pause-toggle",
    "aria-label": "Pause evaluasi",
  });
  const pauseToggleSlider = el("span", { class: "pause-toggle-slider" });
  const pauseToggleSwitch = el("label", { class: "pause-toggle-switch", for: "pause-toggle" }, pauseToggleCheckbox, pauseToggleSlider);
  const pauseToggleLabel = el("span", { class: "pause-toggle-label" }, "Pause evaluasi");
  const pauseToggle = el("div", { class: "pause-toggle-field" }, pauseToggleLabel, pauseToggleSwitch);

  pauseToggleCheckbox.onchange = async () => {
    try {
      const result = await call("/api/admin/quiz/toggle-pause", { method: "POST" });
      pauseToggleCheckbox.checked = result.quiz_paused;
      pauseToggleLabel.textContent = result.quiz_paused ? "Pause aktif" : "Pause evaluasi";
      alertModal(result.quiz_paused ? "Evaluasi dimuaskan." : "Evaluasi dilanjutkan.");
    } catch (e) {
      pauseToggleCheckbox.checked = !pauseToggleCheckbox.checked;
      alertModal(`Gagal: ${e.message}`);
    }
  };

  // Quiz management panel elements
  const quizList = el("div", { class: "quiz-list" });
  const quizCreateBtn = el(
    "button",
    { type: "button", class: "sm ghost", onclick: () => openCreateQuizModal() },
    "Buat ujian baru",
  );
  const importQuizBtn = el(
    "button",
    { type: "button", class: "sm", onclick: () => importQuizQuestions() },
    "Import soal",
  );
  const quizChoices = [];

  function openCreateQuizModal() {
    const quizNameInput = el("input", {
      id: "quiz-name",
      name: "name",
      type: "text",
      minlength: 1,
      maxlength: 100,
      required: true,
      placeholder: "Nama ujian",
    });
    const quizError = el("p", { class: "err", role: "alert", hidden: true });
    const quizSubmit = el("button", { type: "submit" }, "Buat");
    const quizDialog = el(
      "dialog",
      {
        class: "app-dialog quiz-create-dialog",
        "aria-labelledby": "quiz-create-title",
      },
      el("h1", { id: "quiz-create-title" }, "Buat ujian baru"),
      el(
        "form",
        {
          class: "quiz-create-form",
          "aria-labelledby": "quiz-create-title",
          onsubmit: async (event) => {
            event.preventDefault();
            quizError.hidden = true;
            quizSubmit.disabled = true;
            try {
              const result = await call("/api/admin/quizzes", {
                method: "POST",
                body: { name: quizNameInput.value },
              });
              quizDialog.close();
              await loadQuizzes();
              alertModal(`Ujian "${result.name}" dibuat.`);
            } catch (e) {
              quizError.textContent = e.message;
              quizError.hidden = false;
            } finally {
              quizSubmit.disabled = false;
            }
          },
        },
        el("label", { for: quizNameInput.id }, "Nama ujian"),
        quizNameInput,
        quizError,
        el(
          "div",
          { class: "dialog-actions" },
          el(
            "button",
            { class: "ghost", type: "button", onclick: () => quizDialog.close() },
            "Batal",
          ),
          quizSubmit,
        ),
      ),
    );
    document.body.append(quizDialog);
    quizDialog.addEventListener("close", () => quizDialog.remove());
    quizDialog.showModal();
  }

  function quizCard(quiz) {
    const running = quiz.is_active;
    return el(
      "div",
      { class: `quiz-item${running ? " is-active" : ""}`, "aria-label": `Ujian: ${quiz.name}` },
      el(
        "div",
        { class: "quiz-item-main" },
        el("span", { class: "quiz-name" }, quiz.name),
        el("span", { class: "quiz-meta" }, `${quiz.question_count} soal`),
        running ? el("span", { class: "quiz-active-badge" }, "Sedang berjalan") : null,
      ),
      el(
        "div",
        { class: "quiz-actions" },
        el(
          "button",
          { class: "sm ghost", type: "button", onclick: () => viewQuizQuestions(quiz.id, quiz.name) },
          "Lihat soal",
        ),
        running
          ? el("button", { class: "sm danger", type: "button", onclick: () => deactivateQuiz(quiz) }, "Hentikan")
          : el("button", { class: "sm ghost", type: "button", onclick: () => activateQuiz(quiz) }, "Aktifkan"),
        running
          ? null
          : el("button", { class: "sm ghost", type: "button", onclick: () => deleteQuiz(quiz.id) }, "Hapus"),
      ),
    );
  }

  async function loadQuizzes() {
    try {
      const { quizzes } = await call("/api/admin/quizzes");
      quizChoices.splice(0, quizChoices.length, ...quizzes);
      const running = quizzes.find((q) => q.is_active);
      const others = quizzes.filter((q) => !q.is_active);
      quizList.replaceChildren(
        el("p", { class: "quiz-group-title" }, "Sedang berjalan"),
        running
          ? quizCard(running)
          : el("p", { class: "quiz-empty" }, "Belum ada ujian berjalan. Aktifkan salah satu ujian di bawah."),
        el(
          "div",
          { class: "quiz-group-head" },
          el("p", { class: "quiz-group-title" }, "Ujian lain"),
          importQuizBtn,
        ),
        others.length
          ? el("div", { class: "quiz-list-items" }, ...others.map(quizCard))
          : el("p", { class: "quiz-empty" }, "Tidak ada ujian lain."),
      );
    } catch (e) {
      quizList.textContent = "Gagal memuat ujian.";
    }
  }

  function activateQuiz(quiz) {
    const running = quizChoices.find((q) => q.is_active && q.id !== quiz.id);
    if (running) {
      alertModal(`Ujian "${running.name}" masih berjalan. Hentikan dulu sebelum mengaktifkan ujian lain.`);
      return;
    }
    confirmModal(
      { title: "Aktifkan ujian?", message: `"${quiz.name}" akan langsung dipakai peserta.`, confirmLabel: "Aktifkan" },
      () => toggleQuizActive(quiz.id, true),
    );
  }

  function deactivateQuiz(quiz) {
    confirmModal(
      {
        title: "Hentikan ujian?",
        message: `"${quiz.name}" berhenti dipakai peserta. Peserta memakai soal bawaan sampai ada ujian yang diaktifkan.`,
        confirmLabel: "Hentikan",
        intent: "danger",
      },
      () => toggleQuizActive(quiz.id, false),
    );
  }

  async function toggleQuizActive(quizId, activate) {
    try {
      await call(`/api/admin/quizzes/${quizId}`, {
        method: "PUT",
        body: { is_active: activate },
      });
      await load();
      await loadQuizzes();
    } catch (e) {
      alertModal(`Gagal: ${e.message}`);
    }
  }

  async function deleteQuiz(quizId) {
    confirmModal({
      title: "Hapus ujian?",
      message: "Hapus ujian ini bersama semua soalnya. Tindakan ini permanen.",
      confirmLabel: "Hapus",
      intent: "danger",
    }, async () => {
      try {
        await call(`/api/admin/quizzes/${quizId}`, { method: "DELETE" });
        await load();
        await loadQuizzes();
      } catch (e) {
        alertModal(`Gagal: ${e.message}`);
      }
    });
  }

  function importQuizQuestions() {
    if (!quizChoices.length) {
      alertModal("Buat ujian dulu sebelum import soal.");
      return;
    }
    const preferred = quizChoices.find((q) => !q.is_active) || quizChoices[0];
    const target = el(
      "select",
      { id: "quiz-import-target" },
      ...quizChoices.map((q) =>
        el("option", { value: q.id, selected: q.id === preferred.id }, q.is_active ? `${q.name} (berjalan)` : q.name),
      ),
    );
    const fileInput = el("input", { id: "quiz-import-file", type: "file", accept: ".docx,.txt", required: true });
    const keyInput = el("input", { id: "quiz-import-key", type: "file", accept: ".docx,.txt" });
    const importError = el("p", { class: "err", role: "alert", hidden: true });
    const submit = el("button", { type: "submit" }, "Import");
    const dialog = el(
      "dialog",
      { class: "app-dialog quiz-import-dialog", "aria-labelledby": "quiz-import-title" },
      el("h1", { id: "quiz-import-title" }, "Import soal"),
      el(
        "form",
        {
          onsubmit: async (event) => {
            event.preventDefault();
            importError.hidden = true;
            const file = fileInput.files?.[0];
            if (!file) {
              importError.textContent = "Pilih file soal dulu.";
              importError.hidden = false;
              return;
            }
            const formData = new FormData();
            formData.append("file", file);
            const keyFile = keyInput.files?.[0];
            if (keyFile) formData.append("key", keyFile);
            submit.disabled = true;
            try {
              const result = await call(`/api/admin/quizzes/${target.value}/import`, {
                method: "POST",
                rawBody: formData,
              });
              dialog.close();
              await loadQuizzes();
              alertModal(`${result.imported} soal berhasil diimpor.`);
            } catch (e) {
              if (e.status === 401 || e.status === 403) return;
              importError.textContent = e.message;
              importError.hidden = false;
            } finally {
              submit.disabled = false;
            }
          },
        },
        el("label", { for: target.id }, "Ujian tujuan"),
        target,
        el("label", { for: fileInput.id }, "File soal (.docx atau .txt)"),
        fileInput,
        el("label", { for: keyInput.id }, "File kunci jawaban (opsional)"),
        keyInput,
        el(
          "p",
          { class: "small muted" },
          "Kosongkan file kunci bila kunci sudah ada di file soal. Nomor soal boleh ketikan atau penomoran otomatis Word. Tiap soal harus punya pilihan A sampai D dan kunci.",
        ),
        importError,
        el(
          "div",
          { class: "dialog-actions" },
          el("button", { class: "ghost", type: "button", onclick: () => dialog.close() }, "Batal"),
          submit,
        ),
      ),
    );
    document.body.append(dialog);
    dialog.addEventListener("close", () => dialog.remove());
    dialog.showModal();
  }

  async function viewQuizQuestions(quizId, quizName) {
    const count = el("p", { class: "muted" }, "Memuat soal...");
    const list = el("div", { class: "quiz-questions-list" });
    async function reload() {
      try {
        const { questions } = await call(`/api/admin/quizzes/${quizId}/questions`);
        count.textContent = `${questions.length} soal`;
        list.replaceChildren(
          ...(questions.length
            ? questions.map((q) => createQuestionCard(q, quizId, reload))
            : [el("p", { class: "quiz-empty" }, "Belum ada soal. Gunakan Import soal.")]),
        );
      } catch (e) {
        list.replaceChildren(el("p", { class: "err" }, e.message));
      }
    }
    const dialog = el(
      "dialog",
      { class: "app-dialog quiz-questions-dialog", "aria-labelledby": "quiz-questions-title" },
      el("h1", { id: "quiz-questions-title" }, `Soal: ${quizName}`),
      count,
      list,
      el(
        "div",
        { class: "dialog-actions" },
        el("button", { class: "ghost", type: "button", onclick: () => dialog.close() }, "Tutup"),
      ),
    );
    document.body.append(dialog);
    dialog.addEventListener("close", () => dialog.remove());
    dialog.showModal();
    await reload();
  }

  function createQuestionCard(q, quizId, reload) {
    return el(
      "article",
      { class: "question-card" },
      el(
        "div",
        { class: "question-header" },
        el("span", { class: "question-number" }, `${q.question_id}.`),
        el("span", { class: "question-text" }, q.text),
        el(
          "button",
          { class: "sm ghost edit-question-btn", type: "button", onclick: () => openEditQuestionModal(quizId, q, reload) },
          "Edit",
        ),
      ),
      el(
        "div",
        { class: "question-options" },
        ...["A", "B", "C", "D"].map((letter) =>
          el(
            "div",
            { class: `option-item${letter === q.answer ? " is-correct" : ""}` },
            el("span", { class: "option-letter" }, `${letter}.`),
            q.options?.[letter] || "",
          ),
        ),
      ),
      el("div", { class: "question-answer" }, `Kunci: ${q.answer}`),
    );
  }

  function openEditQuestionModal(quizId, q, reload) {
    const field = (id, label, input) => [el("label", { for: id }, label), input];
    const textInput = el("textarea", { id: "edit-q-text", rows: 4, required: true, minlength: 3, maxlength: 1000 });
    textInput.value = q.text;
    const optionInputs = {};
    for (const letter of ["A", "B", "C", "D"]) {
      optionInputs[letter] = el("input", {
        id: `edit-q-${letter}`,
        type: "text",
        value: q.options?.[letter] || "",
        required: true,
        maxlength: 500,
      });
    }
    const answerSelect = el(
      "select",
      { id: "edit-q-answer", required: true },
      ...["A", "B", "C", "D"].map((l) => el("option", { value: l, selected: q.answer === l }, l)),
    );
    const editError = el("p", { class: "err", role: "alert", hidden: true });
    const saveBtn = el("button", { type: "submit" }, "Simpan");
    const dialog = el(
      "dialog",
      { class: "app-dialog edit-question-dialog", "aria-labelledby": "edit-question-title" },
      el("h1", { id: "edit-question-title" }, `Edit soal ${q.question_id}`),
      el(
        "form",
        {
          class: "edit-question-form",
          onsubmit: async (ev) => {
            ev.preventDefault();
            editError.hidden = true;
            saveBtn.disabled = true;
            try {
              await call(`/api/admin/quizzes/${quizId}/questions/${q.question_id}`, {
                method: "PUT",
                body: {
                  text: textInput.value,
                  options: Object.fromEntries(Object.entries(optionInputs).map(([l, i]) => [l, i.value])),
                  answer: answerSelect.value,
                },
              });
              dialog.close();
              await reload();
            } catch (e) {
              if (e.status === 401 || e.status === 403) return;
              editError.textContent = e.message;
              editError.hidden = false;
            } finally {
              saveBtn.disabled = false;
            }
          },
        },
        ...field("edit-q-text", "Teks soal", textInput),
        ...["A", "B", "C", "D"].flatMap((l) => field(`edit-q-${l}`, `Pilihan ${l}`, optionInputs[l])),
        ...field("edit-q-answer", "Kunci jawaban", answerSelect),
        editError,
        el(
          "div",
          { class: "dialog-actions" },
          el("button", { class: "ghost", type: "button", onclick: () => dialog.close() }, "Batal"),
          saveBtn,
        ),
      ),
    );
    document.body.append(dialog);
    dialog.addEventListener("close", () => dialog.remove());
    dialog.showModal();
  }

  const openPasswordDialog = () => {
    const currentPassword = el("input", {
      id: "admin-current-password",
      name: "current_password",
      type: "password",
      autocomplete: "current-password",
      required: true,
      maxlength: 200,
      autofocus: true,
    });
    const newPassword = el("input", {
      id: "admin-new-password",
      name: "new_password",
      type: "password",
      autocomplete: "new-password",
      required: true,
      minlength: 10,
      maxlength: 200,
      "aria-describedby": "admin-new-password-hint",
    });
    const error = el("div", { class: "err", role: "alert", hidden: true });
    const currentToggle = el(
      "button",
      {
        class: "ghost password-toggle",
        type: "button",
        "aria-controls": currentPassword.id,
        "aria-pressed": "false",
        onclick: (event) => {
          const visible = currentPassword.type === "password";
          currentPassword.type = visible ? "text" : "password";
          event.currentTarget.textContent = visible ? "Sembunyikan" : "Tampilkan";
          event.currentTarget.setAttribute("aria-pressed", String(visible));
        },
      },
      "Tampilkan",
    );
    const newToggle = el(
      "button",
      {
        class: "ghost password-toggle",
        type: "button",
        "aria-controls": newPassword.id,
        "aria-pressed": "false",
        onclick: (event) => {
          const visible = newPassword.type === "password";
          newPassword.type = visible ? "text" : "password";
          event.currentTarget.textContent = visible
            ? "Sembunyikan"
            : "Tampilkan";
          event.currentTarget.setAttribute("aria-pressed", String(visible));
        },
      },
      "Tampilkan",
    );
    const submit = el("button", { type: "submit" }, "Simpan password baru");
    const dialog = el("dialog", {
      class: "app-dialog admin-password-dialog",
      "aria-labelledby": "admin-password-title",
    });
    const form = el(
      "form",
      {
        class: "admin-password-form",
        method: "post",
        action: "/api/admin/password",
        "aria-labelledby": "admin-password-title",
        onsubmit: async (event) => {
          event.preventDefault();
          error.hidden = true;
          submit.disabled = true;
          try {
            await call("/api/admin/password", {
              method: "POST",
              body: {
                current_password: currentPassword.value,
                new_password: newPassword.value,
              },
            });
            currentPassword.value = "";
            newPassword.value = "";
            currentPassword.type = "password";
            newPassword.type = "password";
            currentToggle.textContent = "Tampilkan";
            newToggle.textContent = "Tampilkan";
            currentToggle.setAttribute("aria-pressed", "false");
            newToggle.setAttribute("aria-pressed", "false");
            dialog.close();
            alertModal("Password admin berhasil diubah.");
          } catch (e) {
            if (e.status === 401 || e.status === 403) {
              dialog.close();
              return;
            }
            error.textContent = e.message;
            error.hidden = false;
            if (e.status === 400) currentPassword.focus();
          } finally {
            submit.disabled = false;
          }
        },
      },
      el("label", { for: currentPassword.id }, "Password saat ini"),
      el(
        "div",
        { class: "password-input-wrap" },
        currentPassword,
        currentToggle,
      ),
      el("label", { for: newPassword.id }, "Password baru"),
      el(
        "p",
        { class: "small muted", id: "admin-new-password-hint" },
        "Minimal 10 karakter.",
      ),
      el("div", { class: "password-input-wrap" }, newPassword, newToggle),
      error,
      el(
        "div",
        { class: "dialog-actions" },
        el(
          "button",
          { class: "ghost", type: "button", onclick: () => dialog.close() },
          "Batal",
        ),
        submit,
      ),
    );
    dialog.append(
      el("h1", { id: "admin-password-title" }, "Ubah password admin"),
      el(
        "p",
        { class: "muted" },
        "Masukkan password saat ini dan pilih password baru.",
      ),
      form,
    );
    dialog.addEventListener("close", () => dialog.remove());
    document.body.append(dialog);
    dialog.showModal();
  };
  const changePassword = el(
    "button",
    {
      class: "ghost admin-password-button",
      type: "button",
      onclick: openPasswordDialog,
    },
    "Ubah password",
  );

  async function loadSettings() {
    try {
      const s = await call("/api/admin/settings");
      const ms = Number(s.settings.time_limit_ms) || 300000;
      timerInput.value = Math.round(ms / 60000); // convert ms to minutes
      const paused = s.settings.quiz_paused === "true";
      pauseToggleCheckbox.checked = paused;
      pauseToggleLabel.textContent = paused ? "Pause aktif" : "Pause evaluasi";
    } catch (e) {
      settingsError.textContent = "Gagal memuat pengaturan.";
      settingsError.hidden = false;
    }
  }

  async function saveSettings() {
    try {
      const minutes = Number(timerInput.value) || 5;
      const ms = minutes * 60000; // convert minutes to ms
      await call("/api/admin/settings", {
        method: "PUT",
        body: { key: "time_limit_ms", value: String(ms) },
      });
      alertModal("Pengaturan disimpan.");
    } catch (e) {
      alertModal(`Gagal: ${e.message}`);
    }
  }
  const settingsHandler = el(
    "button",
    {
      type: "button",
      class: "ghost settings-save-btn",
      onclick: saveSettings,
    },
    "Simpan pengaturan",
  );

  loadSettings();
  await loadQuizzes();

  const logout = el(
    "button",
    {
      class: "ghost",
      type: "button",
      onclick: () => {
        sessionStorage.removeItem(KEY);
        login();
      },
    },
    "Keluar",
  );
  show(
    brand(
      "Portal administrator",
      el(
        "div",
        { class: "admin-header-actions" },
        changePassword,
        logout,
      ),
    ),
    el(
      "main",
      { class: "wrap wide admin-wrap" },
      el(
        "div",
        { class: "page-intro" },
        el("p", { class: "eyebrow" }, "ADMINISTRATOR"),
        el("h1", {}, "Ringkasan evaluasi"),
        el(
          "p",
          { class: "muted" },
          "Pantau hasil, peserta, dan tindak lanjut evaluasi SS-E.",
        ),
      ),
      kp,

      // Hasil Peserta - AT TOP
      el(
        "section",
        {
          class: "admin-panel attempts-panel",
          "aria-labelledby": "attempts-title",
        },
        el(
          "div",
          { class: "section-head" },
          el(
            "div",
            {},
            el("h2", { id: "attempts-title" }, "Hasil Peserta"),
            el(
              "p",
              { class: "muted" },
              "Cari, filter, tinjau jawaban, atau izinkan percobaan ulang.",
            ),
          ),
          dl,
        ),
        el(
          "div",
          { class: "tools admin-tools" },
          field("Cari peserta", search),
          field("Departemen", depSel),
          field(
            "Status",
            sel("Filter status", "status", [
              ["", "Semua status"],
              ["COMPLETED", "Selesai"],
              ["IN_PROGRESS", "Berjalan"],
              ["ABANDONED", "Dihentikan"],
            ]),
          ),
          field(
            "Urutkan",
            sel("Urutkan", "sort", [
              ["date_desc", "Terbaru"],
              ["date_asc", "Terlama"],
              ["score_desc", "Nilai tertinggi"],
              ["score_asc", "Nilai terendah"],
            ]),
          ),
        ),
        error,
        body,
      ),

      // Settings & Quiz Management - SIDE BY SIDE
      el(
        "div",
        { class: "admin-grid-two" },
        // Kolom kiri: Pengaturan + Tambah Peserta Manual
        el(
          "div",
          { class: "admin-stack" },
          el(
            "section",
            { class: "admin-panel settings-panel", "aria-labelledby": "settings-title" },
            el("h2", { id: "settings-title" }, "Pengaturan"),
            el("div", { class: "settings-row" }, timerLabel, timerInput, settingsHandler),
            timerHelp,
            el("div", { class: "settings-row" }, pauseToggle),
            settingsError,
          ),
          el(
            "section",
            { class: "admin-panel manual-participant-panel", "aria-labelledby": "manual-participant-title" },
            el("h2", { id: "manual-participant-title" }, "Tambah Peserta Manual"),
            el("p", { class: "muted" }, "Daftarkan satu peserta tanpa file Excel. ID peserta dibuat otomatis."),
            el("div", { class: "quiz-header-actions" }, addParticipantBtn),
          ),
        ),
        // Kolom kanan: Manajemen Ujian
        el(
          "section",
          { class: "admin-panel quiz-panel", "aria-labelledby": "quiz-title" },
          el("h2", { id: "quiz-title" }, "Manajemen Ujian"),
          el("p", { class: "muted" }, "Peserta memakai satu ujian yang sedang berjalan. Hentikan dulu bila ingin mengganti."),
          el("div", { class: "quiz-header-actions" }, quizCreateBtn),
          quizList,
        ),
      ),

      // Daftar Peserta - BELOW
      el(
        "section",
        {
          class: "admin-panel participant-roster-panel",
          "aria-labelledby": "participant-import-title",
        },
        el(
          "div",
          { class: "section-head" },
          el(
            "div",
            {},
            el("h2", { id: "participant-import-title" }, "Daftar Peserta"),
            el(
              "p",
              { class: "muted" },
              "Hanya peserta di daftar ini yang dapat memulai evaluasi.",
            ),
          ),
        ),
        importForm,
        el("h3", { class: "roster-list-title" }, "Peserta terdaftar"),
        el(
          "div",
          { class: "tools admin-tools roster-tools" },
          el(
            "search",
            { class: "roster-search" },
            field("Cari peserta", rosterSearch),
          ),
          el(
            "label",
            { class: "filter-field toggle-field" },
            el("span", { class: "toggle-label" }, "Tampilkan tersembunyi"),
            el("label", { class: "toggle-switch" },
              el("input", {
                type: "checkbox",
                checked: st.showHidden,
                onchange: (e) => {
                  st.showHidden = e.target.checked;
                  loadRoster();
                },
                "aria-label": "Tampilkan peserta tersembunyi",
              }),
              el("span", { class: "toggle-slider" })
            ),
          ),
        ),
        rosterCount,
        el(
          "div",
          {
            class: "tbl admin-table-region",
            role: "region",
            "aria-label": "Daftar peserta terdaftar",
            tabindex: 0,
          },
          el(
            "table",
            { class: "admin-table roster-table" },
            el(
              "caption",
              { class: "visually-hidden" },
              "Peserta terdaftar beserta ID, nama, departemen, status tersembunyi, dan aksi.",
            ),
            el(
              "thead",
              {},
              el(
                "tr",
                {},
                ["ID", "Nama", "Departemen", "Tersembunyi", "Aksi"].map((heading) =>
                  el("th", { scope: "col" }, heading),
                ),
              ),
            ),
            rosterBody,
          ),
        ),
        el(
          "div",
          { class: "pager" },
          el(
            "span",
            { class: "small muted", id: "roster-pager-info" },
            "Memuat...",
          ),
          el(
            "button",
            {
              class: "sm ghost",
              type: "button",
              id: "roster-prev",
              disabled: true,
              onclick: () => {
                if (st.rosterPage > 1) {
                  st.rosterPage--;
                  loadRoster();
                }
              },
            },
            "Sebelumnya",
          ),
          el(
            "button",
            {
              class: "sm ghost",
              type: "button",
              id: "roster-next",
              disabled: true,
              onclick: () => {
                st.rosterPage++;
                loadRoster();
              },
            },
            "Berikutnya",
          ),
        ),
      ),
    ),
  );

  async function load() {
    error.hidden = true;
    try {
      const s = await call("/api/admin/summary");
      kp.replaceChildren(
        ...[
          ["Sudah memulai", s.started],
          ["Selesai", s.completed],
          ["Belum selesai", s.not_completed],
          ["Rata-rata nilai", s.avg ?? "-"],
          ["Nilai tertinggi", s.max ?? "-"],
          ["Nilai terendah", s.min ?? "-"],
        ].map(([label, value]) =>
          el(
            "article",
            { class: "stat admin-stat" },
            el("span", { class: "metric-label" }, label),
            el("strong", { class: "metric-value" }, String(value)),
          ),
        ),
      );
      if (depSel.options.length === 1)
        s.departments.forEach((d) =>
          depSel.append(el("option", { value: d }, d)),
        );
      await loadRoster();
      const qs = new URLSearchParams({
        q: st.q,
        department: st.department,
        status: st.status,
        sort: st.sort,
        page: st.page,
        size: 20,
      });
      const r = await call("/api/admin/attempts?" + qs),
        pages = Math.max(1, Math.ceil(r.total / r.size));
      const tr = (x, n) =>
        el(
          "tr",
          {},
          el("td", {}, n),
          el(
            "td",
            {},
            x.name_original + (x.attempt_no > 1 ? ` (ke-${x.attempt_no})` : ""),
          ),
          el("td", {}, x.department),
          el(
            "td",
            {},
            el(
              "span",
              { class: "pill " + x.status },
              {
                COMPLETED: "Selesai",
                IN_PROGRESS: "Berjalan",
                ABANDONED: "Dihentikan",
              }[x.status],
            ),
          ),
          el("td", {}, x.score ?? "-"),
          el("td", {}, x.correct_count ?? "-"),
          el("td", {}, x.wrong_count ?? "-"),
          el("td", {}, fmtDate(x.started_at)),
          el(
            "td",
            {},
            el(
              "div",
              { class: "row-actions" },
              el(
                "button",
                { class: "sm ghost", onclick: () => detail(x.id) },
                "Detail",
              ),
              x.retry_allowed
                ? el("span", { class: "small muted" }, "Izin mengulang aktif")
                : el(
                    "button",
                    { class: "sm danger", onclick: () => allow(x) },
                    "Izinkan mengulang",
                  ),
              el(
                "button",
                    { class: "sm ghost", onclick: () => deleteAttempt(x) },
                    "Hapus hasil",
                  ),
                  el(
                    "button",
                    { class: "sm danger", onclick: () => deleteParticipant(x) },
                    "Hapus peserta",
              ),
            ),
          ),
        );
      body.replaceChildren(
        el(
          "div",
          {
            class: "tbl admin-table-region",
            role: "region",
            "aria-labelledby": "attempts-title",
            tabindex: 0,
          },
          el(
            "table",
            { class: "admin-table" },
            el(
              "caption",
              { class: "visually-hidden" },
              "Daftar hasil evaluasi peserta",
            ),
            el(
              "thead",
              {},
              el(
                "tr",
                {},
                [
                  "No",
                  "Nama",
                  "Departemen",
                  "Status",
                  "Nilai",
                  "Benar",
                  "Salah",
                  "Tanggal",
                  "Aksi",
                ].map((h) => el("th", {}, h)),
              ),
            ),
            el(
              "tbody",
              {},
              r.rows.length
                ? r.rows.map((x, k) => tr(x, (r.page - 1) * r.size + k + 1))
                : el("tr", {}, el("td", { colspan: 9 }, "Belum ada data.")),
            ),
          ),
        ),
        el(
          "div",
          { class: "pager" },
          el(
            "span",
            { class: "small muted" },
            `${r.total} data · halaman ${r.page}/${pages}`,
          ),
          el(
            "button",
            {
              class: "sm ghost",
              type: "button",
              disabled: st.page <= 1,
              onclick: () => {
                st.page--;
                load();
              },
            },
            "Sebelumnya",
          ),
          el(
            "button",
            {
              class: "sm ghost",
              type: "button",
              disabled: st.page >= pages,
              onclick: () => {
                st.page++;
                load();
              },
            },
            "Berikutnya",
          ),
        ),
      );
    } catch (e) {
      if (e.status === 401) return;
      error.textContent = e.message;
      error.hidden = false;
    }
  }
  async function loadRoster() {
    rosterError.hidden = true;
    try {
      const params = new URLSearchParams({ 
        q: rosterQuery, 
        page: st.rosterPage, 
        size: 50,
        show_hidden: st.showHidden ? "true" : "false"
      });
      const roster = await call("/api/admin/participants?" + params);
      const totalPages = Math.max(1, Math.ceil(roster.total / 50));
      rosterCount.textContent = roster.total > roster.rows.length
        ? `Menampilkan ${roster.rows.length} dari ${roster.total} peserta.`
        : `${roster.total} peserta terdaftar.`;
      document.getElementById("roster-pager-info").textContent = 
        `Halaman ${st.rosterPage} dari ${totalPages} · ${roster.total} data`;
      document.getElementById("roster-prev").disabled = st.rosterPage <= 1;
      document.getElementById("roster-next").disabled = st.rosterPage >= totalPages;
      rosterBody.replaceChildren(
        ...(
          roster.rows.length
            ? roster.rows.map((participant) =>
                el(
                  "tr",
                  {},
                    el("td", {}, participant.participant_code),
                    el("td", {}, participant.name_original),
                    el("td", {}, participant.department),
                    el("td", {}, participant.is_hidden ? "Ya" : "Tidak"),
                    el(
                      "td",
                      {},
                      el(
                        "div",
                        { class: "row-actions" },
                        el(
                          "button",
                          {
                            class: "sm ghost",
                            type: "button",
                            onclick: () => editParticipant(participant),
                          },
                          "Edit",
                        ),
                        el(
                          "button",
                          {
                            class: "sm danger",
                            type: "button",
                            onclick: () => deleteParticipant(participant),
                          },
                          "Hapus",
                        ),
                      ),
                    ),
                ),
              )
            : [el("tr", {}, el("td", { colspan: 5 }, "Belum ada peserta terdaftar."))]
        ),
      );
    } catch (e) {
      if (e.status === 401 || e.status === 403) return;
      rosterError.textContent = e.message;
      rosterError.hidden = false;
    }
  }
  function editParticipant(participant) {
    const nameInput = el("input", {
      id: "participant-edit-name",
      name: "name",
      type: "text",
      minlength: 3,
      maxlength: 100,
      required: true,
      autocomplete: "name",
      value: participant.name_original,
    });
    const departmentInput = el("input", {
      id: "participant-edit-department",
      name: "department",
      type: "text",
      minlength: 2,
      maxlength: 100,
      required: true,
      value: participant.department,
    });
    const hiddenCheckbox = el("input", {
      id: "participant-edit-hidden",
      name: "is_hidden",
      type: "checkbox",
      checked: participant.is_hidden,
    });
    const editError = el("p", { class: "err", role: "alert", hidden: true });
    const save = el("button", { type: "submit" }, "Simpan perubahan");
    const dialog = el(
      "dialog",
      {
        class: "app-dialog participant-edit-dialog",
        "aria-labelledby": "participant-edit-title",
      },
      el("h1", { id: "participant-edit-title" }, "Edit peserta"),
      el(
        "p",
        { class: "muted participant-edit-code" },
        "ID peserta ",
        el("code", {}, participant.participant_code),
        " tidak dapat diubah.",
      ),
      el(
        "form",
        {
          class: "participant-edit-form",
          "aria-labelledby": "participant-edit-title",
          onsubmit: async (event) => {
            event.preventDefault();
            editError.hidden = true;
            save.disabled = true;
            try {
              await call(`/api/admin/participants/${participant.participant_id}`, {
                method: "PUT",
                body: {
                  name: nameInput.value,
                  department: departmentInput.value,
                  is_hidden: hiddenCheckbox.checked,
                },
              });
              dialog.close();
              await load();
              alertModal("Data peserta berhasil diperbarui.");
            } catch (e) {
              if (e.status === 401 || e.status === 403) return;
              editError.textContent = e.message;
              editError.hidden = false;
              if (e.status === 409) nameInput.focus();
            } finally {
              save.disabled = false;
            }
          },
        },
        el("label", { for: nameInput.id }, "Nama lengkap"),
        nameInput,
        el("label", { for: departmentInput.id }, "Departemen"),
        departmentInput,
        el(
          "label",
          { class: "filter-field" },
          el("span", {}, "Sembunyikan dari daftar"),
          hiddenCheckbox,
        ),
        editError,
        el(
          "div",
          { class: "dialog-actions" },
          el(
            "button",
            { class: "ghost", type: "button", onclick: () => dialog.close() },
            "Batal",
          ),
          save,
        ),
      ),
    );
    dialog.addEventListener("close", () => dialog.remove());
    document.body.append(dialog);
    dialog.showModal();
  }
  async function allow(x) {
    const warn =
      x.status === "IN_PROGRESS"
        ? " Sesi yang sedang berjalan akan dihentikan (riwayat tetap tersimpan)."
        : "";
    confirmModal(
      {
        title: "Izinkan mengulang evaluasi?",
        message: `Izinkan "${x.name_original}" mengulang evaluasi?${warn} Hasil lama tidak dihapus.`,
        confirmLabel: "Izinkan mengulang",
      },
      async () => {
        try {
          await call(`/api/admin/participants/${x.participant_id}/allow-retry`, {
            method: "POST",
          });
          await load();
        } catch (e) {
          if (e.status === 401) return;
          error.textContent = e.message;
          error.hidden = false;
        }
      },
    );
  }
  async function deleteAttempt(x) {
    confirmModal(
      {
        title: "Hapus hasil evaluasi?",
        message: `Hapus hasil evaluasi "${x.name_original}" ini saja? Data peserta dan percobaan lainnya tidak akan dihapus.`,
        confirmLabel: "Hapus hasil",
        intent: "danger",
      },
      async () => {
        try {
          await call(`/api/admin/attempts/${x.id}`, {
            method: "DELETE",
          });
          await load();
        } catch (e) {
          if (e.status === 401) return;
          error.textContent = e.message;
          error.hidden = false;
        }
      },
    );
  }
  async function deleteParticipant(x) {
    confirmModal(
      {
        title: "Hapus seluruh data peserta?",
        message: `Hapus "${x.name_original}" beserta semua percobaan dan jawaban? Penghapusan ini permanen.`,
        confirmLabel: "Hapus peserta",
        intent: "danger",
      },
      async () => {
        try {
          await call(`/api/admin/participants/${x.participant_id}`, {
            method: "DELETE",
          });
          await load();
          alertModal("Peserta berhasil dihapus.");
        } catch (e) {
          if (e.status === 401) return;
          error.textContent = e.message;
          error.hidden = false;
        }
      },
    );
  }
  async function detail(id) {
    let d;
    try {
      d = await call("/api/admin/attempts/" + id);
    } catch (e) {
      if (e.status === 401) return;
      error.textContent = e.message;
      error.hidden = false;
      return;
    }
    const dlg = el("dialog", { class: "detail-dialog" });
    dlg.append(
      el("h2", {}, `${d.name} · ${d.department}`),
      el(
        "p",
        { class: "muted" },
        `Percobaan ke-${d.attempt_no} · ${d.status} · Nilai ${d.score ?? "-"} (${d.correct ?? "-"} benar, ${d.wrong ?? "-"} salah) · Mulai ${fmtDate(d.started_at)} · Durasi ${fmtDur(d.duration_seconds)}`,
      ),
      ...d.review.map((q) =>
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
              q.answer
                ? q.is_correct
                  ? "✓ Benar"
                  : "✗ Salah"
                : "Belum dijawab",
            ),
            ` Jawaban: ${q.answer || "-"} · Kunci: ${q.correct}`,
          ),
        ),
      ),
      el(
        "div",
        { class: "row" },
        el(
          "button",
          {
            onclick: () => {
              dlg.close();
              dlg.remove();
            },
          },
          "Tutup",
        ),
      ),
    );
    document.body.append(dlg);
    dlg.showModal();
  }
  load();
}
tok() ? dash() : login();
