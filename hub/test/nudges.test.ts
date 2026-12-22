import { describe, expect, it } from "vitest";
import type Anthropic from "@anthropic-ai/sdk";
import { openDb } from "../src/db.js";
import { Alerts } from "../src/sync/alerts.js";
import { checkDailySummary, checkNudges } from "../src/activity/nudges.js";
import { fingerprint, gatherContext, ruleGuess, updateGuess } from "../src/activity/infer.js";
import { anthropicLlm } from "../src/agent/llm.js";

const TZ = "Europe/London";
function make(nowIso: string) {
  const store = openDb(":memory:");
  const notes: string[] = [];
  let now = new Date(nowIso);
  const alerts = new Alerts(store, async (t) => void notes.push(t), () => TZ, () => now);
  const add = (app: string, title: string, s: string, e: string, url?: string, kind = "active") =>
    store.activity.addSpans("mac", [{ kind: kind as "active", app, title, url, started_at: s, ended_at: e }], now);
  return { store, notes, alerts, add, now: () => now, setNow: (iso: string) => (now = new Date(iso)) };
}
const kinds = (store: ReturnType<typeof openDb>) => store.listAlerts(false).map((a) => a.kind);

describe("nudges", () => {
  it("nudges after 25 min on a distracting site only when something is due", () => {
    const { store, alerts, add, now } = make("2026-12-17T15:00:00Z");
    add("Google Chrome", "Shorts - YouTube", "2026-12-17T14:33:00Z", "2026-12-17T15:00:00Z", "https://www.youtube.com/shorts/1");
    checkNudges(store, alerts, now(), TZ);
    expect(kinds(store)).toEqual([]);
    store.upsertTask({ title: "ECS essay", due_at: "2026-12-18T12:00:00Z", source: "moodle", source_ref: "m" });
    checkNudges(store, alerts, now(), TZ);
    checkNudges(store, alerts, now(), TZ);
    const nudges = store.listAlerts(false);
    expect(nudges).toHaveLength(1);
    expect(nudges[0].title).toBe("27 min on youtube.com");
    expect(nudges[0].body).toContain("ECS essay");
  });

  it("does not nudge outside the day, while paused, or under 25 min", () => {
    const { store, alerts, add, now, setNow } = make("2026-12-17T15:00:00Z");
    store.upsertTask({ title: "ECS essay", due_at: "2026-12-18T12:00:00Z", source: "moodle", source_ref: "m" });
    add("Google Chrome", "Reddit", "2026-12-17T14:40:00Z", "2026-12-17T15:00:00Z", "https://reddit.com/");
    checkNudges(store, alerts, now(), TZ);
    store.activity.pause(now(), new Date("2026-12-17T16:00:00Z"));
    add("Google Chrome", "Reddit", "2026-12-17T15:00:00Z", "2026-12-17T15:10:00Z", "https://reddit.com/");
    setNow("2026-12-17T15:10:00Z");
    checkNudges(store, alerts, now(), TZ);
    expect(kinds(store)).toEqual([]);
  });

  it("suggests a break after 90 minutes without one, and a 6 minute break resets it", () => {
    const { store, alerts, add, now, setNow } = make("2026-12-17T12:00:00Z");
    add("Microsoft Word", "ECS essay", "2026-12-17T10:31:00Z", "2026-12-17T11:00:00Z");
    add("Microsoft Word", "ECS essay", "2026-12-17T11:00:00Z", "2026-12-17T11:00:00Z", undefined, "locked");
    add("Microsoft Word", "ECS essay", "2026-12-17T11:06:00Z", "2026-12-17T12:00:00Z");
    checkNudges(store, alerts, now(), TZ);
    expect(kinds(store)).toEqual([]);
    setNow("2026-12-17T12:40:00Z");
    add("Microsoft Word", "ECS essay", "2026-12-17T12:00:00Z", "2026-12-17T12:40:00Z");
    checkNudges(store, alerts, now(), TZ);
    expect(store.listAlerts(false)[0].title).toBe("94 min without a break");
  });

  it("late-night nudge gets through quiet hours; a normal alert still waits", async () => {
    const { store, alerts, add, notes, now } = make("2026-12-18T01:00:00Z");
    add("Google Chrome", "Reddit", "2026-12-18T00:40:00Z", "2026-12-18T01:00:00Z", "https://reddit.com/");
    alerts.raise({ kind: "expiry", severity: "normal", title: "Something expiring", dedupe_key: "e" });
    checkNudges(store, alerts, now(), TZ);
    await alerts.flush();
    expect(notes).toEqual(["It's late"]);
  });

  it("raises the evening summary once, only after enough screen time", () => {
    const { store, alerts, add, now, setNow } = make("2026-12-17T21:05:00Z");
    add("Microsoft Word", "ECS essay", "2026-12-17T10:00:00Z", "2026-12-17T10:20:00Z");
    checkDailySummary(store, alerts, now(), TZ, 21);
    expect(kinds(store)).toEqual([]);
    add("Microsoft Word", "ECS essay", "2026-12-17T10:20:00Z", "2026-12-17T11:00:00Z");
    setNow("2026-12-17T20:00:00Z");
    checkDailySummary(store, alerts, now(), TZ, 21);
    expect(kinds(store)).toEqual([]);
    setNow("2026-12-17T21:05:00Z");
    checkDailySummary(store, alerts, now(), TZ, 21);
    checkDailySummary(store, alerts, now(), TZ, 21);
    expect(store.listAlerts(false).map((a) => a.title)).toEqual(["Today: 1h 00m on screen, 1h 00m focused"]);
  });
});

function fakeModel(out: unknown) {
  let calls = 0;
  const client = {
    messages: {
      parse: async () => {
        calls++;
        return { stop_reason: "end_turn", parsed_output: out };
      },
    },
  } as unknown as Anthropic;
  return { llm: anthropicLlm(client, "t", "p"), calls: () => calls };
}

describe("guessing", () => {
  it("links the screen and speech to an open task without the model", async () => {
    const { store, add, now } = make("2026-12-17T15:00:00Z");
    const id = store.upsertTask({ title: "Write ECS7002 coursework on neural networks", due_at: null, source: "moodle", source_ref: "m" });
    add("Microsoft Word", "ECS7002 neural nets draft.docx", "2026-12-17T14:40:00Z", "2026-12-17T15:00:00Z");
    store.activity.addSpeech("mac", { text: "ok so neural networks, backprop section next", occurred_at: "2026-12-17T14:58:00Z" });
    const ctx = gatherContext(store, now(), TZ);
    const g = ruleGuess(ctx);
    expect(g).toMatchObject({ task_id: id, confidence: 0.9 });
    const model = fakeModel(null);
    const stored = await updateGuess(store, model.llm, null, now(), TZ, { everyMinutes: 5, askBelow: 0.6 });
    expect(stored).toMatchObject({ source: "rules", task_id: id });
    expect(model.calls()).toBe(0);
  });

  it("asks the model when unsure, at most every few minutes, and asks Scott lightly when it is still unsure", async () => {
    const { store, alerts, add, now, setNow } = make("2026-12-17T15:00:00Z");
    add("Preview", "scan_0042.pdf", "2026-12-17T14:50:00Z", "2026-12-17T15:00:00Z");
    const model = fakeModel({
      evidence: ["Preview scan_0042.pdf"],
      activity: "Reading a scanned PDF",
      intent: "Maybe the housing form",
      task_id: 999,
      category: "admin",
      confidence: 0.4,
      question: "Filling in the housing form?",
    });
    const g1 = await updateGuess(store, model.llm, alerts, now(), TZ, { everyMinutes: 5, askBelow: 0.6 });
    expect(g1).toMatchObject({ source: "model", confidence: 0.4, task_id: null, question: "Filling in the housing form?" });
    expect(store.listAlerts(false).map((a) => a.title)).toEqual(["Filling in the housing form?"]);
    // Nothing changed: no new guess.
    setNow("2026-12-17T15:01:00Z");
    add("Preview", "scan_0042.pdf", "2026-12-17T15:00:00Z", "2026-12-17T15:01:00Z");
    expect(await updateGuess(store, model.llm, alerts, now(), TZ, { everyMinutes: 5, askBelow: 0.6 })).toBeNull();
    // Something changed, but too soon for the model and too soon to ask again.
    setNow("2026-12-17T15:02:00Z");
    add("Preview", "scan_0043.pdf page 2", "2026-12-17T15:01:00Z", "2026-12-17T15:02:00Z");
    store.activity.addSpeech("mac", { text: "where's my passport", occurred_at: "2026-12-17T15:01:30Z" });
    const g3 = await updateGuess(store, model.llm, alerts, now(), TZ, { everyMinutes: 5, askBelow: 0.6 });
    expect(g3?.source).toBe("rules");
    expect(model.calls()).toBe(1);
    expect(store.listAlerts(false)).toHaveLength(1);
  });

  it("uses Scott's answers as examples", async () => {
    const { store, now } = make("2026-12-17T15:00:00Z");
    const id = store.activity.addGuess({
      at: "2026-12-17T14:00:00Z",
      activity: "Watching YouTube",
      intent: null,
      category: "video",
      task_id: null,
      confidence: 0.5,
      evidence: [],
      question: "Watching for fun?",
      source: "model",
      fingerprint: "x",
    });
    store.activity.answerGuess(id, "no, it was the ECS lecture recording", now());
    expect(gatherContext(store, now(), TZ).examples[0]).toContain("ECS lecture recording");
  });

  it("changes its fingerprint when the window or place changes, not when a counter ticks", () => {
    const { store, add, now } = make("2026-12-17T15:00:00Z");
    add("Mail", "Inbox (12)", "2026-12-17T14:59:00Z", "2026-12-17T15:00:00Z");
    const a = fingerprint(gatherContext(store, now(), TZ));
    add("Mail", "Inbox (13)", "2026-12-17T15:00:00Z", "2026-12-17T15:00:00Z");
    expect(fingerprint(gatherContext(store, now(), TZ))).toBe(a);
    store.activity.addLocation("iphone", { place: "library" }, "2026-12-17T14:59:00Z");
    expect(fingerprint(gatherContext(store, now(), TZ))).not.toBe(a);
  });
});
