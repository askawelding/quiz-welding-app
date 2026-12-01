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
  show(
    el(
      "main",
      { class: "admin-login-layout" },
      el(
        "section",
        { class: "login-story", "aria-labelledby": "login-story-title" },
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
    error = el("p", { class: "err", role: "alert", hidden: true });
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
