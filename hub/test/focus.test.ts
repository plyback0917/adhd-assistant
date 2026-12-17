import { beforeAll, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  process.env.HUB_TOKEN = "test-token";
  process.env.TZ_NAME = "Europe/London";
});
import { openDb } from "../src/db.js";
import { Alerts } from "../src/sync/alerts.js";
import { FocusStore } from "../src/focus/store.js";
import { focusPolicy } from "../src/focus/policy.js";
import { checkTransitions, leaveBy, nextTransition } from "../src/focus/transitions.js";

let buildServer: typeof import("../src/server.js").buildServer;
beforeAll(async () => {
  ({ buildServer } = await import("../src/server.js"));
});
const auth = { authorization: "Bearer test-token" };

function makeAlerts(nowIso: string) {
  const store = openDb(":memory:");
  const notes: string[] = [];
  let now = new Date(nowIso);
  const clock = () => now;
  const alerts = new Alerts(store, async (t) => void notes.push(t), () => "Europe/London", clock);
  const focus = new FocusStore(store.db);
  alerts.setPolicy(focusPolicy(focus));
  return { store, notes, alerts, focus, clock, setNow: (iso: string) => (now = new Date(iso)) };
}

const event = (store: ReturnType<typeof openDb>, id: string, title: string, starts: string, location: string | null) =>
  store.upsertItem({
    provider: "google",
    kind: "event",
    ext_id: id,
    title,
    occurred_at: starts,
    starts_at: starts,
    ends_at: new Date(Date.parse(starts) + 3600_000).toISOString(),
    location,
  });

describe("focus sessions", () => {
  it("starts, extends within the cap, ends and resumes", () => {
    const store = openDb(":memory:");
    const f = new FocusStore(store.db);
    const t0 = new Date("2026-12-17T10:00:00Z");
    const s = f.start({ kind: "with_me", goal: "Write 3b", minutes: 90, checkin_minutes: 15 }, t0);
    expect(f.current(t0)?.id).toBe(s.id);
    const ext = f.extend(s.id, 30)!;
    expect(ext.planned_end_at).toBe("2026-12-17T12:00:00.000Z"); // capped at 120 min
    const ended = f.end(s.id, new Date("2026-12-17T10:40:00Z"), "Proof drafted")!;
    expect(ended.ended_at).toBeTruthy();
    expect(f.done("2026-12-17T00:00:00Z", "2026-12-18T00:00:00Z").map((d) => d.title)).toEqual(["Proof drafted"]);
    expect(f.resume(s.id, new Date("2026-12-17T10:45:00Z"))?.ended_at).toBeNull();
    expect(f.done("2026-12-17T00:00:00Z", "2026-12-18T00:00:00Z")).toEqual([]);
  });

  it("knows when a check-in is due and closes sessions left open", () => {
    const store = openDb(":memory:");
    const f = new FocusStore(store.db);
    const t0 = new Date("2026-12-17T10:00:00Z");
    const s = f.start({ kind: "with_me", goal: "Read", minutes: 45, checkin_minutes: 15 }, t0);
    expect(f.checkinDueAt(s)?.toISOString()).toBe("2026-12-17T10:15:00.000Z");
    f.checkin(s.id, "on_it", null, new Date("2026-12-17T10:16:00Z"));
    expect(f.checkinDueAt(s)?.toISOString()).toBe("2026-12-17T10:31:00.000Z");
    expect(f.current(new Date("2026-12-17T12:00:00Z"))).toBeNull();
    expect(f.get(s.id)?.ended_at).toBe("2026-12-17T10:45:00.000Z");
  });
});

describe("notification budget", () => {
  it("holds ordinary alerts during focus, lets leave warnings through, then sends one summary", async () => {
    const { store, notes, alerts, focus, setNow, clock } = makeAlerts("2026-12-17T10:00:00Z");
    const s = focus.start({ kind: "focus", goal: "Essay", minutes: 25, checkin_minutes: 0 }, clock());
    alerts.raise({ kind: "deadline", severity: "normal", title: "Lab due Fri", dedupe_key: "a" });
    alerts.raise({ kind: "triage", severity: "normal", title: "Email from tutor", dedupe_key: "b" });
    alerts.raise({ kind: "leave", severity: "high", title: "Time to go", dedupe_key: "c" });
    alerts.raise({ kind: "travel", severity: "high", title: "Train cancelled", dedupe_key: "d" });
    await alerts.flush();
    expect(notes).toEqual(["Time to go", "Train cancelled"]);
    setNow("2026-12-17T10:20:00Z");
    focus.end(s.id, clock(), null);
    await alerts.flush();
    expect(notes.at(-1)).toBe("While you were focused: 2 things");
    expect(store.alertsToNotify()).toEqual([]);
  });

  it("opens the gate during a break", async () => {
    const { notes, alerts, focus, clock } = makeAlerts("2026-12-17T10:00:00Z");
    const s = focus.start({ kind: "with_me", goal: "Essay", minutes: 25, checkin_minutes: 10 }, clock());
    alerts.raise({ kind: "deadline", severity: "normal", title: "Lab due Fri", dedupe_key: "a" });
    await alerts.flush();
    expect(notes).toEqual([]);
    focus.checkin(s.id, "break", null, clock());
    await alerts.flush();
    expect(notes).toEqual(["Lab due Fri"]);
  });

  it("caps ordinary notifications at four an hour", async () => {
    const { notes, alerts, setNow } = makeAlerts("2026-12-17T10:00:00Z");
    for (let i = 0; i < 3; i++) alerts.raise({ kind: "x", severity: "normal", title: `A${i}`, dedupe_key: `a${i}` });
    await alerts.flush();
    setNow("2026-12-17T10:15:00Z");
    for (let i = 0; i < 3; i++) alerts.raise({ kind: "x", severity: "normal", title: `B${i}`, dedupe_key: `b${i}` });
    await alerts.flush();
    expect(notes).toEqual(["A0", "A1", "A2", "B0"]);
    setNow("2026-12-17T11:01:00Z");
    await alerts.flush();
    expect(notes).toHaveLength(6);
  });
});

describe("transitions", () => {
  it("works out leave-by from place and online links", () => {
    expect(leaveBy({ starts_at: "2026-12-17T14:00:00Z", location: "Bancroft 1.15" }).at.toISOString()).toBe("2026-12-17T13:40:00.000Z");
    expect(leaveBy({ starts_at: "2026-12-17T14:00:00Z", location: "https://zoom.us/j/1" }).at.toISOString()).toBe("2026-12-17T13:55:00.000Z");
  });

  it("warns twice per event: wrap up, then time to go", async () => {
    const { store, notes, alerts, setNow, clock } = makeAlerts("2026-12-17T13:25:00Z");
    event(store, "e1", "Databases lecture", "2026-12-17T14:00:00Z", "Bancroft 1.15");
    checkTransitions(store, alerts, clock(), "Europe/London");
    expect(nextTransition(store, clock())?.stage).toBe("later");
    setNow("2026-12-17T13:31:00Z");
    checkTransitions(store, alerts, clock(), "Europe/London");
    checkTransitions(store, alerts, clock(), "Europe/London");
    setNow("2026-12-17T13:40:00Z");
    checkTransitions(store, alerts, clock(), "Europe/London");
    await alerts.flush();
    expect(notes).toEqual(["Wrap up: Databases lecture at 14:00", "Time to leave: Databases lecture at 14:00"]);
  });
});

describe("focus routes", () => {
  it("runs a Work with me session through /today and logs done tasks", async () => {
    const now = new Date("2026-12-17T10:00:00Z");
    const { app, store } = buildServer(openDb(":memory:"), undefined, { now: () => now });
    const task = store.upsertTask({ title: "Algorithms coursework", due_at: "2026-12-19T17:00:00Z", source: "test", source_ref: "t1" });
    const started = (
      await app.inject({ method: "POST", url: "/focus/sessions", headers: auth, payload: { goal: "Write 3b", task_id: task, minutes: 25 } })
    ).json();
    expect(started.session).toMatchObject({ kind: "with_me", minutes_left: 25, checkin_minutes: 15 });
    await app.inject({ method: "POST", url: `/tasks/${task}/done`, headers: auth });
    const today = (await app.inject({ method: "GET", url: "/today", headers: auth })).json();
    expect(today.session.goal).toBe("Write 3b");
    expect(today.questions).toEqual([]);
    expect(today.done_today.map((d: { title: string }) => d.title)).toEqual(["Algorithms coursework"]);
    await app.inject({ method: "POST", url: `/tasks/${task}/reopen`, headers: auth });
    expect((await app.inject({ method: "GET", url: "/done", headers: auth })).json().done).toEqual([]);
    const end = (await app.inject({ method: "POST", url: `/focus/sessions/${started.session.id}/end`, headers: auth, payload: { note: "3b done" } })).json();
    expect(end.done.map((d: { title: string }) => d.title)).toEqual(["3b done"]);
    expect((await app.inject({ method: "GET", url: "/focus/sessions/current", headers: auth })).json().session).toBeNull();
  });
});
