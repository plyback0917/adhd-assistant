// Connecting accounts and the iPhone, shared by the first-run screens, the Connections tab and the
// "Reconnect" card on Now. The hub says what each item needs (GET /setup/status); a Connect button
// asks it (POST /setup/<id>/start) and follows the answer:
//   open_url  open a sign-in page in the browser (Google won't sign in inside an app window)
//   native    ask the Mac app (QMplus sign-in window, System Settings, open Tailscale)
//   qr        show a code for the iPhone's camera
//   done      nothing more to do
// While something is being connected, the status is checked every 2 seconds, so the screen moves
// on by itself as soon as the sign-in finishes.

/** The Mac app's window sets this; it can open sign-in windows and System Settings. */
export const inMacApp = () => Boolean(window.__ASSISTANT_MAC__);

/** Hosts the Mac app may open in the browser for a sign-in (it checks again on its side). */
function native(message) {
  const h = window.webkit?.messageHandlers?.assistant;
  if (!h) return false;
  h.postMessage(message);
  return true;
}

const listeners = new Set();
export const setup = {
  status: null,
  /** { id, kind, note, qr_svg, pair_url, code, error } for the item being connected. */
  pending: null,
  subscribe(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  },
  emit() {
    for (const fn of listeners) fn();
  },
};

let api = null;
/** app.js hands over its api() once. */
export function useApi(fn) {
  api = fn;
}

export async function loadStatus(fresh = false) {
  try {
    setup.status = await api(`/setup/status${fresh ? "?fresh=1" : ""}`);
  } catch {
    // The hub may be restarting; keep what we had.
  }
  if (setup.pending) {
    const it = item(setup.pending.id);
    if (it && it.state === "connected" && setup.pending.kind !== "qr") setup.pending = null;
  }
  setup.emit();
  return setup.status;
}

export const item = (id) => setup.status?.items?.find((i) => i.id === id) ?? null;

// ---------- watching while something connects ----------

let watchTimer = null;
let watchUntil = 0;
function watch(minutes = 5) {
  watchUntil = Date.now() + minutes * 60_000;
  if (watchTimer) return;
  const tick = async () => {
    watchTimer = null;
    await loadStatus();
    if (Date.now() < watchUntil && setup.pending) watchTimer = setTimeout(tick, 2000);
  };
  watchTimer = setTimeout(tick, 2000);
}
window.addEventListener("focus", () => setup.pending && loadStatus(true));
document.addEventListener("visibilitychange", () => document.visibilityState === "visible" && setup.pending && loadStatus(true));
// The Mac app says when its own window finished (QMplus) or a permission changed.
window.addEventListener("assistant:native", (e) => {
  const d = e.detail || {};
  if (d.error && setup.pending) setup.pending = { ...setup.pending, error: d.error };
  if (d.cancelled && setup.pending?.id === d.cancelled) setup.pending = null;
  loadStatus(true);
});

// ---------- connecting ----------

/** Opens a link in the browser. Called right after a tap, so it isn't blocked as a pop-up. */
function openUrl(url, preopened) {
  if (inMacApp() && native({ action: "openURL", url })) return;
  if (preopened && !preopened.closed) preopened.location.href = url;
  else window.location.href = url;
}

/** Runs one item's action. `id` is a setup item id ("google", "moodle", "perm.fulldisk", …). */
export async function start(id) {
  const it = item(id);
  const action = it?.action;
  if (!action) return;
  // System Settings and Accessibility: straight to the Mac app.
  if (action.kind === "native") {
    if (!inMacApp()) {
      setup.pending = { id, kind: "mac", note: "Open the assistant on your Mac to do this." };
      return setup.emit();
    }
    if (action.native === "requestAccessibility") native({ action: "requestAccessibility" });
    native({ action: "openSettings", pane: action.pane });
    setup.pending = { id, kind: "native", note: settingsNote(id) };
    setup.emit();
    return watch(10);
  }
  if (it.mac_only && !inMacApp() && !isThisMac()) {
    setup.pending = { id, kind: "mac", note: "Open the assistant on your Mac to do this." };
    return setup.emit();
  }
  // Open a blank tab now (inside the tap) so a sign-in page can go there without a pop-up block.
  const pre = !inMacApp() && id === "google" ? window.open("", "_blank") : null;
  setup.pending = { id, kind: "busy" };
  setup.emit();
  let r;
  try {
    r = await api(`/setup/${id}/start`, { method: "POST" });
  } catch (err) {
    pre?.close();
    setup.pending = { id, kind: "error", error: readError(err) };
    return setup.emit();
  }
  if (r.kind === "open_url") {
    openUrl(r.url, pre);
    setup.pending = { id, kind: "waiting", note: r.note || waitingNote(id) };
    watch(id === "tailscale" ? 15 : 10);
  } else if (r.kind === "native") {
    pre?.close();
    let ok = false;
    if (r.native === "connectMoodle") ok = native({ action: "connectMoodle", url: r.launch_url, site: r.site });
    else if (r.native === "openApp") ok = native({ action: "openApp", app: r.app });
    if (!ok && r.fallback_url && isThisMac()) {
      window.open(r.fallback_url, "_blank");
      ok = true;
    }
    setup.pending = ok
      ? { id, kind: "waiting", note: r.note || waitingNote(id) }
      : { id, kind: "mac", note: "Open the assistant on your Mac to do this." };
    if (ok) watch(10);
  } else if (r.kind === "waiting") {
    // A sign-in window opened on the Mac (e.g. the background browser): wait for it to finish.
    setup.pending = { id, kind: "waiting", note: r.note || waitingNote(id) };
    watch(10);
  } else if (r.kind === "qr") {
    setup.pending = { id, kind: "qr", qr_svg: r.qr_svg, pair_url: r.pair_url, code: r.code, expires_at: r.expires_at };
    pairWatch();
  } else {
    setup.pending = null;
  }
  await loadStatus(true);
}

/** While the QR code is up, notice the phone pairing and close it. */
function pairWatch() {
  const before = item("phone")?.detail;
  const until = Date.now() + 10 * 60_000;
  const tick = async () => {
    if (setup.pending?.kind !== "qr") return;
    await loadStatus();
    const now = item("phone");
    if (now?.state === "connected" && now.detail !== before) {
      setup.pending = { id: "phone", kind: "done", note: "Your iPhone is connected." };
      return setup.emit();
    }
    if (Date.now() < until) setTimeout(tick, 2000);
  };
  setTimeout(tick, 2000);
}

export function cancel() {
  setup.pending = null;
  setup.emit();
}

const isThisMac = () => ["127.0.0.1", "localhost", "[::1]"].includes(location.hostname);
const readError = (err) => {
  try {
    return JSON.parse(err.message).error || err.message;
  } catch {
    return err?.message || "That didn't work. Try again in a moment.";
  }
};

function waitingNote(id) {
  return {
    google: "Finish signing in in your browser. This screen moves on by itself.",
    moodle: "Sign in with your university account in the window that opened. It closes by itself.",
    tailscale: "Sign in to Tailscale, then come back here.",
  }[id] ?? "Waiting…";
}

function settingsNote(id) {
  return {
    "perm.accessibility": "In System Settings, turn on Assistant. This updates by itself.",
    "perm.fulldisk": "In System Settings, turn on node (press + and pick it if it isn't listed). This updates by itself.",
    "perm.screen": "In System Settings, turn on Terminal (it runs Screenpipe).",
    "perm.microphone": "In System Settings, turn on Terminal (it runs Screenpipe).",
  }[id] ?? "Change it in System Settings. This updates by itself.";
}

// ---------- small pieces of HTML shared by the screens ----------

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const STATE_LABEL = { connected: "Connected", needs_action: "Not connected", reconnect: "Needs you", unavailable: "Not yet" };

export function chip(state) {
  return `<span class="chip ${esc(state)}">${STATE_LABEL[state] ?? ""}</span>`;
}

/** What's happening with the item being connected: a note, an error, or the QR code. */
export function pendingBlock(id) {
  const p = setup.pending;
  if (!p || p.id !== id) return "";
  if (p.kind === "busy") return `<p class="muted setup-note">One moment…</p>`;
  if (p.kind === "error") return `<p class="setup-note warn">${esc(p.error)}</p>`;
  if (p.kind === "qr") {
    // The SVG comes from the hub; shown as an image so nothing in it can run.
    const src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(p.qr_svg)}`;
    return `<div class="qr-wrap">
      <img class="qr" src="${src}" alt="Pairing code for your iPhone" width="200" height="200">
      <div class="muted">
        <p style="margin:0 0 6px">Point your iPhone's camera at this. Tailscale must be on on the phone.</p>
        <p style="margin:0">Safari opens. Tap Share, then <b>Add to Home Screen</b>, and open the Assistant from there. It connects by itself.</p>
        <p class="small" style="margin:8px 0 0">No camera? Type <b>${esc(p.code)}</b> in the app on the phone.</p>
      </div>
    </div>`;
  }
  return `<p class="muted setup-note">${esc(p.note || "")}${p.error ? ` <span class="warn">${esc(p.error)}</span>` : ""}</p>`;
}
