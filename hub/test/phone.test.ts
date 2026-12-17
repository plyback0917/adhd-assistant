import { beforeAll, describe, expect, it } from "vitest";
import type { Llm } from "../src/agent/llm.js";
import type { PushPayload, PushSender } from "../src/phone/push.js";
import type { PushSubscriptionRow } from "../src/phone/store.js";

process.env.HUB_TOKEN = "test-token";
process.env.PHONE_TOKEN = "shortcut-token";
process.env.TZ_NAME = "Asia/Seoul";
process.env.ALERT_NOTIFY = "none";
let buildServer: typeof import("../src/server.js").buildServer;
let openDb: typeof import("../src/db.js").openDb;
let parseWhen: typeof import("../src/phone/when.js").parseWhen;
let reminderText: typeof import("../src/phone/when.js").reminderText;
let appAllowed: typeof import("../src/phone/scope.js").appAllowed;

beforeAll(async () => {
  ({ buildServer } = await import("../src/server.js"));
  ({ openDb } = await import("../src/db.js"));
  ({ parseWhen, reminderText } = await import("../src/phone/when.js"));
  ({ appAllowed } = await import("../src/phone/scope.js"));
});

const llm = {
  name: "fake",
  triage: async () => null,
  plan: async () => "plan",
} as unknown as Llm;

// 14:00 in Seoul
const NOW = new Date("2026-12-17T05:00:00Z");
const SUB = { endpoint: "https://web.push.apple.com/abc", keys: { p256dh: "BOrS1aVpZ0cU2dQ8x9", auth: "authsecret1" } };

function setup(opts: { sender?: PushSender | null; now?: () => Date } = {}) {
  const sent: Array<{ sub: PushSubscriptionRow; payload: PushPayload }> = [];
  const sender: PushSender =
    opts.sender ??
    (async (sub, payload) => {
      sent.push({ sub, payload });
      return 201;
    });
  let clock = NOW;
  const built = buildServer(openDb(":memory:"), llm, {
    pushSender: opts.sender === null ? null : sender,
    now: opts.now ?? (() => clock),
  });
  return { ...built, sent, setNow: (d: Date) => (clock = d) };
}

async function pair(app: ReturnType<typeof setup>["app"], store: ReturnType<typeof setup>["store"]) {
  const { code } = store.phone.newPairingCode(NOW);
  const res = await app.inject({ method: "POST", url: "/pair/claim", payload: { code: code.toLowerCase(), name: "Scott's iPhone" } });
  expect(res.statusCode).toBe(200);
  return res.json().token as string;
}

describe("pairing", () => {
  it("shows the code only on the Mac itself, not through Tailscale", async () => {
    const { app } = setup();
    expect((await app.inject({ method: "GET", url: "/pair" })).statusCode).toBe(200);
    const proxied = await app.inject({ method: "GET", url: "/pair", headers: { "x-forwarded-for": "100.64.0.2" } });
    expect(proxied.statusCode).toBe(403);
  });

  it("swaps a code for a token once, and gives up after 5 wrong tries", async () => {
    const { app, store } = setup();
    const token = await pair(app, store);
    expect(token.length).toBeGreaterThan(30);
    const { code } = store.phone.newPairingCode(NOW);
    for (let i = 0; i < 5; i++) {
      const r = await app.inject({ method: "POST", url: "/pair/claim", payload: { code: "WRONGONE" } });
      expect(r.statusCode).toBe(403);
    }
    expect((await app.inject({ method: "POST", url: "/pair/claim", payload: { code } })).statusCode).toBe(403);
  });

  it("keeps the code on screen working when the page is loaded again", async () => {
    const { app, store } = setup();
    const first = store.phone.newPairingCode(NOW).code;
    store.phone.newPairingCode(NOW);
    const res = await app.inject({ method: "POST", url: "/pair/claim", payload: { code: first } });
    expect(res.statusCode).toBe(200);
  });

  it("expires codes after 10 minutes", async () => {
    const { app, store, setNow } = setup();
    const { code } = store.phone.newPairingCode(NOW);
    setNow(new Date(NOW.getTime() + 11 * 60_000));
    expect((await app.inject({ method: "POST", url: "/pair/claim", payload: { code } })).statusCode).toBe(403);
  });

  it("lets a paired phone read its day but not raw activity, and stops working once unpaired", async () => {
    const { app, store } = setup();
    const token = await pair(app, store);
    const h = { authorization: `Bearer ${token}` };
    expect((await app.inject({ method: "GET", url: "/tasks", headers: h })).statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url: "/capture/state", headers: h })).statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url: "/activity/timeline", headers: h })).statusCode).toBe(403);
    expect((await app.inject({ method: "POST", url: "/events", headers: h, payload: [] })).statusCode).toBe(403);
    expect((await app.inject({ method: "GET", url: "/devices", headers: h })).statusCode).toBe(403);
    const devices = (await app.inject({ method: "GET", url: "/devices", headers: { authorization: "Bearer test-token" } })).json();
    expect(devices).toHaveLength(1);
    await app.inject({ method: "DELETE", url: `/devices/${devices[0].id}`, headers: { authorization: "Bearer test-token" } });
    expect((await app.inject({ method: "GET", url: "/tasks", headers: h })).statusCode).toBe(401);
  });

  it("only lets the phone forget minutes, not whole days", () => {
    expect(appAllowed("DELETE", "/activity?minutes=15")).toBe(true);
    expect(appAllowed("DELETE", "/activity?date=2026-12-17")).toBe(false);
    expect(appAllowed("POST", "/tasks/3/done")).toBe(true);
    expect(appAllowed("GET", "/activity/speech")).toBe(false);
  });

  it("serves the web app's files without a token", async () => {
    const { app } = setup();
    const res = await app.inject({ method: "GET", url: "/app/sw.js" });
    expect(res.statusCode).toBe(200);
    // The service worker must never be cached, or phones keep running an old one.
    expect(res.headers["cache-control"]).toContain("no-cache");
  });
});

describe("quick capture", () => {
  it("keeps a note once even if the phone retries, and makes it an event for triage", async () => {
    const { app, store } = setup();
    const token = await pair(app, store);
    const body = { client_id: "c-1234567890", text: "Ask Sam about the group project", occurred_at: NOW.toISOString() };
    const h = { authorization: `Bearer ${token}` };
    const a = (await app.inject({ method: "POST", url: "/captures", headers: h, payload: body })).json();
    const b = (await app.inject({ method: "POST", url: "/captures", headers: h, payload: body })).json();
    expect(a.capture.id).toBe(b.capture.id);
    expect(b.duplicate).toBe(true);
    expect(store.recentEvents("2026-12-01T00:00:00Z").filter((e) => e.source === "iphone.capture")).toHaveLength(1);
  });

  it("turns 'remind me' from the Shortcut into a reminder at the time said", async () => {
    const { app, store } = setup();
    const res = await app.inject({
      method: "POST",
      url: "/captures",
      headers: { authorization: "Bearer shortcut-token" },
      payload: { text: "Remind me to call Mum at 6pm" },
    });
    expect(res.statusCode).toBe(200);
    const c = res.json().capture;
    expect(c.kind).toBe("remind");
    expect(c.text).toBe("Call Mum");
    expect(c.remind_at).toBe("2026-12-17T09:00:00.000Z"); // 18:00 Seoul
    expect(store.phone.openReminders()).toHaveLength(1);
    // The Shortcut token still can't read anything back.
    expect((await app.inject({ method: "GET", url: "/reminders", headers: { authorization: "Bearer shortcut-token" } })).statusCode).toBe(401);
  });

  it("keeps captures during a pause", async () => {
    const { app, store } = setup();
    store.activity.pause(NOW, new Date(NOW.getTime() + 3600_000));
    const res = await app.inject({
      method: "POST",
      url: "/captures",
      headers: { authorization: "Bearer test-token" },
      payload: { text: "Buy a SIM card", kind: "note" },
    });
    expect(res.json().capture.text).toBe("Buy a SIM card");
  });
});

describe("reminders and push", () => {
  it("sends a due reminder to the phone, once, even in quiet hours", async () => {
    const { app, store, sent, setNow, minuteCheck, alerts } = setup();
    const token = await pair(app, store);
    const h = { authorization: `Bearer ${token}` };
    expect((await app.inject({ method: "POST", url: "/push/subscribe", headers: h, payload: SUB })).statusCode).toBe(200);
    await app.inject({
      method: "POST",
      url: "/captures",
      headers: h,
      payload: { kind: "remind", text: "Take meds", remind_at: "2026-12-17T15:00:00Z" }, // midnight Seoul
    });
    setNow(new Date("2026-12-17T15:00:30Z"));
    await minuteCheck().catch(() => {});
    await alerts.flush();
    await minuteCheck().catch(() => {});
    await alerts.flush();
    const reminders = sent.filter((s) => s.payload.title === "Take meds");
    expect(reminders).toHaveLength(1);
    expect(reminders[0].payload.url).toBe("/app/#capture");
  });

  it("folds reminders missed while the Mac slept into one notification", async () => {
    const { app, store, sent, setNow, alerts } = setup();
    store.phone.saveSubscription(null, { endpoint: SUB.endpoint, ...SUB.keys }, NOW);
    for (const text of ["A", "B", "C"]) {
      await app.inject({
        method: "POST",
        url: "/captures",
        headers: { authorization: "Bearer test-token" },
        payload: { kind: "remind", text, remind_at: "2026-12-17T06:00:00Z" },
      });
    }
    setNow(new Date("2026-12-18T00:00:00Z"));
    const { checkReminders } = await import("../src/phone/reminders.js");
    checkReminders(store.phone, alerts, new Date("2026-12-18T00:00:00Z"));
    await alerts.flush();
    expect(sent.map((s) => s.payload.title)).toEqual(["3 reminders were missed"]);
  });

  it("does not push Mac-only nudges, and removes subscriptions the push service says are gone", async () => {
    let calls = 0;
    const { store, alerts } = setup({
      sender: async () => {
        calls++;
        return 410;
      },
    });
    store.phone.saveSubscription(null, { endpoint: SUB.endpoint, ...SUB.keys }, NOW);
    alerts.raise({ kind: "nudge", severity: "normal", title: "Still on YouTube", dedupe_key: "n1" });
    await alerts.flush();
    expect(calls).toBe(0);
    alerts.raise({ kind: "travel", severity: "high", title: "Flight changed", dedupe_key: "t1" });
    await alerts.flush();
    expect(calls).toBe(1);
    expect(store.phone.subscriptions()).toHaveLength(0);
  });

  it("refuses subscriptions to anything but a real push service", async () => {
    const { app } = setup();
    const res = await app.inject({
      method: "POST",
      url: "/push/subscribe",
      headers: { authorization: "Bearer test-token" },
      payload: { ...SUB, endpoint: "https://evil.example.com/x" },
    });
    expect(res.statusCode).toBe(400);
  });
});

describe("reading reminder times", () => {
  const tz = "Asia/Seoul";
  const at = (s: string) => parseWhen(s, NOW, tz)?.toISOString();
  it("understands the common ways of saying when", () => {
    expect(at("remind me in 20 minutes to stretch")).toBe("2026-12-17T05:20:00.000Z");
    expect(at("in an hour")).toBe("2026-12-17T06:00:00.000Z");
    expect(at("in half an hour")).toBe("2026-12-17T05:30:00.000Z");
    expect(at("at 5")).toBe("2026-12-17T08:00:00.000Z"); // 17:00 today, it's 14:00
    expect(at("at 9am")).toBe("2026-12-18T00:00:00.000Z"); // tomorrow 09:00
    expect(at("at 17:30")).toBe("2026-12-17T08:30:00.000Z");
    expect(at("tonight")).toBe("2026-12-17T11:00:00.000Z");
    expect(at("tomorrow")).toBe("2026-12-18T00:00:00.000Z");
    expect(at("tomorrow at 3")).toBe("2026-12-18T06:00:00.000Z");
    expect(at("buy milk")).toBeUndefined();
  });
  it("cleans the reminder text", () => {
    expect(reminderText("remind me to call Mum at 6pm")).toBe("Call Mum");
    expect(reminderText("Remind me in 20 minutes to stretch")).toBe("Stretch");
  });
});
