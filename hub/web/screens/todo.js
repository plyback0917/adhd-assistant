import { esc } from "../util.js";
import * as feedback from "../feedback.js";

// The to-do list, ranked: the one thing first, then today, then what's coming up. Everything
// else is folded away so the list stays short. Each row says why it's there, in a few words.
// No counts of what's left, no red, no filled buttons: one tap and Undo instead.

const TIERS = [
  { id: "now", label: "Now" },
  { id: "today", label: "Today" },
  { id: "week", label: "Coming up" },
];

const CHECK_SVG = `<svg viewBox="0 0 14 14" aria-hidden="true"><path d="M2.5 7.5l3 3 6-7" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>`;

/** The why line without its time part (the time goes in the amber chip). */
function reason(r) {
  const parts = r.why.split(" · ");
  return (r.time ? parts.slice(1) : parts).join(" · ");
}

export function row(r, { top = false, quiet = false } = {}) {
  const why = reason(r);
  const label = r.title_short || r.title;
  const actions = quiet
    ? `<button class="btn plain small" type="button" data-action="todo-keep" data-id="${r.id}" data-key="keep-${r.id}">Still relevant</button>
       <button class="btn plain small" type="button" data-action="todo-drop" data-id="${r.id}" data-key="drop-${r.id}">Let it go</button>`
    : `<button class="btn plain small" type="button" data-action="todo-drop" data-id="${r.id}" data-key="drop-${r.id}" aria-label="Not important: ${esc(label)}"><span class="hide-phone">Not important</span><svg class="show-phone" viewBox="0 0 14 14" aria-hidden="true"><path d="M3.5 3.5l7 7M10.5 3.5l-7 7" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg></button>`;
  return `<li class="todo-row${top ? " top" : ""}" data-id="${r.id}">
    <button class="check" type="button" data-action="todo-done" data-id="${r.id}" data-key="done-${r.id}" aria-label="Mark ${esc(label)} done">${CHECK_SVG}</button>
    <div class="todo-main">
      <div class="todo-title">${r.url ? `<a href="${esc(r.url)}" target="_blank" rel="noopener">${esc(label)}</a>` : esc(label)}</div>
      <div class="todo-meta">${r.time ? `<span class="chip time">${esc(r.time.text)}</span>` : ""}${why ? `<span class="todo-why">${esc(why)}</span>` : ""}</div>
    </div>
    <div class="todo-actions">${actions}</div>
  </li>`;
}

export function renderList(p, hidden = new Set()) {
  if (!p) return `<p class="empty">Loading…</p>`;
  const vis = (list) => (list ?? []).filter((r) => !hidden.has(r.id));
  const sections = TIERS.map((t) => {
    const items = vis(p[t.id]);
    if (!items.length) return "";
    return `<section class="tier" aria-labelledby="tier-${t.id}">
      <h2 class="tier-h" id="tier-${t.id}">${t.label}</h2>
      <ul class="todo">${items.map((r, i) => row(r, { top: t.id === "now" && i === 0 })).join("")}</ul>
    </section>`;
  }).join("");
  const later = vis(p.later);
  const quiet = vis(p.quiet);
  const tidied = (p.tidied ?? []).filter((x) => !hidden.has(x.id));
  const empty = !sections
    ? `<section class="card" aria-label="All clear"><h2 style="margin:0">Nothing needs you right now</h2>
       <p class="muted" style="margin:0">New things show up here by themselves from your mail, QMplus and messages.</p></section>`
    : "";
  return `<div class="narrow todo-screen">
    ${empty}${sections}
    ${later.length ? `<details class="tier fold"><summary class="tier-h">Later</summary><ul class="todo">${later.map((r) => row(r)).join("")}</ul></details>` : ""}
    ${quiet.length ? `<details class="tier fold"><summary class="tier-h">Probably over</summary>
      <p class="muted small fold-note">Their date has passed. Keep the ones that still matter; the rest go by themselves.</p>
      <ul class="todo">${quiet.map((r) => row(r, { quiet: true })).join("")}</ul></details>` : ""}
    ${tidied.length ? `<details class="tier fold"><summary class="tier-h">Tidied away</summary>
      <p class="muted small fold-note">Old messages, receipts, codes and things that closed. Bring one back if I got it wrong.</p>
      <ul class="todo tidied">${tidied
        .map(
          (x) => `<li class="todo-row"><div class="todo-main"><div class="todo-title">${esc(x.title)}</div><div class="todo-meta"><span class="todo-why">${esc(cap1(x.why))}</span></div></div>
          <div class="todo-actions"><button class="btn plain small" type="button" data-action="todo-keep" data-id="${x.id}" data-key="back-${x.id}">Bring back</button></div></li>`,
        )
        .join("")}</ul></details>` : ""}
  </div>`;
}

const cap1 = (s) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : "");

export function render(store) {
  return renderList(store.priorities, store.hidden.tasks);
}

function find(p, id) {
  for (const k of ["now", "today", "week", "later", "quiet"]) {
    const r = (p?.[k] ?? []).find((x) => x.id === id);
    if (r) return r;
  }
  return (p?.tidied ?? []).find((x) => x.id === id) ?? null;
}

export function onAction(action, el, ctx) {
  if (!action.startsWith("todo-")) return false;
  const { store, api } = ctx;
  const id = Number(el.dataset.id);
  const r = find(store.priorities, id);
  const title = r?.title_short ?? r?.title ?? "task";
  const hide = () => store.hidden.tasks.add(id);
  const unhide = () => store.hidden.tasks.delete(id);
  if (action === "todo-done") {
    ctx.act({
      label: feedback.taskDone(title),
      apply: hide,
      send: () => ctx.queue("POST", `/tasks/${id}/done`),
      revert: { local: unhide, send: () => api(`/tasks/${id}/reopen`, { method: "POST" }) },
    });
  } else if (action === "todo-drop") {
    ctx.act({
      label: "Off the list",
      apply: hide,
      send: () => api(`/tasks/${id}/drop`, { method: "POST" }),
      revert: { local: unhide, send: () => api(`/tasks/${id}/reopen`, { method: "POST" }) },
    });
  } else if (action === "todo-keep") {
    ctx.act({
      label: "Kept. I won't tidy it away again",
      apply: () => {},
      send: () => api(`/tasks/${id}/keep`, { method: "POST" }),
      revert: { send: () => api(`/tasks/${id}/drop`, { method: "POST" }) },
    });
  }
  return true;
}
