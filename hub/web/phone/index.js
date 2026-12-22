// Phone-only parts of the web app: pairing, the offline outbox, Lock Screen notifications,
// location while open, and the Capture and Setup tabs. The main screens (Now, Day, Privacy)
// live in ../app.js and ../screens/; app.js appends `phoneTabs` to its tab bar.
import { createOutbox, idbStore, memoryStore } from "./outbox.js";
import { sendFixIfDue } from "./geo.js";
import { refreshPush } from "./push.js";
import { mountCapture } from "./capture.js";
import { mountSetup } from "./setup.js";

export const TOKEN_KEY = "hub.token";
export const getToken = () => localStorage.getItem(TOKEN_KEY) || "";
export const setToken = (t) => (t ? localStorage.setItem(TOKEN_KEY, t) : localStorage.removeItem(TOKEN_KEY));

/** Fetch a hub route with the saved token. Throws {status} on an error answer. */
export async function api(path, opts = {}) {
  const headers = { ...(opts.headers || {}) };
  const token = getToken();
  if (token) headers.authorization = `Bearer ${token}`;
  let body = opts.body;
  if (body !== undefined && typeof body !== "string") {
    headers["content-type"] = "application/json";
    body = JSON.stringify(body);
  }
  const res = await fetch(path, { method: opts.method || (body ? "POST" : "GET"), headers, body });
  if (res.status === 401 && token) window.dispatchEvent(new CustomEvent("hub:unpaired"));
  if (!res.ok) {
    const err = new Error((await res.json().catch(() => ({}))).error || `Request failed (${res.status})`);
    err.status = res.status;
    throw err;
  }
  markReachable(!res.headers.get("x-from-cache"));
  return res.status === 204 ? null : res.json();
}

// ---------- is the Mac reachable? ----------

let reachable = true;
let lastSeen = Number(localStorage.getItem("hub.lastSeen") || 0);
const reachListeners = new Set();
function markReachable(ok) {
  if (ok) {
    lastSeen = Date.now();
    localStorage.setItem("hub.lastSeen", String(lastSeen));
  }
  if (ok !== reachable) {
    reachable = ok;
    for (const l of reachListeners) l(ok, lastSeen);
  }
}
export const onReachability = (fn) => (reachListeners.add(fn), fn(reachable, lastSeen), () => reachListeners.delete(fn));

// ---------- outbox ----------

const sendRaw = async (method, path, body) => {
  const headers = { authorization: `Bearer ${getToken()}` };
  if (body) headers["content-type"] = "application/json";
  let res;
  try {
    res = await fetch(path, { method, headers, body: body ? JSON.stringify(body) : undefined });
  } catch (e) {
    markReachable(false);
    throw e;
  }
  markReachable(res.status < 500);
  return res.status;
};
export const outbox = createOutbox({
  store: typeof indexedDB !== "undefined" ? idbStore() : memoryStore(),
  send: sendRaw,
});

/** Queue a change for the Mac. Use for anything that must not be lost (captures, done, pause). */
export const queue = (method, path, body) => outbox.add(method, path, body);

// ---------- start-up ----------

let started = false;
/** Call once when the app opens. Safe on the Mac too (it just skips the phone-only bits). */
export function startPhone() {
  if (started) return;
  started = true;
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("/app/sw.js", { scope: "/app/" }).catch(() => {});
    navigator.serviceWorker.addEventListener("message", (e) => {
      if (e.data?.type === "open" && e.data.url) {
        const u = new URL(e.data.url);
        if (u.hash) location.hash = u.hash;
      }
    });
  }
  const wake = () => {
    if (document.visibilityState !== "visible" || !getToken()) return;
    void outbox.flush();
    void sendFixIfDue(outbox);
  };
  document.addEventListener("visibilitychange", wake);
  window.addEventListener("online", wake);
  setInterval(() => void outbox.flush(), 30_000);
  if (getToken()) {
    wake();
    void refreshPush(api);
  }
}

export const needsPairing = () => !getToken();

/** A pairing code from the QR link (?pair=… or #pair=…), if any. */
function codeFromLink() {
  const q = new URLSearchParams(location.search).get("pair") || new URLSearchParams(location.hash.slice(1)).get("pair") || "";
  return /^[A-Za-z0-9]{8}$/.test(q) ? q.toUpperCase() : "";
}
const standalone = () => window.matchMedia?.("(display-mode: standalone)").matches || navigator.standalone === true;
const isIOS = () => /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);

async function claim(code, name) {
  const r = await fetch("/pair/claim", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code, name: name || "iPhone" }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || "That code didn't work.");
  setToken(j.token);
  history.replaceState(null, "", location.pathname);
  started = false;
  startPhone();
}

/**
 * Full-screen pairing, shown until the phone has a token. Scanning the QR code on the Mac opens a
 * link with the code in it: the Home Screen app claims it by itself. In Safari (whose storage the
 * Home Screen app doesn't share) it asks to add the page to the Home Screen first, and the app it
 * adds starts at the same link.
 */
export function mountPairing(el, onDone) {
  const linked = codeFromLink();
  const errText = (err) => (err.message === "Failed to fetch" ? "Can't reach the Mac. Is Tailscale on, and the Mac awake?" : err.message);
  if (linked && (standalone() || !isIOS())) {
    el.innerHTML = `<div class="ph-pair"><h1>Connecting…</h1><p class="ph-muted">Linking this phone to your Mac.</p><p class="ph-error" hidden></p></div>`;
    claim(linked, isIOS() ? "iPhone" : "Browser")
      .then(() => onDone?.())
      .catch((err) => {
        const e = el.querySelector(".ph-error");
        e.textContent = `${errText(err)} Show a new code on the Mac (Connections > iPhone) and scan again.`;
        e.hidden = false;
      });
    return;
  }
  if (linked) {
    // iPhone Safari: point the manifest at a start link that carries the code.
    const m = document.querySelector('link[rel="manifest"]');
    if (m) m.href = `/app/pair.webmanifest?pair=${linked}`;
    el.innerHTML = `
      <div class="ph-pair">
        <h1>Add it to your Home Screen</h1>
        <p class="ph-muted">Tap <b>Share</b> at the bottom of Safari, then <b>Add to Home Screen</b>. Open the Assistant from your Home Screen and it connects by itself.</p>
        <p class="ph-muted">If it asks for a code: <b style="font:600 22px ui-monospace,Menlo,monospace;letter-spacing:.06em">${linked.slice(0, 4)}-${linked.slice(4)}</b></p>
        <button class="ph-link" type="button" data-here>Use it in Safari instead</button>
        <p class="ph-error" hidden></p>
      </div>`;
    el.querySelector("[data-here]").addEventListener("click", () =>
      claim(linked, "iPhone (Safari)")
        .then(() => onDone?.())
        .catch((err) => {
          const e = el.querySelector(".ph-error");
          e.textContent = errText(err);
          e.hidden = false;
        }),
    );
    return;
  }
  el.innerHTML = `
    <div class="ph-pair">
      <h1>Connect to your Mac</h1>
      <p class="ph-muted">On the Mac, open the Assistant, go to <b>Connections</b> and tap <b>Show code</b>. Point this phone's camera at it. Or type the 8-letter code under it:</p>
      <form>
        <label>Code<input name="code" autocomplete="one-time-code" autocapitalize="characters" spellcheck="false" placeholder="ABCD-EFGH" required></label>
        <label>Name this phone<input name="name" value="iPhone" maxlength="60"></label>
        <button class="ph-primary" type="submit">Connect</button>
        <p class="ph-error" hidden></p>
      </form>
    </div>`;
  const form = el.querySelector("form");
  const errEl = el.querySelector(".ph-error");
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    errEl.hidden = true;
    const data = Object.fromEntries(new FormData(form));
    try {
      await claim(data.code, data.name);
      onDone?.();
    } catch (err) {
      errEl.textContent = errText(err);
      errEl.hidden = false;
    }
  });
}

/** Tabs app.js appends to its tab bar: { id, label, mount(el, ctx) }. */
export const phoneTabs = [
  { id: "capture", label: "Capture", mount: (el, ctx) => mountCapture(el, { ...ctx, api, queue, outbox }) },
  { id: "setup", label: "Setup", mount: (el, ctx) => mountSetup(el, { ...ctx, api, queue, outbox }) },
];
