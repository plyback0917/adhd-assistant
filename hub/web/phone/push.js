// Lock Screen notifications (Web Push). iOS only allows this in the app opened from the
// Home Screen, and only after a tap.

export const isStandalone = () =>
  window.matchMedia?.("(display-mode: standalone)").matches || window.navigator.standalone === true;

export const pushSupported = () => "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;

function keyBytes(b64url) {
  const pad = "=".repeat((4 - (b64url.length % 4)) % 4);
  const raw = atob((b64url + pad).replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
}

export async function pushState() {
  if (!pushSupported()) return isStandalone() ? "unsupported" : "needs-home-screen";
  if (Notification.permission === "denied") return "denied";
  const reg = await navigator.serviceWorker.getRegistration("/app/");
  const sub = await reg?.pushManager.getSubscription();
  return sub ? "on" : "off";
}

/** Call from a button tap. Asks permission, subscribes, and tells the hub. */
export async function enablePush(api) {
  if (!isStandalone()) throw new Error("Open the assistant from your Home Screen first, then turn notifications on there.");
  if (!pushSupported()) throw new Error("This iPhone can't do web notifications. iOS 16.4 or newer is needed.");
  const perm = await Notification.requestPermission();
  if (perm !== "granted") throw new Error("Notifications were not allowed. You can allow them in Settings > Notifications > Assistant.");
  const { key } = await api("/push/key");
  const reg = await navigator.serviceWorker.ready;
  let sub = await reg.pushManager.getSubscription();
  if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(key) });
  const json = sub.toJSON();
  await api("/push/subscribe", { method: "POST", body: { endpoint: json.endpoint, keys: json.keys } });
  return sub;
}

/** Re-sends the subscription on open; iOS sometimes replaces it silently. */
export async function refreshPush(api) {
  if (!pushSupported() || Notification.permission !== "granted") return;
  const reg = await navigator.serviceWorker.getRegistration("/app/");
  const sub = await reg?.pushManager.getSubscription();
  if (!sub) return;
  const json = sub.toJSON();
  await api("/push/subscribe", { method: "POST", body: { endpoint: json.endpoint, keys: json.keys } }).catch(() => {});
}

export async function disablePush(api) {
  const reg = await navigator.serviceWorker.getRegistration("/app/");
  const sub = await reg?.pushManager.getSubscription();
  if (!sub) return;
  await api("/push/unsubscribe", { method: "POST", body: { endpoint: sub.endpoint } }).catch(() => {});
  await sub.unsubscribe();
}
