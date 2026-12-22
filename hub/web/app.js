import { esc, hm, setTimeZone } from "./util.js";
import * as prefs from "./prefs.js";
import * as work from "./screens/work.js";
import * as settings from "./screens/settings.js";
import * as now from "./screens/now.js";
import * as day from "./screens/day.js";
import * as todo from "./screens/todo.js";
import * as privacy from "./screens/privacy.js";
import * as memory from "./screens/memory.js";
import * as done from "./screens/done.js";
import * as connections from "./screens/connections.js";
import { mountOnboarding } from "./screens/onboarding.js";
import { loadStatus as loadSetup, setup, useApi as setupUseApi } from "./setup.js";

// ---------- talking to the hub ----------

// A token in the link (#token=…) is saved once and removed from the address bar.
const hash = new URLSearchParams(location.hash.slice(1));
if (hash.get("token")) {
  localStorage.setItem("hub.token", hash.get("token"));
  history.replaceState(null, "", location.pathname + location.search);
}

export class HubError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/** Calls the hub with the saved token. `body` is sent as JSON. */
export async function api(path, { method = "GET", body } = {}) {
  const headers = {};
  const token = localStorage.getItem("hub.token");
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  if (!res.ok) throw new HubError(res.status, (await res.text().catch(() => "")) || res.statusText);
  const type = res.headers.get("content-type") || "";
  return type.includes("json") ? res.json() : res.text();
}

// ---------- "Not now": tasks set aside for an hour, kept on this device ----------

export const notNow = {
  read() {
    try {
      return JSON.parse(localStorage.getItem("app.notNow") || "{}");
    } catch {
      return {};
    }
  },
  ids() {
    const all = this.read();
    const t = Date.now();
    return Object.keys(all).filter((id) => all[id] > t).map(Number);
  },
  set(id, minutes = 60) {
    const all = this.read();
    const t = Date.now();
    for (const k of Object.keys(all)) if (all[k] <= t) delete all[k];
    all[id] = t + minutes * 60000;
    localStorage.setItem("app.notNow", JSON.stringify(all));
  },
  clear(id) {
    const all = this.read();
    delete all[id];
    localStorage.setItem("app.notNow", JSON.stringify(all));
  },
};

// ---------- shared state ----------

const listeners = new Set();
export const store = {
  today: null,
  error: null,
  bootstrap: null,
  /** Optimistic changes not yet confirmed by the hub, applied over each poll. */
  hidden: { tasks: new Set(), alerts: new Set(), questions: new Set(), steps: new Map() },
  subscribe(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  },
  emit() {
    for (const fn of listeners) fn();
  },
};

let pollTimer = null;
let inFlight = null;
export function refresh() {
  if (inFlight) return inFlight;
  inFlight = (async () => {
    try {
      const skip = notNow.ids();
      const today = await api(`/today${skip.length ? `?skip=${skip.join(",")}` : ""}`);
      setTimeZone(today.timezone);
      // Ticks made here that the hub hasn't recorded yet (still in the outbox) stay on screen for a minute.
      const local = (store.today?.done_today ?? []).filter(
        (d) => d.local && Date.now() - Date.parse(d.at) < 60_000 && !(today.done_today ?? []).some((x) => x.title === d.title && x.task_id === d.task_id),
      );
      if (local.length) today.done_today = [...(today.done_today ?? []), ...local];
      // A new version was installed on the Mac: load it, unless an undo is still open or a box is being typed in.
      if (store.appVersion && today.app_version && today.app_version !== store.appVersion) {
        const typing = document.activeElement?.closest?.("input, textarea, select");
        if (!pending && !typing) return location.reload();
      }
      store.appVersion ??= today.app_version;
      // Steps ticked here in the last minute that this answer doesn't show yet.
      for (const [key, at] of store.hidden.steps) {
        const [id, n] = key.split(":").map(Number);
        if (Date.now() - at > 60_000) store.hidden.steps.delete(key);
        else if (today.focus?.id === id) now.markStepDone(today.focus.breakdown, n);
      }
      store.today = today;
      store.error = null;
      // The ranked to-do list: a cheap read, so it rides along with each poll.
      store.priorities = await api("/priorities").catch(() => store.priorities ?? null);
      // The first-launch sweep (another part of the hub) may not exist yet; ignore it if so.
      if (!store.bootstrap || store.bootstrap.state !== "done") {
        store.bootstrap = await api("/bootstrap/status").catch(() => null);
      }
      // What's connected, for the "Reconnect" card on Now.
      await loadSetup();
      store.setup = setup.status;
    } catch (err) {
      store.error = err;
    } finally {
      inFlight = null;
      store.emit();
    }
  })();
  return inFlight;
}

function schedulePoll() {
  clearTimeout(pollTimer);
  if (document.visibilityState !== "visible") return;
  pollTimer = setTimeout(async () => {
    await refresh();
    schedulePoll();
  }, store.today?.plan_running ? 8000 : 30000);
}
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") refresh().then(schedulePoll);
  else clearTimeout(pollTimer);
});
window.addEventListener("focus", () => refresh());

// ---------- undo ----------

const toast = document.getElementById("toast");
let pending = null;

function showToast(label, onUndo) {
  toast.innerHTML = `<span>${esc(label)}</span>${onUndo ? '<button type="button" data-undo>Undo</button>' : ""}`;
  toast.hidden = false;
  clearTimeout(showToast.t);
  showToast.t = setTimeout(() => (toast.hidden = true), 6000);
}
toast.addEventListener("click", (e) => {
  if (e.target.closest("[data-undo]")) undo();
});

async function settle() {
  const p = pending;
  pending = null;
  clearTimeout(p?.timer);
  if (p?.deferred) await p.deferred().catch(reportError);
}

/**
 * Runs a one-tap action right away and offers Undo for 6 seconds. No "are you sure" dialogs.
 * `apply` changes the screen at once; `send` tells the hub; `revert` undoes both.
 */
export async function act({ label, apply, send, revert }) {
  await settle();
  apply?.();
  store.emit();
  pending = { revert, timer: setTimeout(() => (pending = null), 6000) };
  showToast(label, revert ? true : null);
  try {
    await send();
  } catch (err) {
    revert?.local?.();
    reportError(err);
  }
  refresh();
}

/**
 * For actions the hub can't take back (forgetting data): wait 6 seconds before sending,
 * so Undo simply never sends it.
 */
export async function later({ label, apply, send, cancel }) {
  await settle();
  apply?.();
  store.emit();
  pending = { deferred: send, cancel, timer: setTimeout(() => settle().then(refresh), 6000) };
  showToast(label, true);
}
window.addEventListener("pagehide", () => {
  if (pending?.deferred) pending.deferred();
});

async function undo() {
  const p = pending;
  if (!p) return;
  pending = null;
  clearTimeout(p.timer);
  toast.hidden = true;
  if (p.deferred) {
    p.cancel?.();
    store.emit();
    return;
  }
  try {
    p.revert?.local?.();
    store.emit();
    await p.revert?.send?.();
  } catch (err) {
    reportError(err);
  }
  refresh();
}

setupUseApi(api);
setup.subscribe(() => {
  store.setup = setup.status;
  store.emit();
});

export function reportError(err) {
  console.error(err);
  showToast(err?.status === 401 ? "Not connected to the hub" : "That didn't go through. Try again in a moment.");
}

// ---------- screens and tabs ----------

prefs.apply();

/**
 * Three or four tabs, no more: Now, To do, Day, Capture (iPhone) and More. On the phone Day moves
 * under More, so the bar keeps four. `primary` marks the ones in the tab bar; "work" has no tab,
 * it opens from Now.
 */
const tabs = [
  { id: "now", label: "Now", screen: now, primary: true },
  { id: "todo", label: "To do", screen: todo, primary: true },
  { id: "day", label: "Day", screen: day, primary: true, desktopOnly: true },
  { id: "done", label: "Done", screen: done },
  { id: "memory", label: "Memory", screen: memory },
  { id: "connections", label: "Connections", mount: (el, c) => connections.mount(el, c) },
  { id: "privacy", label: "Privacy", screen: privacy },
  { id: "display", label: "Display", screen: settings },
  { id: "work", label: "Work with me", screen: work, hidden: true },
];

/**
 * Other parts of the app (the iPhone pieces) add tabs here: { id, label, mount(el, ctx) }.
 * Capture joins the tab bar after Day; the rest go under More, before Privacy.
 */
export function addTabs(extra) {
  for (const t of extra) {
    if (tabs.some((x) => x.id === t.id)) continue;
    if (t.id === "capture") tabs.splice(tabs.findIndex((x) => x.id === "day") + 1, 0, { ...t, primary: true });
    else tabs.splice(tabs.findIndex((x) => x.id === "privacy"), 0, t);
  }
  drawTabs();
}

const el = document.getElementById("screen");
const ctx = { api, store, refresh, act, later, reportError, notNow, go: (id) => go(id) };
let current = localStorage.getItem("app.tab") || "now";
let unmount = null;

let moreOpen = false;

function drawTabs() {
  const cur = current === "work" ? "now" : current;
  const tab = (t) => `<button type="button" data-tab="${esc(t.id)}" ${t.id === cur ? 'aria-current="page"' : ""}>${esc(t.label)}</button>`;
  const phone = isPhone();
  const inBar = (t) => t.primary && !(phone && t.desktopOnly);
  const inMore = tabs.some((t) => !inBar(t) && !t.hidden && t.id === cur);
  const moreBtn = `<button type="button" data-action="more" aria-haspopup="menu" aria-expanded="${moreOpen}" ${inMore ? 'aria-current="page"' : ""}>${
    inMore ? esc(tabs.find((t) => t.id === cur).label) : "More"
  }</button>`;
  const primary = tabs.filter((t) => t.primary).map(tab).join("");
  const phonePrimary = tabs.filter((t) => t.primary && !t.desktopOnly).map(tab).join("");
  document.getElementById("tabs").innerHTML = `${primary}<span class="more-wrap">${moreBtn}${moreOpen && !isPhone() ? moreMenu("more-menu") : ""}</span>`;
  document.getElementById("bottom-tabs").innerHTML = `${phonePrimary}${moreBtn}`;
  let sheet = document.getElementById("more-sheet");
  if (moreOpen && isPhone()) {
    if (!sheet) {
      sheet = document.createElement("div");
      sheet.id = "more-sheet";
      document.body.append(sheet);
    }
    sheet.innerHTML = `<div class="sheet-backdrop" data-action="more-close"></div>${moreMenu("sheet")}`;
    sheet.querySelector("[role=menu] button")?.focus();
  } else sheet?.remove();
  if (moreOpen && !isPhone()) document.querySelector(".more-menu button")?.focus();
}

const isPhone = () => window.matchMedia("(max-width: 860px)").matches;

function moreMenu(cls) {
  const items = tabs
    .filter((t) => (!t.primary || (cls === "sheet" && t.desktopOnly)) && !t.hidden)
    .map((t) => `<button type="button" role="menuitem" data-tab="${esc(t.id)}" ${t.id === current ? 'aria-current="page"' : ""}>${esc(t.label)}</button>`)
    .join("");
  return `<div class="${cls}" role="menu" aria-label="More screens">${cls === "sheet" ? '<div class="grab" aria-hidden="true"></div>' : ""}${items}</div>`;
}

function setMore(open) {
  moreOpen = open;
  drawTabs();
}

function go(id) {
  if (!tabs.some((t) => t.id === id)) id = "now";
  moreOpen = false;
  current = id;
  localStorage.setItem("app.tab", id);
  unmount?.();
  unmount = null;
  el.innerHTML = "";
  const tab = tabs.find((t) => t.id === id);
  if (tab.screen) {
    const draw = () => {
      // Keep keyboard focus on the same control across redraws.
      const key = document.activeElement?.dataset?.key;
      if (!store.today && store.error) el.innerHTML = connectionHelp(store.error);
      else if (!store.today) el.innerHTML = `<p class="empty">Loading…</p>`;
      else el.innerHTML = tab.screen.render(store, ctx);
      if (key) el.querySelector(`[data-key="${CSS.escape(key)}"]`)?.focus();
      tab.screen.afterRender?.(el, ctx);
    };
    draw();
    const off = store.subscribe(draw);
    const stop = tab.screen.mount?.(el, ctx);
    unmount = () => {
      off();
      stop?.();
    };
  } else {
    unmount = tab.mount(el, ctx) || null;
  }
  drawTabs();
  drawRec();
}

function connectionHelp(err) {
  if (err.status === 401) {
    return `<div class="card"><h2>Not connected yet</h2>
      <p class="muted">This screen needs your hub's key. On the Mac, open it from the Assistant menu-bar icon.
      On iPhone, pair it from the Setup tab.</p></div>`;
  }
  return `<div class="card"><h2>Can't reach the assistant</h2>
    <p class="muted">The hub on your Mac isn't answering. It restarts on its own; this page retries every 30 seconds.</p>
    <div><button class="btn primary" type="button" data-action="retry">Try again</button></div></div>`;
}

// The "watching" mark: a teal ring with a filled centre; paused, a dashed empty ring. Never a red dot.
const WATCHING = `<svg class="watchmark" viewBox="0 0 14 14" aria-hidden="true"><circle cx="7" cy="7" r="5.5" fill="none" stroke="currentColor" stroke-width="2"/><circle cx="7" cy="7" r="2.5" fill="currentColor"/></svg>`;
const PAUSED = `<svg class="watchmark" viewBox="0 0 14 14" aria-hidden="true"><circle cx="7" cy="7" r="5.5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-dasharray="2.6 2.2"/></svg>`;

function drawRec() {
  const rec = document.getElementById("rec");
  const cap = store.today?.capture;
  const clock = document.getElementById("topclock");
  if (store.today) {
    const d = new Date(store.today.now);
    const date = new Intl.DateTimeFormat("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: store.today.timezone }).format(d);
    clock.innerHTML = `<b>${hm(store.today.now)}</b><span>${esc(date)}</span>`;
  }
  if (!cap) {
    rec.innerHTML = "";
    return;
  }
  rec.classList.toggle("paused", !cap.recording);
  rec.innerHTML = cap.recording
    ? `${WATCHING}<span class="hide-phone">Watching</span><span class="sr-only show-phone">Watching</span><button class="btn outline small" type="button" data-action="pause-menu" style="flex:none">Pause</button>`
    : `${PAUSED}<span>Paused${cap.paused_until ? ` until ${new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: store.today.timezone }).format(new Date(cap.paused_until))}` : ""}</span><button class="btn outline small" type="button" data-action="resume" style="flex:none">Resume</button>`;
}
store.subscribe(drawRec);

document.addEventListener("click", (e) => {
  const tab = e.target.closest("[data-tab]");
  if (tab) return go(tab.dataset.tab);
  const a = e.target.closest("[data-action]");
  if (!a) {
    if (moreOpen && !e.target.closest(".more-wrap, #more-sheet")) setMore(false);
    return;
  }
  const action = a.dataset.action;
  if (action === "more") return setMore(!moreOpen);
  if (action === "more-close") return setMore(false);
  if (moreOpen) setMore(false);
  if (action === "retry") return refresh();
  if (action === "pause-menu" || action === "resume") return privacy.capture(action, a, ctx);
  for (const t of tabs) if (t.screen?.onAction?.(action, a, ctx)) return;
});

document.addEventListener("keydown", (e) => {
  const typing = e.target.closest?.("input, textarea, select, [contenteditable]");
  if (e.key === "Escape" && moreOpen) {
    setMore(false);
    document.querySelector('[data-action="more"]')?.focus();
    return;
  }
  if ((e.metaKey || e.ctrlKey) && /^[1-9]$/.test(e.key)) {
    const t = tabs.filter((x) => !x.hidden)[Number(e.key) - 1];
    if (t) {
      e.preventDefault();
      go(t.id);
    }
    return;
  }
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "z" && !typing && pending) {
    e.preventDefault();
    return undo();
  }
  if (typing || e.metaKey || e.ctrlKey || e.altKey) return;
  if (e.key.toLowerCase() === "r") return void refresh();
  const scr = tabs.find((t) => t.id === current)?.screen;
  // While a session runs, Now shows the Work with me view, so its keys apply.
  (current === "now" && store.today?.session ? work : scr)?.onKey?.(e, ctx);
});

// ---------- start ----------

/** The Mac app's window sets this before the page loads; it already has the hub's key. */
const inMacApp = Boolean(window.__ASSISTANT_MAC__);

// The iPhone parts live in phone/index.js (pairing, Capture and Setup tabs, offline outbox, push).
let phone = null;
try {
  phone = await import("./phone/index.js");
} catch {
  phone = null;
}
// Queued taps are sent straight away (and kept if the Mac can't be reached); waiting for the send
// means the refresh that follows already sees the change.
if (phone?.queue)
  ctx.queue = async (method, path, body) => {
    await phone.queue(method, path, body);
    await phone.outbox?.flush?.();
    await phone.outbox?.flush?.();
  };
else ctx.queue = (method, path, body) => api(path, { method, body });

// A tab named in the link (#day, #capture from a reminder) opens first.
const wanted = location.hash.slice(1);
if (wanted && !wanted.includes("=")) current = wanted;

// First run on the Mac: the sign-in steps come before anything else.
const firstRun = inMacApp ? await loadSetup(true).then((s) => s && s.onboarded === false).catch(() => false) : false;

if (phone && !inMacApp && phone.needsPairing?.()) {
  const rerender = () => location.reload();
  phone.mountPairing(el, rerender);
} else if (firstRun) {
  document.getElementById("app").classList.add("onboarding");
  mountOnboarding(el, ctx, () => {
    document.getElementById("app").classList.remove("onboarding");
    startApp();
  });
} else {
  startApp();
}

function startApp() {
  if (phone) {
    if (Array.isArray(phone.phoneTabs)) addTabs(phone.phoneTabs);
    if (!inMacApp) phone.startPhone?.();
    phone.onReachability?.((ok, lastSeenMs) => {
      let banner = document.getElementById("reach");
      if (ok) return banner?.remove();
      if (!banner) {
        banner = document.createElement("div");
        banner.id = "reach";
        banner.className = "ph-banner";
        banner.setAttribute("role", "status");
        document.getElementById("app").prepend(banner);
      }
      const since = lastSeenMs ? new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit" }).format(new Date(lastSeenMs)) : null;
      banner.textContent = `Can't reach your Mac${since ? ` since ${since}` : ""}. Taps are saved and sent when it's back.`;
    });
  }
  go(current);
  refresh().then(schedulePoll);
}
window.addEventListener("hashchange", () => {
  const h = location.hash.slice(1);
  if (h && !h.includes("=") && tabs.some((t) => t.id === h)) go(h);
});
