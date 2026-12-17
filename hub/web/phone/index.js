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

/** Full-screen pairing form, shown until the phone has a token. */
export function mountPairing(el, onDone) {
  el.innerHTML = `
    <div class="ph-pair">
      <h1>Connect to your Mac</h1>
      <p class="ph-muted">On the Mac, open <b>http://127.0.0.1:8787/pair</b>. It shows an 8-letter code.</p>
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
      const r = await fetch("/pair/claim", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code: data.code, name: data.name || "iPhone" }),
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error || "That code didn't work.");
      setToken(j.token);
      started = false;
      startPhone();
      onDone?.();
    } catch (err) {
      errEl.textContent = err.message === "Failed to fetch" ? "Can't reach the Mac. Is Tailscale on, and the Mac awake?" : err.message;
      errEl.hidden = false;
    }
  });
}

/** Tabs app.js appends to its tab bar: { id, label, mount(el, ctx) }. */
export const phoneTabs = [
  { id: "capture", label: "Capture", mount: (el, ctx) => mountCapture(el, { ...ctx, api, queue, outbox }) },
  { id: "setup", label: "Setup", mount: (el, ctx) => mountSetup(el, { ...ctx, api, queue, outbox }) },
];
