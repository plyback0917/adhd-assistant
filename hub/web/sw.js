// Service worker for the phone: opens the app while the Mac is asleep, and shows Lock Screen
// notifications sent by the hub. Bump VERSION when files in SHELL change.
const VERSION = "v6";
const SHELL_CACHE = `shell-${VERSION}`;
const DATA_CACHE = "data-v1";
const SHELL = [
  "/app/",
  "/app/manifest.webmanifest",
  "/app/app.js",
  "/app/util.js",
  "/app/styles.css",
  "/app/prefs.js",
  "/app/timer.js",
  "/app/feedback.js",
  "/app/fonts/atkinson-next-latin.woff2",
  "/app/screens/now.js",
  "/app/screens/day.js",
  "/app/screens/todo.js",
  "/app/screens/privacy.js",
  "/app/screens/memory.js",
  "/app/screens/done.js",
  "/app/screens/work.js",
  "/app/screens/settings.js",
  "/app/screens/connections.js",
  "/app/screens/onboarding.js",
  "/app/setup.js",
  "/app/icons/icon-192.png",
  "/app/phone/index.js",
  "/app/phone/outbox.js",
  "/app/phone/capture.js",
  "/app/phone/setup.js",
  "/app/phone/push.js",
  "/app/phone/geo.js",
  "/app/phone/phone.css",
];
// Read-only calls whose last answer is kept so the app has something to show offline.
const DATA_PATHS = ["/today", "/tasks", "/alerts", "/schedule", "/reminders", "/captures", "/capture/state", "/phone/me"];

self.addEventListener("install", (e) => {
  e.waitUntil(
    caches
      .open(SHELL_CACHE)
      // One missing file (e.g. a screen not built yet) must not stop the rest being cached.
      .then((c) => Promise.all(SHELL.map((u) => c.add(u).catch(() => {}))))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith("shell-") && k !== SHELL_CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (e) => {
  const req = e.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith("/app")) {
    // App files: network first so updates arrive, cache when the Mac can't be reached.
    e.respondWith(
      fetch(req)
        .then((res) => {
          if (res.ok) caches.open(SHELL_CACHE).then((c) => c.put(req, res.clone()));
          return res;
        })
        .catch(() => caches.match(req, { ignoreSearch: true }).then((r) => r || caches.match("/app/"))),
    );
    return;
  }
  if (DATA_PATHS.includes(url.pathname)) {
    e.respondWith(
      fetch(req)
        .then((res) => {
          if (res.ok) {
            const copy = res.clone();
            caches.open(DATA_CACHE).then((c) => c.put(url.pathname + url.search, copy));
          }
          return res;
        })
        .catch(async () => {
          const hit = await caches.open(DATA_CACHE).then((c) => c.match(url.pathname + url.search));
          if (!hit) throw new Error("offline");
          // Tell the page this is an old copy so it can say "Mac unreachable".
          const body = await hit.blob();
          const headers = new Headers(hit.headers);
          headers.set("x-from-cache", hit.headers.get("date") || "1");
          return new Response(body, { status: 200, headers });
        }),
    );
  }
});

self.addEventListener("push", (e) => {
  let p = { title: "Assistant", body: "", tag: undefined, url: "/app/" };
  try {
    p = { ...p, ...e.data.json() };
  } catch {
    if (e.data) p.body = e.data.text();
  }
  // iOS requires every push to show a notification.
  e.waitUntil(
    self.registration.showNotification(p.title, {
      body: p.body,
      tag: p.tag,
      data: { url: p.url },
      icon: "/app/icons/icon-192.png",
      badge: "/app/icons/icon-192.png",
    }),
  );
});

self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  const target = new URL(e.notification.data?.url || "/app/", self.location.origin).href;
  e.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((list) => {
      for (const c of list) {
        if (c.url.startsWith(self.location.origin + "/app")) {
          c.focus();
          c.postMessage({ type: "open", url: target });
          return;
        }
      }
      return self.clients.openWindow(target);
    }),
  );
});
