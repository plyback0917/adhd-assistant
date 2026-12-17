import { beforeAll, describe, expect, it } from "vitest";
import type { z } from "zod";
import type { JsonOpts, Llm } from "../src/agent/llm.js";

process.env.HUB_TOKEN = "test-token";
process.env.TZ_NAME = "Europe/London";

type Mods = {
  db: typeof import("../src/db.js");
  classify: typeof import("../src/breakdown/classify.js");
  tpl: typeof import("../src/breakdown/templates.js");
  est: typeof import("../src/breakdown/estimate.js");
  pers: typeof import("../src/breakdown/personalise.js");
  eng: typeof import("../src/breakdown/engine.js");
  idx: typeof import("../src/breakdown/index.js");
  plan: typeof import("../src/agent/plan.js");
  server: typeof import("../src/server.js");
};
let m: Mods;
beforeAll(async () => {
  m = {
    db: await import("../src/db.js"),
    classify: await import("../src/breakdown/classify.js"),
    tpl: await import("../src/breakdown/templates.js"),
    est: await import("../src/breakdown/estimate.js"),
    pers: await import("../src/breakdown/personalise.js"),
    eng: await import("../src/breakdown/engine.js"),
    idx: await import("../src/breakdown/index.js"),
    plan: await import("../src/agent/plan.js"),
    server: await import("../src/server.js"),
  };
});

const TZ = "Europe/London";
const NOW = new Date("2026-12-17T09:30:00Z"); // Thu 17 Dec, 9:30am London
const ECFG = { dayStart: 9, dayEnd: 21, dailyMinutes: 90, highFocus: [10, 13] as [number, number] };
const auth = { authorization: "Bearer test-token" };

const BRIEF =
  "ECS401 Coursework 1. Write a 2,000 word report on database normalisation. Use Harvard referencing. " +
  "Submit as a PDF via Turnitin on QMplus. This assignment is worth 30% of the module. Marking criteria: analysis 40%, structure 30%, references 30%.";

function fakeLlm(answer: (system: string, user: string) => unknown = () => null) {
  const calls: Array<{ system: string; user: string; opts?: JsonOpts }> = [];
  const llm: Llm & { calls: typeof calls } = {
    name: "fake",
    calls,
    triage: async () => null,
    plan: async () => "",
    async json<T>(system: string, user: string, schema: z.ZodType<T>, opts?: JsonOpts) {
      calls.push({ system, user, opts });
      const raw = answer(system, user);
      if (raw instanceof Error) throw raw;
      if (raw === null) return null;
      const p = schema.safeParse(raw);
      return p.success ? p.data : null;
    },
  };
  return llm;
}

function setup(llm: Llm = fakeLlm(), model = true) {
  const store = m.db.openDb(":memory:");
  let now = NOW;
  const engine = new m.eng.BreakdownEngine({
    store,
    llm,
    now: () => now,
    tz: () => TZ,
    cfg: { ...ECFG, model, maxPerHour: 6, minBattery: 50, nightlyHour: 3 },
  });
  return { store, engine, setNow: (d: Date) => (now = d) };
}

const task = (over: Record<string, unknown> = {}) =>
  ({ id: 1, title: "x", due_at: null, source: "manual", source_ref: null, status: "open", notes: null, url: null, details: null, created_at: "", updated_at: "", ...over }) as import("../src/db.js").Task;

describe("classifier", () => {
  it.each([
    ["ECS401 Coursework 1: database report", "essay"],
    ["Lab sheet 6", "problem_set"],
    ["Coursework 2", "problem_set"],
    ["Example sheet 3", "problem_set"],
    ["Week 5 quiz", "quiz"],
    ["Read chapter 4 of Elmasri", "reading"],
    ["Revise for Algorithms exam", "exam_revision"],
    ["Group presentation on HCI", "presentation"],
    ["Pay accommodation fee", "admin"],
    ["Reply to Dr Patel about extension", "admin"],
    ["2000 words reflective log", "essay"],
    ["Tidy desk", "generic"],
    ["Attend Advisor Session for EMS516U", "appointment"],
    ["Meeting with Dr Patel", "appointment"],
    ["Submit mySkills Task 3 for ECS533U", "submission"],
    ["Book advisor appointment", "admin"],
    ["Prepare slides for seminar", "presentation"],
  ])("%s -> %s", (title, type) => {
    expect(m.classify.classify(task({ title }))).toBe(type);
  });
  it("uses the QMplus link and the brief", () => {
    expect(m.classify.classify(task({ title: "Week 3", url: "https://qmplus.qmul.ac.uk/mod/quiz/view.php?id=9" }))).toBe("quiz");
    expect(m.classify.classify(task({ title: "CW1", details: "Write an essay of 1500 words" }))).toBe("essay");
  });
});

describe("facts from the brief", () => {
  it("finds word count, format, route, style, weight", () => {
    const f = m.classify.extractFacts(task({ title: "ECS401: Coursework 1", details: BRIEF, source: "moodle" }));
    expect(f).toMatchObject({ course: "ECS401", word_count: 2000, format: "PDF", submit_via: "Turnitin on QMplus", reference_style: "Harvard", weight_pct: 30, group: false });
  });
  it("finds question counts and group work", () => {
    const f = m.classify.extractFacts(task({ title: "Problem sheet", details: "Answer all 7 questions. Work in pairs." }));
    expect(f.questions).toBe(7);
    expect(f.group).toBe(true);
  });
});

describe("templates", () => {
  const types = ["essay", "problem_set", "quiz", "reading", "exam_revision", "presentation", "admin", "appointment", "submission", "lab_report", "generic"] as const;
  it.each(types)("%s: tiny starter, small steps, done criteria", (type) => {
    const f = m.classify.extractFacts(task({ title: "T" }));
    const t = m.tpl.buildTemplate(type, task({ title: "T" }), f);
    expect(t.steps[0].starter).toBe(true);
    expect(t.steps[0].minutes).toBeLessThanOrEqual(2);
    expect(t.steps.length).toBeLessThanOrEqual(m.tpl.MAX_STEPS);
    for (const s of t.steps) {
      if (!s.atomic) expect(s.minutes).toBeLessThanOrEqual(25);
      expect(s.done_when.length).toBeGreaterThan(0);
    }
    expect(new Set(t.steps.map((s) => s.id)).size).toBe(t.steps.length);
    expect(t.done_criteria.length).toBeGreaterThan(0);
    // Every step reads on its own: no pointing back at another step.
    for (const s of t.steps) expect(s.text).not.toMatch(/\b(that gap|the marked ones|the same way|fill it in|do it)\b/i);
  });
  it("reads the real assignment name behind QMplus prefixes", () => {
    const screen = task({ title: "Submit: CWK: Design and Construction of a Servo Drive Circuit for a Robotic Arm (40%)" });
    expect(m.classify.cleanTitle(screen.title)).toBe("Design and Construction of a Servo Drive Circuit for a Robotic Arm (40%)");
    expect(m.classify.classify(screen)).toBe("lab_report");
    const moodle = task({ title: "EMS512U 2026/27: CWK: Design and Construction of a Servo Drive Circuit for a Robotic Arm (40%) - Due 23:59 GMT 18/12/2026 (Groups E, F, G, H)", source: "moodle", details: "This is the submission point for the group report on the EMS512 lab activity." });
    expect(m.classify.cleanTitle(moodle.title)).toBe("Design and Construction of a Servo Drive Circuit for a Robotic Arm (40%)");
    const f = m.classify.extractFacts(moodle);
    expect(f.course).toBe("EMS512U");
    expect(f.group).toBe(true);
    const b = m.tpl.buildTemplate("lab_report", moodle, f);
    expect(b.steps[0].text).toBe("Open the Design and Construction of a Servo Drive Circuit for a Robotic Arm brief and highlight what the report must contain and how it is marked");
    expect(b.steps.some((s) => s.key === "lab.group")).toBe(true);
  });
  it("scales essay drafting to the word count", () => {
    const f = (w: number) => ({ ...m.classify.extractFacts(task({ title: "Essay" })), word_count: w });
    const drafts = (w: number) => m.tpl.buildTemplate("essay", task({ title: "Essay" }), f(w)).steps.filter((s) => s.key.startsWith("essay.draft")).length;
    expect(drafts(600)).toBe(2);
    expect(drafts(1500)).toBe(5);
    expect(drafts(10000)).toBe(6);
  });
  it("drops the leading verb from a submission starter", () => {
    const t = task({ title: "Submit: SEQ 002 Coursework (47%)" });
    const b = m.tpl.buildTemplate("submission", t, m.classify.extractFacts(t));
    expect(b.steps[0].text).toBe("Open your latest version of SEQ 002 Coursework and scroll to the end");
    const u = task({ title: "Uploading guide" });
    expect(m.tpl.buildTemplate("submission", u, m.classify.extractFacts(u)).steps[0].text).toBe("Open your latest version of Uploading guide and scroll to the end");
  });
  it("turns brief facts into done-criteria", () => {
    const t = task({ title: "ECS401: Coursework 1", details: BRIEF, source: "moodle" });
    const b = m.tpl.buildTemplate("essay", t, m.classify.extractFacts(t));
    expect(b.done_criteria).toEqual(expect.arrayContaining(["About 2,000 words", "Handed in as PDF", "Harvard references"]));
    expect(b.steps.at(-1)!.text).toContain("Turnitin on QMplus");
  });
});

describe("time estimates", () => {
  it("buffers estimates for the planning fallacy", () => {
    expect(m.est.multiplier({ type: "essay", vague: false }, 500, 100)).toBe(1.5);
    expect(m.est.multiplier({ type: "generic", vague: false }, 0, 100)).toBe(2);
    expect(m.est.multiplier({ type: "generic", vague: true }, 0, 300)).toBe(2.25);
    const steps = [{ minutes: 2, done_at: null }, { minutes: 23, done_at: null }, { minutes: 10, done_at: "x" }] as never;
    expect(m.est.totals({ type: "essay", vague: false, steps }, 500)).toEqual({ raw_left: 25, buffered_left: 40, raw_total: 35, multiplier: 1.5 });
  });

  it("works back from the deadline to a start day", () => {
    // 600 buffered minutes at 90 a day: about 7 working days before Wed 30 Dec (finish by Tue 29 Dec).
    const s = m.est.startBy("2026-12-30T17:00:00Z", 600, "essay", [], NOW, TZ, ECFG);
    expect(s.status).toBe("ok");
    expect(s.day).toBe("2026-12-23");
    expect(s.label).toBe("Start by Wed 23 Dec");
  });

  it("a busy calendar moves the start day earlier", () => {
    const busy = ["2026-12-21", "2026-12-22", "2026-12-23"].map((d) => ({ title: "Lab", starts_at: `${d}T09:00:00Z`, ends_at: `${d}T20:50:00Z` }));
    expect(m.est.startBy("2026-12-30T17:00:00Z", 600, "essay", busy, NOW, TZ, ECFG).day).toBe("2026-12-20");
  });

  it("says how much a day when time is short, and nothing when there is no deadline", () => {
    const s = m.est.startBy("2026-12-18T17:00:00Z", 600, "essay", [], NOW, TZ, ECFG);
    expect(s.status).toBe("tight");
    expect(s.per_day_minutes).toBe(300);
    expect(s.label).toBe("About 300 min a day until Fri");
    expect(m.est.startBy(null, 100, "essay", [], NOW, TZ, ECFG).status).toBe("none");
    expect(m.est.startBy("2026-12-17T10:00:00Z", 100, "essay", [], NOW, TZ, ECFG).status).toBe("past");
  });

  it("suggests a slot: now if it fits before the next thing, else a later gap", () => {
    const lecture = { title: "Databases lecture", starts_at: "2026-12-17T11:00:00Z", ends_at: "2026-12-17T12:00:00Z" };
    const step = { minutes: 20, energy: "high" } as never;
    const s = m.est.suggestSlot(step, [lecture], NOW, TZ, ECFG)!;
    expect(s.now).toBe(true);
    expect(s.label).toBe("You have 80 min before Databases lecture. This fits.");
    const tight = { title: "Seminar", starts_at: "2026-12-17T09:40:00Z", ends_at: "2026-12-17T10:30:00Z" };
    const later = m.est.suggestSlot(step, [tight], NOW, TZ, ECFG)!;
    expect(later.now).toBe(false);
    expect(later.label).toBe("Fits at 10:40am, after Seminar");
    const allDay = { title: "Exams", starts_at: "2026-12-17T09:00:00Z", ends_at: "2026-12-17T21:00:00Z" };
    expect(m.est.suggestSlot(step, [allDay], NOW, TZ, ECFG)).toBeNull();
  });
});

describe("engine", () => {
  it("keeps progress when the brief changes, and nothing changes for a new due date alone", () => {
    const { store, engine } = setup(fakeLlm(), false);
    const id = store.upsertTask({ title: "ECS401: Coursework 1", due_at: "2026-12-30T17:00:00Z", source: "moodle", source_ref: "moodle:1", details: BRIEF });
    let t = store.getTask(id)!;
    const b1 = engine.ensure(t);
    engine.stepDone(t, 1);
    store.upsertTask({ title: "ECS401: Coursework 1", due_at: "2026-12-31T17:00:00Z", source: "moodle", source_ref: "moodle:1" });
    t = store.getTask(id)!;
    expect(t.details).toBe(BRIEF); // a re-sync without the brief keeps it
    const b2 = engine.ensure(t);
    expect(b2.content_hash).toBe(b1.content_hash);
    expect(b2.steps[0].done_at).not.toBeNull();
    store.upsertTask({ title: "ECS401: Coursework 1", due_at: "2026-12-31T17:00:00Z", source: "moodle", source_ref: "moodle:1", details: BRIEF + " Include a diagram." });
    const b3 = engine.ensure(store.getTask(id)!);
    expect(b3.content_hash).not.toBe(b1.content_hash);
    expect(b3.steps[0].done_at).not.toBeNull(); // carried by key
  });

  it("adding the details column twice is harmless", () => {
    const { store } = setup();
    m.db.ensureColumn(store.db, "tasks", "details", "TEXT");
    m.db.ensureColumn(store.db, "tasks", "details", "TEXT");
    expect((store.db.pragma("table_info(tasks)") as Array<{ name: string }>).filter((c) => c.name === "details")).toHaveLength(1);
  });

  it("personalises from the brief, keeping only grounded text", async () => {
    const llm = fakeLlm(() => ({
      steps: [
        { n: 1, text: "Open the ECS401 brief and highlight the 2,000 word limit", done_when: "Limit highlighted", minutes: 9 },
        { n: 3, text: "Find 3 papers on database normalisation from the reading list", done_when: "3 links pasted", minutes: 40 },
        { n: 4, text: "Write an outline of 5,000 words", done_when: "Outline done", minutes: 15 },
        { n: 99, text: "Ghost step that does not exist", done_when: "never", minutes: 5 },
      ],
      materials: ["Turnitin on QMplus", "Smith 2019 textbook"],
      done_criteria: ["Harvard referencing used"],
      vague: false,
    }));
    const { store, engine } = setup(llm);
    const id = store.upsertTask({ title: "ECS401: Coursework 1", due_at: "2026-12-30T17:00:00Z", source: "moodle", source_ref: "m:1", details: BRIEF });
    expect(engine.ensure(store.getTask(id)!).model_status).toBe("pending");
    const r = await engine.tick();
    expect(r.personalised).toBe(id);
    expect(llm.calls[0].opts).toMatchObject({ priority: "background" });
    const b = engine.rows.get(id)!;
    expect(b.model_status).toBe("done");
    expect(b.steps[0].text).toBe("Open the ECS401 brief and highlight the 2,000 word limit");
    expect(b.steps[0].minutes).toBe(2); // the starter stays tiny
    expect(b.steps[2].minutes).toBe(25); // clamped
    expect(b.steps[3].text).not.toContain("5,000"); // invented number rejected
    expect(b.materials).toContain("Turnitin on QMplus");
    expect(b.materials).not.toContain("Smith 2019 textbook");
    expect(b.source).toBe("model");
  });

  it("falls back to the template when the model fails twice", async () => {
    const llm = fakeLlm(() => new Error("ollama down"));
    const { store, engine, setNow } = setup(llm);
    const id = store.upsertTask({ title: "Coursework", due_at: "2026-12-30T17:00:00Z", source: "moodle", source_ref: "m:1", details: BRIEF });
    await engine.tick();
    setNow(new Date(NOW.getTime() + 2 * 3600_000));
    await engine.tick();
    const b = engine.rows.get(id)!;
    expect(b.model_status).toBe("failed");
    expect(b.source).toBe("template");
    expect(b.steps.length).toBeGreaterThan(5);
    // A new brief tries again.
    store.upsertTask({ title: "Coursework", due_at: "2026-12-30T17:00:00Z", source: "moodle", source_ref: "m:1", details: BRIEF + " New rubric." });
    expect(engine.ensure(store.getTask(id)!).model_status).toBe("pending");
  });

  it("stays light: one call per tick, a cap per hour, none without a brief", async () => {
    const llm = fakeLlm(() => null);
    const { store, engine } = setup(llm);
    store.upsertTask({ title: "Tidy desk", due_at: null, source: "manual", source_ref: null });
    for (let i = 0; i < 8; i++) store.upsertTask({ title: `CW ${i}`, due_at: "2026-12-30T17:00:00Z", source: "moodle", source_ref: `m:${i}`, details: BRIEF });
    await engine.tick();
    expect(llm.calls).toHaveLength(1);
    for (let i = 0; i < 10; i++) await engine.tick();
    expect(llm.calls).toHaveLength(6);
    expect(engine.gate().why).toBe("hourly limit");
  });

  it("requestBreakdown makes steps now and puts the task first", async () => {
    m.idx.setActiveEngine(null);
    expect(m.idx.requestBreakdown(1)).toBe(false);
    const { store, engine } = setup();
    m.idx.setActiveEngine(engine);
    const a = store.upsertTask({ title: "CW A", due_at: "2026-12-20T17:00:00Z", source: "moodle", source_ref: "a", details: BRIEF });
    const b = store.upsertTask({ title: "CW B", due_at: "2026-12-29T17:00:00Z", source: "moodle", source_ref: "b", details: BRIEF });
    expect(m.idx.requestBreakdown(b)).toBe(true);
    expect(engine.rows.get(b)!.requested_at).not.toBeNull();
    engine.ensure(store.getTask(a)!);
    expect(engine.rows.pending("2000-01-01")[0]).toBe(b);
    expect(m.idx.requestBreakdown(999)).toBe(false);
    m.idx.setActiveEngine(null);
  });
});

describe("past appointments", () => {
  it("close themselves after their time, and never take the focus", async () => {
    const { app, store, breakdowns } = m.server.buildServer(m.db.openDb(":memory:"), fakeLlm(), { now: () => NOW });
    const past = store.upsertTask({ title: "Attend Advisor Session for EMS516U", due_at: "2026-12-14T10:00:00Z", source: "moodle", source_ref: "a1" });
    const soon = store.upsertTask({ title: "Attend Advisor Session for EMS516U", due_at: "2026-12-17T09:00:00Z", source: "moodle", source_ref: "a2" }); // 30 min ago: still in grace
    const cw = store.upsertTask({ title: "Lab sheet 6", due_at: "2026-12-19T17:00:00Z", source: "moodle", source_ref: "l6" });
    const book = store.upsertTask({ title: "Book advisor appointment", due_at: "2026-12-10T10:00:00Z", source: "gmail", source_ref: "b1" });
    const today = (await app.inject({ method: "GET", url: "/today", headers: auth })).json();
    expect(today.focus.id).not.toBe(past);
    await breakdowns.tick();
    expect(store.getTask(past)!.status).toBe("done");
    expect(store.getTask(soon)!.status).toBe("open");
    expect(store.getTask(cw)!.status).toBe("open");
    expect(store.getTask(book)!.status).toBe("open");
  });
});

describe("focus priority", () => {
  it("puts a heavy piece due tomorrow ahead of late low-weight work", async () => {
    const now = new Date("2026-12-17T07:00:00Z");
    const { app, store } = m.server.buildServer(m.db.openDb(":memory:"), fakeLlm(), { now: () => now });
    store.upsertTask({ title: "Submit mySkills Task 3 for ECS533U (3%)", due_at: "2026-12-14T10:00:00Z", source: "moodle", source_ref: "s3" });
    const lab = store.upsertTask({ title: "EMS515U Python lab report", due_at: "2026-12-11T23:59:00Z", source: "moodle", source_ref: "py", details: "Lab report worth 40% of the module." });
    const servo = store.upsertTask({ title: "EMS512U Servo drive circuit (40%)", due_at: "2026-12-18T23:59:00Z", source: "moodle", source_ref: "sv" });
    const pr = await import("../src/breakdown/priority.js");
    expect(pr.weightOf(store.getTask(lab)!)).toBe(40);
    const today = (await app.inject({ method: "GET", url: "/today", headers: auth })).json();
    expect(today.focus.id).toBe(servo);
    // With the servo done, the 40% lab report (6 days late) beats the 3% item.
    store.setTaskStatus(servo, "done");
    expect((await app.inject({ method: "GET", url: "/today", headers: auth })).json().focus.id).toBe(lab);
  });
});

describe("plan prompt", () => {
  it("includes each task's next step", () => {
    const p = m.plan.buildPlanPrompt({
      now: NOW.toISOString(),
      timezone: TZ,
      tasks: [{ ...task({ id: 4, title: "Lab sheet 6" }), resume: null, next_step: { text: "Do the question that looks easiest", minutes: 20, index: 3, total: 9 } }],
      recentActivity: [],
    });
    expect(p).toContain("next step (3 of 9, ~20 min): Do the question that looks easiest");
    const w = m.plan.buildPlanPrompt({ now: NOW.toISOString(), timezone: TZ, tasks: [{ ...task({ title: "Servo circuit (40%)", due_at: "2026-12-18T23:59:00Z" }), resume: null }], recentActivity: [] });
    expect(w).toContain("worth 40%");
  });
});

describe("routes", () => {
  it("done, undo, split, stuck and the Now screen", async () => {
    const { app, store } = m.server.buildServer(m.db.openDb(":memory:"), fakeLlm(), { now: () => NOW });
    const id = store.upsertTask({ title: "ECS401: Coursework 1", due_at: "2026-12-30T17:00:00Z", source: "moodle", source_ref: "m:1", details: BRIEF });
    const get = async () => (await app.inject({ method: "GET", url: `/tasks/${id}/breakdown`, headers: auth })).json();

    expect((await app.inject({ method: "GET", url: `/tasks/${id}/breakdown` })).statusCode).toBe(401);
    const v0 = await get();
    expect(v0).toMatchObject({ step_index: 1, steps_done: 0, type: "essay" });
    expect(v0.step.starter).toBe(true);
    expect(v0.start_by.label).toMatch(/^Start by /);

    const v1 = (await app.inject({ method: "POST", url: `/tasks/${id}/steps/1/done`, headers: auth, payload: { rev: v0.rev } })).json();
    expect(v1).toMatchObject({ step_index: 2, steps_done: 1 });
    expect(store.latestResumePoint(id)).toMatchObject({ progress: `1 of ${v1.steps_total} steps` });
    // A stale tap (old rev) is refused rather than ticking the wrong step.
    expect((await app.inject({ method: "POST", url: `/tasks/${id}/steps/2/done`, headers: auth, payload: { rev: v0.rev } })).statusCode).toBe(409);
    expect((await app.inject({ method: "POST", url: `/tasks/${id}/steps/99/done`, headers: auth, payload: {} })).statusCode).toBe(404);
    expect((await app.inject({ method: "POST", url: `/tasks/999/steps/1/done`, headers: auth, payload: {} })).statusCode).toBe(404);

    const v2 = (await app.inject({ method: "DELETE", url: `/tasks/${id}/steps/1/done`, headers: auth })).json();
    expect(v2.steps_done).toBe(0);
    expect(store.latestResumePoint(id)).toBeNull();

    // Too big: the sources step splits into three without the model; undo restores it.
    const n = v2.steps.findIndex((s: { key: string }) => s.key === "essay.sources") + 1;
    const v3 = (await app.inject({ method: "POST", url: `/tasks/${id}/steps/${n}/split`, headers: auth, payload: {} })).json();
    expect(v3.steps_total).toBe(v2.steps_total + 2);
    expect(v3.steps[n - 1].text).toBe("Open the module reading list and pick one source that fits the question");
    const v4 = (await app.inject({ method: "POST", url: `/tasks/${id}/breakdown/undo`, headers: auth })).json();
    expect(v4.steps_total).toBe(v2.steps_total);

    // Stuck: an even smaller start goes first; the fourth time suggests asking someone.
    let v5;
    for (let i = 0; i < 4; i++) v5 = (await app.inject({ method: "POST", url: `/tasks/${id}/stuck`, headers: auth })).json();
    expect(v5.step.from).toBe("stuck");
    expect(v5.hint).toBe("ask");

    const today = (await app.inject({ method: "GET", url: "/today", headers: auth })).json();
    expect(today.focus.id).toBe(id);
    expect(today.focus.breakdown.step.from).toBe("stuck");
    expect(today.focus.breakdown.steps_total).toBeGreaterThan(5);
  });
});
