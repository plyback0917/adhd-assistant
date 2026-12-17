import { beforeAll, describe, expect, it } from "vitest";
import type { Llm } from "../src/agent/llm.js";

process.env.HUB_TOKEN = "test-token";
process.env.TZ_NAME = "Europe/London";
let buildServer: typeof import("../src/server.js").buildServer;
let openDb: typeof import("../src/db.js").openDb;
let parsePlan: typeof import("../src/ui/plan.js").parsePlan;

beforeAll(async () => {
  ({ buildServer } = await import("../src/server.js"));
  ({ openDb } = await import("../src/db.js"));
  ({ parsePlan } = await import("../src/ui/plan.js"));
});

const PLAN = `HEADS UP
- Thursday lab moved to 10am. Check the new room.

TODAY
1. Algorithms coursework 2 (due Fri 19 Dec, 5pm)
   First step: open coursework2.tex at section 3b
   and finish the proof.
2. Submit lab sheet 6 (due Wed 17 Dec, 11:59pm)
   First step: open the draft in Downloads.

CAN WAIT
- Read week 11 slides: the lab is Thursday.`;

let planCalls = 0;
const fakeLlm: Llm = {
  name: "fake",
  triage: async () => null,
  plan: async () => {
    planCalls++;
    return PLAN;
  },
  json: async () => null,
};

const auth = { authorization: "Bearer test-token" };
const NOW = new Date("2026-12-17T13:08:00Z");

describe("plan parsing", () => {
  it("splits the plan and links must-dos to tasks", () => {
    const p = parsePlan(PLAN, [
      { id: 7, title: "Algorithms coursework 2" },
      { id: 9, title: "Lab sheet 6 submission" },
    ]);
    expect(p.heads_up).toEqual(["Thursday lab moved to 10am. Check the new room."]);
    expect(p.today).toHaveLength(2);
    expect(p.today[0]).toMatchObject({ task_id: 7, first_step: "open coursework2.tex at section 3b and finish the proof." });
    expect(p.today[1].task_id).toBe(9);
    expect(p.can_wait).toEqual(["Read week 11 slides: the lab is Thursday."]);
  });

  it("copes with bold headings and no plan", () => {
    expect(parsePlan("**TODAY**\n1. Something").today[0]).toMatchObject({ title: "Something", task_id: null });
    expect(parsePlan("")).toEqual({ heads_up: [], today: [], can_wait: [] });
  });
});

describe("/today", () => {
  it("answers without the model, starts a plan in the background, then shows it", async () => {
    planCalls = 0;
    const { app, store } = buildServer(openDb(":memory:"), fakeLlm, { now: () => NOW });
    const id = store.upsertTask({ title: "Algorithms coursework 2", due_at: "2026-12-19T17:00:00Z", source: "test", source_ref: "t1" });
    store.addResumePoint({
      task_id: id,
      captured_at: "2026-12-17T12:00:00Z",
      app: "VS Code",
      document: "coursework2.tex",
      location: "section 3b, line 214",
      progress: "2 of 4 questions",
      context: [],
      summary: "Writing 3b",
    });
    store.upsertItem({
      provider: "google",
      kind: "event",
      ext_id: "e1",
      title: "Databases lecture",
      occurred_at: NOW.toISOString(),
      starts_at: "2026-12-17T14:00:00Z",
      ends_at: "2026-12-17T15:00:00Z",
      location: "Bancroft 1.15",
    });
    store.addAlert({ kind: "travel", severity: "normal", title: "Lab moved", dedupe_key: "a1" });
    store.addAlert({ kind: "guess", severity: "normal", title: "Were you…?", dedupe_key: "g1" });

    const first = (await app.inject({ method: "GET", url: "/today", headers: auth })).json();
    expect(first.plan).toBeNull();
    expect(first.focus).toMatchObject({ id, why: "due", resume: { location: "section 3b, line 214" } });
    expect(first.next).toMatchObject({ title: "Databases lecture", minutes_until: 52 });
    expect(first.alerts.items.map((a: { title: string }) => a.title)).toEqual(["Lab moved"]);
    expect(first.capture.recording).toBe(true);

    await new Promise((r) => setTimeout(r, 20));
    expect(planCalls).toBe(1);
    const second = (await app.inject({ method: "GET", url: "/today", headers: auth })).json();
    expect(second.plan.today[0]).toMatchObject({ task_id: id, first_step: expect.stringContaining("coursework2.tex") });
    expect(second.focus).toMatchObject({ id, why: "plan", first_step: expect.stringContaining("section 3b") });
    expect(planCalls).toBe(1);
  });

  it("never picks a long-past deadline as the focus", async () => {
    const { app, store } = buildServer(openDb(":memory:"), fakeLlm, { now: () => NOW });
    store.upsertTask({ title: "Old thing", due_at: "2024-03-01T12:00:00Z", source: "test", source_ref: "old" });
    const soon = store.upsertTask({ title: "Soon", due_at: "2026-12-18T12:00:00Z", source: "test", source_ref: "soon" });
    const res = (await app.inject({ method: "GET", url: "/today", headers: auth })).json();
    expect(res.focus.id).toBe(soon);
  });

  it("needs the token", async () => {
    const { app } = buildServer(openDb(":memory:"), fakeLlm, { now: () => NOW });
    expect((await app.inject({ method: "GET", url: "/today" })).statusCode).toBe(401);
  });
});

describe("undo routes", () => {
  it("reopens a task, un-sees an alert and clears a guess answer", async () => {
    const { app, store } = buildServer(openDb(":memory:"), fakeLlm, { now: () => NOW });
    const id = store.upsertTask({ title: "T", due_at: null, source: "test", source_ref: "t" });
    await app.inject({ method: "POST", url: `/tasks/${id}/done`, headers: auth });
    expect(store.openTasks()).toHaveLength(0);
    await app.inject({ method: "POST", url: `/tasks/${id}/reopen`, headers: auth });
    expect(store.openTasks()).toHaveLength(1);

    const alert = store.addAlert({ kind: "x", severity: "normal", title: "A", dedupe_key: "x" })!;
    await app.inject({ method: "POST", url: `/alerts/${alert}/seen`, headers: auth });
    await app.inject({ method: "POST", url: `/alerts/${alert}/unseen`, headers: auth });
    expect(store.listAlerts(true)).toHaveLength(1);

    const g = store.activity.addGuess({
      at: NOW.toISOString(),
      activity: "Reading slides",
      intent: null,
      category: "study",
      task_id: null,
      confidence: 0.5,
      evidence: [],
      question: "Reading slides?",
      source: "rules",
      fingerprint: null,
    });
    await app.inject({ method: "POST", url: `/guesses/${g}/answer`, headers: auth, payload: { answer: "yes" } });
    expect((await app.inject({ method: "GET", url: "/today", headers: auth })).json().questions).toHaveLength(0);
    await app.inject({ method: "DELETE", url: `/guesses/${g}/answer`, headers: auth });
    expect((await app.inject({ method: "GET", url: "/today", headers: auth })).json().questions).toHaveLength(1);
  });
});

describe("web app", () => {
  it("serves the app without the token", async () => {
    const { app } = buildServer(openDb(":memory:"), fakeLlm, { now: () => NOW });
    const res = await app.inject({ method: "GET", url: "/app/" });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toContain("text/html");
    expect((await app.inject({ method: "GET", url: "/app" })).statusCode).toBe(302);
  });
});
