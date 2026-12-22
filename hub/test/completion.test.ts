import { beforeAll, describe, expect, it } from "vitest";
import type { Llm } from "../src/agent/llm.js";

process.env.HUB_TOKEN = "test-token";
process.env.TZ_NAME = "Europe/London";

let openDb: typeof import("../src/db.js").openDb;
let Alerts: typeof import("../src/sync/alerts.js").Alerts;
let C: typeof import("../src/completion/store.js");
let fulfilSent: typeof import("../src/completion/sent.js").fulfilSent;
let detectCompletion: typeof import("../src/completion/detect.js").detectCompletion;
let hygiene: typeof import("../src/tasks/hygiene.js");
let applyFound: typeof import("../src/sites/apply.js").applyFound;
let buildServer: typeof import("../src/server.js").buildServer;

beforeAll(async () => {
  ({ openDb } = await import("../src/db.js"));
  ({ Alerts } = await import("../src/sync/alerts.js"));
  C = await import("../src/completion/store.js");
  ({ fulfilSent } = await import("../src/completion/sent.js"));
  ({ detectCompletion } = await import("../src/completion/detect.js"));
  hygiene = await import("../src/tasks/hygiene.js");
  ({ applyFound } = await import("../src/sites/apply.js"));
  ({ buildServer } = await import("../src/server.js"));
});

const NOW = new Date("2026-12-18T11:00:00Z");
const fakeLlm: Llm = { name: "fake", triage: async () => null, plan: async () => "", json: async () => null };

function make() {
  const store = openDb(":memory:");
  const notes: string[] = [];
  const alerts = new Alerts(store, async (t) => void notes.push(t), () => "Europe/London", () => NOW);
  return { store, alerts, notes };
}

describe("detecting completion", () => {
  it("reads hand-ins, payments and bookings, and ignores reminders", () => {
    expect(detectCompletion("Submission status: Submitted for grading")?.kind).toBe("submitted");
    expect(detectCompletion("Thank you for your payment of £45.00")?.kind).toBe("paid");
    expect(detectCompletion("Your booking is confirmed for Friday")?.kind).toBe("booked");
    expect(detectCompletion("Payment reminder: your fee is overdue")).toBeNull();
    expect(detectCompletion("No submission yet")).toBeNull();
  });
});

describe("closing with evidence", () => {
  it("closes, keeps the proof, logs it in Done, and undo sticks through the hourly clean-up", () => {
    const { store } = make();
    const id = store.upsertTask({ title: "Submit mySkills Task 3", due_at: null, source: "mac.screen", source_ref: "s1", notes: null });
    // Screen evidence closes it through the usual clean-up path.
    expect(hygiene.closeOnEvidence(store, "mySkills Task 3", "mySkills Task 3 Submission status: Submitted for grading", NOW)).toBe(id);
    expect(store.getTask(id)!.status).toBe("done");
    const { done } = C.listCompletions(store, "2026-12-01T00:00:00Z");
    expect(done).toHaveLength(1);
    expect(done[0].quote).toMatch(/Submitted for grading/);
    expect(store.db.prepare(`SELECT COUNT(*) AS n FROM done_log WHERE task_id=?`).get(id)).toEqual({ n: 1 });

    expect(C.undoEvidence(store, done[0].id, NOW)).toBe(true);
    expect(store.getTask(id)!.status).toBe("open");
    expect(store.getTask(id)!.notes ?? "").not.toMatch(/\[auto\] Done/);
    expect(store.db.prepare(`SELECT COUNT(*) AS n FROM done_log WHERE task_id=?`).get(id)).toEqual({ n: 0 });
    // The same words, and the hourly clean-up, never close it again.
    hygiene.closeOnEvidence(store, "mySkills Task 3", "mySkills Task 3 Submission status: Submitted for grading", NOW);
    hygiene.cleanup(store, NOW);
    expect(store.getTask(id)!.status).toBe("open");
  });

  it("a QMplus submission is recorded with a link", () => {
    const { store, alerts } = make();
    const ctx = { store, alerts, now: () => NOW, log: { info() {}, warn() {} } };
    const item = { ref: "assign:9", kind: "assignment" as const, title: "Lab report", course: "EMS515U", due_at: "2026-12-20T12:00:00Z", url: "https://qmplus.qmul.ac.uk/mod/assign/view.php?id=9", details: null, done: false, task: true };
    applyFound(ctx, "moodle", "QMplus", [item]);
    applyFound(ctx, "moodle", "QMplus", [{ ...item, done: true }]);
    const t = store.taskByRef("moodle:assign:9")!;
    expect(t.status).toBe("done");
    const ev = C.evidenceFor(store, t.id)!;
    expect(ev.source).toBe("moodle");
    expect(ev.url).toMatch(/qmplus/);
  });

  it("unsure evidence asks once, within the budget, and 'yes' closes", () => {
    const { store, alerts } = make();
    const id = store.upsertTask({ title: "Pay library fine", due_at: null, source: "gmail", source_ref: "g1", notes: null });
    expect(C.propose(store, alerts, { task_id: id, source: "gmail.receipt", kind: "paid", quote: "Payment received", ref: "m1", confidence: 0.7 }, NOW, { tz: "Europe/London" })).toBe("asked");
    // A second sign for the same task doesn't ask again.
    expect(C.propose(store, alerts, { task_id: id, source: "web", kind: "paid", quote: "Paid", ref: "p1", confidence: 0.7 }, NOW, { tz: "Europe/London" })).toBe("noted");
    expect(store.listAlerts(true, 10).filter((a) => a.kind === "done-check")).toHaveLength(1);
    const q = C.listCompletions(store, "2026-12-01T00:00:00Z").check[0];
    expect(C.answer(store, q.id, true, NOW)).toBe(true);
    expect(store.getTask(id)!.status).toBe("done");
  });

  it("'not yet' keeps it open and stops automatic closes", () => {
    const { store, alerts } = make();
    const id = store.upsertTask({ title: "Book GP appointment", due_at: null, source: "gmail", source_ref: "g2", notes: null });
    C.propose(store, alerts, { task_id: id, source: "gmail.receipt", kind: "booked", ref: "m2", confidence: 0.7 }, NOW);
    const q = C.listCompletions(store, "2026-12-01T00:00:00Z").check[0];
    C.answer(store, q.id, false, NOW);
    expect(C.propose(store, alerts, { task_id: id, source: "web", kind: "booked", ref: "p2", confidence: 0.99 }, NOW)).not.toBe("closed");
    expect(store.getTask(id)!.status).toBe("open");
  });

  it("evidence rows follow a task merge", () => {
    const { store } = make();
    const a = store.upsertTask({ title: "Send Sam the slides", due_at: null, source: "mac.screen", source_ref: "a", notes: null });
    const b = store.upsertTask({ title: "Send slides to Sam", due_at: null, source: "gmail", source_ref: "b", notes: null });
    C.noteEvidence(store, { task_id: a, source: "screen", kind: "sent", ref: "x", confidence: 0.4 }, NOW);
    hygiene.moveTaskReferences(store, a, b);
    expect(store.db.prepare(`SELECT task_id FROM completion_evidence`).get()).toEqual({ task_id: b });
  });
});

describe("sent messages fulfil promises", () => {
  it("an email to the right person with the promised file closes the task and its commitment", () => {
    const { store, alerts } = make();
    const id = store.upsertTask({ title: "Send Sam the lab slides", due_at: null, source: "mac.speech", source_ref: "sp1", notes: null });
    store.memory.addCommitment({ text: "Send Sam the lab slides", direction: "promised", who: "Sam", source: "speech", said_at: "2026-12-17T10:00:00Z", task_id: id });
    fulfilSent(store, alerts, { source: "gmail.sent", ref: "gmail:1", to: ["Sam Lee <sam.lee@qmul.ac.uk>"], subject: "Slides", attachments: ["Lab slides week 10.pdf"], at: NOW.toISOString() }, NOW);
    expect(store.getTask(id)!.status).toBe("done");
    expect(store.memory.commitments({ status: "open" })).toHaveLength(0);
    // Undo brings the promise back too.
    C.undoTaskClose(store, id, NOW);
    expect(store.memory.commitments({ status: "open" })).toHaveLength(1);
  });

  it("a reply in the same Gmail thread closes the reply task", () => {
    const { store, alerts } = make();
    const id = store.upsertTask({ title: "Reply to Dr Patel about the extension", due_at: null, source: "gmail", source_ref: "gmail:abc:0", url: "https://mail.google.com/mail/u/0/#all/T123", notes: null });
    fulfilSent(store, alerts, { source: "gmail.sent", ref: "gmail:2", to: ["office@qmul.ac.uk"], subject: "Re: extension", threadId: "T123", at: NOW.toISOString() }, NOW);
    expect(store.getTask(id)!.status).toBe("done");
  });

  it("a message to the right person about something else only asks", () => {
    const { store, alerts } = make();
    const id = store.upsertTask({ title: "Send Jo the rent money", due_at: null, source: "whatsapp", source_ref: "w1", notes: null });
    fulfilSent(store, alerts, { source: "whatsapp.sent", ref: "wa:1", to: ["Jo"], text: "see you at 7", at: NOW.toISOString() }, NOW);
    expect(store.getTask(id)!.status).toBe("open");
    expect(C.listCompletions(store, "2026-12-01T00:00:00Z").check).toHaveLength(1);
  });
});

describe("completion routes", () => {
  it("lists, answers and undoes; reopening an auto-closed task records the undo", async () => {
    const { app, store } = buildServer(openDb(":memory:"), fakeLlm, { now: () => NOW });
    const id = store.upsertTask({ title: "Pay hall fees", due_at: null, source: "gmail", source_ref: "g9", notes: null });
    C.closeWithEvidence(store, { task_id: id, source: "gmail.receipt", kind: "paid", quote: "Thank you for your payment", ref: "m9", confidence: 0.95 }, NOW);
    const auth = { authorization: "Bearer test-token" };
    const list = await app.inject({ method: "GET", url: "/completions", headers: auth });
    expect(list.json().done[0].title).toBe("Pay hall fees");
    const re = await app.inject({ method: "POST", url: `/tasks/${id}/reopen`, headers: auth });
    expect(re.statusCode).toBe(200);
    expect(C.isVetoed(store, id)).toBe(true);
    const today = await app.inject({ method: "GET", url: "/today", headers: auth });
    expect(Array.isArray(today.json().done_checks)).toBe(true);
    await app.close();
  });
});
