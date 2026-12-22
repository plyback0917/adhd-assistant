import { describe, expect, it } from "vitest";
import { openDb } from "../src/db.js";
import { Alerts } from "../src/sync/alerts.js";
import { applyTriage } from "../src/agent/apply-triage.js";
import { buildPlanPrompt } from "../src/agent/plan.js";

function make(nowIso: string) {
  const store = openDb(":memory:");
  const notes: string[] = [];
  let now = new Date(nowIso);
  const alerts = new Alerts(store, async (t) => void notes.push(t), () => "Europe/London", () => now);
  return { store, notes, alerts, setNow: (iso: string) => (now = new Date(iso)) };
}

describe("alerts", () => {
  it("dedupes by key", async () => {
    const { alerts, notes } = make("2026-12-13T12:00:00Z");
    alerts.raise({ kind: "travel", severity: "high", title: "A", dedupe_key: "k" });
    expect(alerts.raise({ kind: "travel", severity: "high", title: "A", dedupe_key: "k" })).toBeNull();
    await alerts.flush();
    expect(notes).toEqual(["A"]);
  });

  it("allows three notifications per ten minutes, summarising the rest", async () => {
    const { alerts, notes, store, setNow } = make("2026-12-13T12:00:00Z");
    for (let i = 0; i < 6; i++) store.addAlert({ kind: "x", severity: "normal", title: `T${i}`, dedupe_key: `k${i}` });
    await alerts.flush();
    expect(notes).toEqual(["T0", "T1", "4 more need you"]);
    store.addAlert({ kind: "x", severity: "normal", title: "late", dedupe_key: "late" });
    await alerts.flush();
    expect(notes).toHaveLength(3);
    setNow("2026-12-13T12:11:00Z");
    await alerts.flush();
    expect(notes.at(-1)).toBe("late");
  });

  it("holds normal alerts during quiet hours but not travel or security", async () => {
    const { alerts, notes, setNow } = make("2026-12-13T23:30:00Z");
    alerts.raise({ kind: "expiry", severity: "normal", title: "Autodesk hub expiring", dedupe_key: "a" });
    alerts.raise({ kind: "travel", severity: "high", title: "Flight changed", dedupe_key: "b" });
    await alerts.flush();
    expect(notes).toEqual(["Flight changed"]);
    setNow("2026-12-14T07:05:00Z");
    await alerts.flush();
    expect(notes).toEqual(["Flight changed", "Autodesk hub expiring"]);
  });

  it("alerts once for a task due today", async () => {
    const { alerts, store, notes } = make("2026-12-13T09:00:00Z");
    store.upsertTask({ title: "Submit ECS essay", due_at: "2026-12-13T17:00:00Z", source: "moodle", source_ref: "m1" });
    store.upsertTask({ title: "Later", due_at: "2026-12-20T17:00:00Z", source: "moodle", source_ref: "m2" });
    alerts.checkDueToday();
    alerts.checkDueToday();
    await alerts.flush();
    expect(notes).toEqual(["Due today: Submit ECS essay"]);
  });
});

describe("bad dates from the model", () => {
  it("cleans them on save and never crashes the due-today check", async () => {
    const { alerts, store, notes } = make("2026-12-14T09:00:00Z");
    const t = { reason: "r", category: "can_wait" as const, tasks: [{ title: "Attend advisor session", due_at: "2026-12-14T00:00:00Z (proposed)", evidence: "e" }] };
    applyTriage(store, t, { source: "gmail", refBase: "gmail:x" });
    expect(store.openTasks()[0].due_at).toBe("2026-12-14T00:00:00.000Z");
    store.upsertTask({ title: "Old bad row", due_at: "soon-ish", source: "x", source_ref: "bad" });
    expect(() => alerts.checkDueToday()).not.toThrow();
    await alerts.flush();
    expect(notes).toEqual([]);
  });
});

describe("task dedupe", () => {
  it("one commitment seen in two captures is one task", () => {
    const store = openDb(":memory:");
    const t = (title: string) => ({ reason: "r", category: "can_wait" as const, tasks: [{ title, due_at: null, evidence: "e" }] });
    applyTriage(store, t("Send Sam the Week 9 slides"), { source: "mac.screen" });
    applyTriage(store, t("send Sam the week 9 slides."), { source: "mac.screen" });
    expect(store.openTasks()).toHaveLength(1);
  });
});

describe("plan prompt", () => {
  it("includes attention, schedule and files when given", () => {
    const p = buildPlanPrompt({
      now: "2026-12-13T16:00:00Z",
      timezone: "Europe/London",
      tasks: [],
      recentActivity: [],
      attention: ["Travel change: flight moved"],
      schedule: ["Mon 14 Dec, 9am Flight to Seoul"],
      recentFiles: ["ECS essay draft (you edited)"],
    });
    expect(p).toContain("Needs attention:\n- Travel change: flight moved");
    expect(p).toContain("Schedule (fixed):\n- Mon 14 Dec, 9am Flight to Seoul");
    expect(p).toContain("Recently touched files:\n- ECS essay draft (you edited)");
  });
});
