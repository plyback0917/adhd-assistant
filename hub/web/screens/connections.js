import { esc } from "../util.js";
import { cancel, chip, inMacApp, loadStatus, pendingBlock, setup, start } from "../setup.js";

// Connections: every account, the iPhone and this Mac's permissions, each with one button.
// Only the most useful next step gets the filled button. Services the assistant found you using
// are listed below, with a Connect button where one exists.

const GROUPS = [
  { id: "account", title: "Accounts" },
  { id: "phone", title: "iPhone" },
  { id: "permission", title: "This Mac" },
];

let services = null;

function render() {
  const s = setup.status;
  if (!s) return `<p class="empty">Loading…</p>`;
  const primaryId = s.next?.id ?? null;
  const groups = GROUPS.map((g) => {
    const items = s.items.filter((i) => i.group === g.id);
    if (!items.length) return "";
    return `<section class="card" aria-label="${esc(g.title)}">
      <h2>${esc(g.title)}</h2>
      <ul class="list setup-list">${items.map((i) => row(i, i.id === primaryId)).join("")}</ul>
      ${g.id === "permission" && !inMacApp() ? `<p class="muted small" style="margin:0">Change these from the assistant's window on your Mac.</p>` : ""}
    </section>`;
  }).join("");
  return `<div class="setup-page">
    <div>
      <h1 class="focus-title" style="margin:0">Connections</h1>
      <p class="muted" style="margin:6px 0 0">Everything the assistant reads, and one button for each. It only ever reads; nothing is sent from your accounts.</p>
    </div>
    ${groups}
    ${servicesCard()}
  </div>`;
}

function row(i, primary) {
  const a = i.action;
  const btn = a
    ? `<button class="btn ${primary ? "primary" : "outline"} ${primary ? "" : "small"}" type="button" data-action="setup-start" data-id="${esc(i.id)}" data-key="setup-${esc(i.id)}"
         ${setup.pending?.id === i.id && setup.pending.kind === "busy" ? "disabled" : ""}>${esc(a.label)}</button>`
    : "";
  const extra = [i.account ? esc(i.account) : "", i.expires_at && i.state === "connected" ? `signs out ${new Date(i.expires_at).toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short" })}` : ""]
    .filter(Boolean)
    .join(" · ");
  const showCancel = setup.pending?.id === i.id && ["waiting", "qr", "native", "mac", "error", "done"].includes(setup.pending.kind);
  return `<li class="setup-row">
    <div class="setup-row-main">
      <div class="row" style="gap:8px"><b>${esc(i.label)}</b>${chip(i.state)}${i.optional && i.state !== "connected" ? `<span class="muted small">optional</span>` : ""}</div>
      <div class="muted">${esc(i.detail)}${extra ? ` <span class="small">(${extra})</span>` : ""}</div>
      ${pendingBlock(i.id)}
    </div>
    <div class="setup-row-btns">${btn}${showCancel ? `<button class="btn plain small" type="button" data-action="setup-cancel">Close</button>` : ""}</div>
  </li>`;
}

function servicesCard() {
  if (!services?.length) return "";
  const shown = services.filter((x) => x.state !== "noted").slice(0, 12);
  if (!shown.length) return "";
  const line = (x) => {
    const right =
      x.state === "connected"
        ? chip("connected")
        : x.action?.setup_id
          ? `<button class="btn outline small" type="button" data-action="setup-start" data-id="${esc(x.action.setup_id)}">${esc(x.action.label)}</button>`
          : `<span class="muted small">Coming later</span>`;
    return `<li class="setup-row"><div class="setup-row-main"><b>${esc(x.name)}</b><div class="muted">${esc(x.gives || x.detail || "")}</div></div><div class="setup-row-btns">${right}</div></li>`;
  };
  return `<section class="card" aria-label="Found on your devices">
    <h2>Found in your mail and on this Mac</h2>
    <p class="muted" style="margin:0">Services you seem to use. Connecting one is a single sign-in.</p>
    <ul class="list setup-list">${shown.map(line).join("")}</ul>
  </section>`;
}

export function mount(el, ctx) {
  const draw = () => {
    const key = document.activeElement?.dataset?.key;
    el.innerHTML = render();
    if (key) el.querySelector(`[data-key="${CSS.escape(key)}"]`)?.focus();
  };
  const off = setup.subscribe(draw);
  draw();
  loadStatus(true);
  ctx
    .api("/bootstrap/services")
    .then((s) => {
      services = s;
      draw();
    })
    .catch(() => {});
  const onClick = (e) => {
    const b = e.target.closest("[data-action]");
    if (!b) return;
    if (b.dataset.action === "setup-start") {
      e.stopPropagation();
      start(b.dataset.id).catch(ctx.reportError);
    } else if (b.dataset.action === "setup-cancel") {
      e.stopPropagation();
      cancel();
    }
  };
  el.addEventListener("click", onClick);
  // Keep the list fresh while open (permissions change in System Settings).
  const t = setInterval(() => document.visibilityState === "visible" && loadStatus(), 15_000);
  return () => {
    off();
    clearInterval(t);
    el.removeEventListener("click", onClick);
  };
}
