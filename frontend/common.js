// el('div',{class:'x',onclick:fn},'teks',child) — teks selalu lewat textContent (anti-XSS).
export function el(tag, attrs = {}, ...kids) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k.startsWith("on")) n.addEventListener(k.slice(2), v);
    else if (k === "class") n.className = v;
    else n.setAttribute(k, v === true ? "" : v);
  }
  for (const c of kids.flat())
    if (c != null && c !== false)
      n.append(c.nodeType ? c : document.createTextNode(c));
  return n;
}
export class ApiError extends Error {
  constructor(status, detail) {
    super(
      typeof detail === "string"
        ? detail
        : (detail && detail.message) || "Terjadi kesalahan",
    );
    this.status = status;
    this.detail = detail;
  }
}
function getCsrfToken() {
  const m = document.cookie.match(/(?:^|; )csrf_token=([^;]*)/);
  return m ? decodeURIComponent(m[1]) : null;
}
export async function api(
  path,
  { method = "GET", body, rawBody, contentType, token, raw, admin = false } = {},
) {
  let res;
  const hasBody = body !== undefined || rawBody !== undefined;
  const headers = {
    ...(hasBody && contentType
      ? { "Content-Type": contentType }
      : hasBody && rawBody === undefined
        ? { "Content-Type": "application/json" }
        : {}),
    ...(token ? { Authorization: "Bearer " + token } : {}),
  };
  if (admin && (method === "POST" || method === "PUT" || method === "DELETE")) {
    const csrf = getCsrfToken();
    if (csrf) headers["X-CSRF-Token"] = csrf;
  }
  try {
    res = await fetch(path, {
      method,
      headers,
      body: rawBody !== undefined
        ? rawBody
        : body !== undefined
          ? JSON.stringify(body)
          : undefined,
    });
  } catch {
    throw new ApiError(0, "Tidak ada koneksi ke server.");
  }
  if (!res.ok) {
    let d = null;
    try {
      d = (await res.json()).detail;
    } catch {}
    throw new ApiError(
      res.status,
      Array.isArray(d) ? "Data tidak valid." : d || "Terjadi kesalahan",
    );
  }
  return raw ? res : res.json();
}
export const fmtDate = (s) =>
  s
    ? new Date(s).toLocaleString("id-ID", {
        dateStyle: "medium",
        timeStyle: "short",
      })
    : "-";
export const fmtDur = (s) =>
  s == null ? "-" : `${Math.floor(s / 60)} mnt ${s % 60} dtk`;
export const brand = (sub, action = null) =>
  el(
    "header",
    { class: "top" },
    el(
      "div",
      { class: "brand-identity" },
      el("img", { src: "/icon.svg", alt: "" }),
      el(
        "div",
        {},
        el("b", {}, "Welding Department"),
        el(
          "span",
          {},
          `PT. Auto Aska Indonesia${sub ? ` · ${sub}` : ""}`,
        ),
      ),
    ),
    action ? el("div", { class: "top-actions" }, action) : null,
  );

let dialogSequence = 0;

function modalDialog(title, message, actions, onClose) {
  const id = `app-dialog-${++dialogSequence}`;
  const dialog = el(
    "dialog",
    {
      class: "app-dialog",
      "aria-labelledby": `${id}-title`,
      "aria-describedby": `${id}-message`,
    },
    el("h1", { id: `${id}-title` }, title),
    el("p", { id: `${id}-message` }, message),
  );
  dialog.append(el("div", { class: "dialog-actions" }, actions(dialog)));
  dialog.addEventListener("close", () => {
    const result = dialog.returnValue;
    dialog.returnValue = "";
    dialog.remove();
    onClose?.(result);
  });
  document.body.append(dialog);
  dialog.showModal();
  return dialog;
}

export function confirmModal(
  {
    title = "Konfirmasi",
    message,
    confirmLabel = "Ya, lanjutkan",
    cancelLabel = "Batal",
    intent = "primary",
  },
  onConfirm,
  onCancel,
) {
  modalDialog(
    title,
    message,
    (dialog) => [
      el(
        "button",
        {
          class: "ghost",
          type: "button",
          autofocus: true,
          onclick: () => dialog.close("cancel"),
        },
        cancelLabel,
      ),
      el(
        "button",
        {
          class: intent === "danger" ? "danger" : "",
          type: "button",
          onclick: () => dialog.close("confirm"),
        },
        confirmLabel,
      ),
    ],
    (result) => {
      if (result === "confirm") onConfirm?.();
      else onCancel?.();
    },
  );
}

export function alertModal(message, onConfirm) {
  modalDialog(
    "Informasi",
    message,
    (dialog) =>
      el(
        "button",
        {
          type: "button",
          autofocus: true,
          onclick: () => dialog.close("confirm"),
        },
        "Tutup",
      ),
    (result) => {
      if (result === "confirm") onConfirm?.();
    },
  );
}
