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

const st = { q: "", department: "", status: "", sort: "date_desc", page: 1 };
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
            el("h2", { id: "participant-import-title" }, "Daftar peserta"),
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
              "Peserta terdaftar beserta ID, nama, departemen, dan aksi.",
            ),
            el(
              "thead",
              {},
              el(
                "tr",
                {},
                ["ID", "Nama", "Departemen", "Aksi"].map((heading) =>
                  el("th", { scope: "col" }, heading),
                ),
              ),
            ),
            rosterBody,
          ),
        ),
      ),
      el(
        "section",
        {
          class: "admin-panel",
          id: "attempts",
          "aria-labelledby": "attempts-title",
        },
        el(
          "div",
          { class: "section-head" },
          el(
            "div",
            {},
            el("h2", { id: "attempts-title" }, "Hasil peserta"),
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
      const params = new URLSearchParams({ q: rosterQuery });
      const roster = await call("/api/admin/participants?" + params);
      rosterCount.textContent = roster.total > roster.rows.length
        ? `Menampilkan ${roster.rows.length} dari ${roster.total} peserta.`
        : `${roster.total} peserta terdaftar.`;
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
            : [el("tr", {}, el("td", { colspan: 4 }, "Belum ada peserta terdaftar."))]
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
      d.review.map((q) =>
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
