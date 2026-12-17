import { describe, expect, it } from "vitest";
import { openDb, type Store } from "../src/db.js";
import { applyTriage } from "../src/agent/apply-triage.js";
import { compare, detectSubmission, features, isEphemeral, isNoise, pickDue, sanitizeDue } from "../src/tasks/match.js";
import { cleanup, closeOnEvidence, expire, keepTask, mergeTasks, moveTaskReferences, scanEvidence, undoMerge } from "../src/tasks/hygiene.js";

const NOW = new Date("2026-12-17T07:00:00Z");
const screen = (title: string, due_at: string | null = null, notes: string | null = null) => ({ title, source: "mac.screen", due_at, notes });
const same = (a: string, b: string, da: string | null = null, db: string | null = null) => compare(screen(a, da), screen(b, db)).match;

describe("matching titles", () => {
  it("reads course, SEQ, numbered parts and weight", () => {
    const f = features(screen("Submit SEQ 002_CWK_Coursework on Section 3 and 4 (47%) for ECS533U"));
    expect(f.seq).toBe(2);
    expect([...f.courses]).toEqual(["ECS533U"]);
    expect(f.numbered.get("section")).toBe("3,4");
    expect(f.weight).toBe(47);
    expect(features(screen("Submit SEQ001 Python report")).seq).toBe(1);
  });

  it("merges the real duplicates", () => {
    const seq1 = "Submit SEQ001 - CWK - Python-based individual laboratory report (40%)";
    expect(same(seq1, "Submit: SEQ001 - CWK - Python-based individual laboratory report (40%)")).toBe(true);
    expect(same(seq1, "Submit SEQ001 Python report")).toBe(true);
    expect(same(seq1, "Submit Python-based individual laboratory report (SEQ001) for EMS515U Introduction to Spacecraft Dynamics")).toBe(true);
    expect(same("Submit mySkills Task 3 for ECS533U", "Submit mySkills Task 3 - Submission Link (3%)", "2026-12-14T23:59:00Z", "2026-12-17T23:59:00Z")).toBe(true);
    expect(same("Submit mySkills Task 3 for ECS533U", "Verify file format and upload mySkills Task 3")).toBe(true);
    expect(same("Submit mySkills Task 3 for ECS533U", "Submit mySkills - Internships and Industrial Placements Task 3")).toBe(true);
    expect(
      same(
        "Submit SEQ 002_CWK_Coursework on Section 3 and 4 (47%) for ECS533U Introduction to Artificial Intelligence",
        "Submit: SEQ 002_CWK_Coursework on Section 3 and 4 (47%)",
        "2026-12-15T11:59:00Z",
        "2026-12-17T23:59:00Z",
      ),
    ).toBe(true);
    expect(
      same(
        "Complete Caterpillar Engineering - 12 Month Placement Scheme Application (Step 1: Create Account)",
        "Complete Caterpillar Engineering - 12 Month Placement Scheme Application (Step 5 of 7)",
      ),
    ).toBe(true);
    expect(same("Review EMS512U Lab-Student Pack 2026-27.pdf", "Review EMS512U Lab-Student Pack 2026-27")).toBe(true);
    expect(same("Enter Handshake Learn challenge", "Enter: Handshake Learn challenge", "2026-12-18T23:59:00Z", "2026-12-18T23:59:00Z")).toBe(true);
  });

  it("keeps different work apart", () => {
    expect(same("Submit SEQ001 report for ECS533U", "Submit SEQ001 report for EMS512U")).toBe(false);
    expect(same("Submit SEQ001 - CWK (40%)", "Submit SEQ 002_CWK_Coursework (47%)")).toBe(false);
    expect(same("Submit mySkills Task 3", "Submit mySkills Task 2")).toBe(false);
    expect(
      same("EMS512U Instrumentation and Control – Group Coursework Report: Session 1", "EMS512U Instrumentation and Control – Group Coursework Report: Session 2"),
    ).toBe(false);
    expect(same("Submit Coursework on Section 1 and 2 (50%)", "Submit Coursework on Section 3 and 4 (47%)")).toBe(false);
    expect(same("Complete Caterpillar Engineering Application", "Complete Siemens Hardware Engineering Intern application")).toBe(false);
    expect(same("Email Sam the lab slides", "Email Tom the lab slides")).toBe(false);
    expect(same("Pay rent", "Pay rent", "2026-12-01T00:00:00Z", "2027-01-01T00:00:00Z")).toBe(false);
    // Moodle never merges with Moodle by wording; that is the site reader's job.
    expect(compare({ title: "A report", source: "moodle" }, { title: "A report", source: "moodle" }).match).toBe(false);
  });

  it("matches a screen copy to the QMplus task", () => {
    const moodle = { title: "EMS515U 2026/27: SEQ001 - CWK - Python-based individual laboratory report (40%) - Due 11/12/2026 23:59", source: "moodle" };
    expect(compare(screen("Submit SEQ001 Python report"), moodle)).toMatchObject({ match: true, strength: "strong" });
  });
});

describe("dates and kinds", () => {
  it("fixes a wrong year and drops absurd dates", () => {
    expect(sanitizeDue("2025-12-11T23:59:00Z", NOW)).toBe("2026-12-11T23:59:00.000Z");
    expect(sanitizeDue("2025-12-11T23:59:00Z", NOW, "due 11 Dec 2025")).toBe("2025-12-11T23:59:00.000Z");
    expect(sanitizeDue("2030-01-01T00:00:00Z", NOW)).toBeNull();
  });

  it("never moves a QMplus date; prefers the earliest future date between equals", () => {
    expect(pickDue("2026-12-18T23:59:00Z", "moodle", "2026-12-15T00:00:00Z", "mac.screen", NOW)).toBe("2026-12-18T23:59:00Z");
    expect(pickDue("2026-12-20T00:00:00Z", "mac.screen", "2026-12-19T00:00:00Z", "mac.screen", NOW)).toBe("2026-12-19T00:00:00Z");
    expect(pickDue("2026-12-19T00:00:00Z", "mac.screen", "2026-12-20T00:00:00Z", "gmail", NOW)).toBe("2026-12-20T00:00:00Z");
    expect(pickDue(null, "mac.screen", "2026-12-20T00:00:00Z", "mac.screen", NOW)).toBe("2026-12-20T00:00:00Z");
  });

  it("spots submissions, one-offs and screen noise", () => {
    expect(detectSubmission("Submission status Submitted for grading")).toBeTruthy();
    expect(detectSubmission("Assignment was submitted 29 secs late")).toBeTruthy();
    expect(detectSubmission("Submission status: Draft (not submitted)")).toBeNull();
    expect(isEphemeral(screen("Check in for flight OZ 522 in the Asiana app"))).toBe(true);
    expect(isEphemeral(screen("Authorize GitHub token (Code: FAE8-C8B2)"))).toBe(true);
    expect(isEphemeral(screen("Submit SEQ001 Python report"))).toBe(false);
    expect(isNoise(screen("ECS533U notebook marking", null, "ECS533U notebook marking"))).toBe(true);
    expect(isNoise(screen("Reply to Sam", null, "Sam: can you send it?"))).toBe(false);
  });
});

const tri = (title: string, due_at: string | null = null, evidence = "e") => ({
  reason: "r",
  category: "can_wait" as const,
  tasks: [{ title, due_at, evidence }],
});
const open = (s: Store) => s.openTasks().map((t) => t.title);

describe("at triage time", () => {
  it("eleven wordings of one assignment become one task", () => {
    const store = openDb(":memory:");
    const titles = [
      "Submit SEQ001 - CWK - Python-based individual laboratory report (40%)",
      "Submit: SEQ001 - CWK - Python-based individual laboratory report (40%)",
      "Submit SEQ001 Python report",
      "Submit SEQ001 - CWK - Python-based individual laboratory report",
      "Submit SEQ001 - CWK - Python-based individual laboratory report (due Fri 11 Dec, 11:59pm)",
    ];
    const ids = titles.map((t) => applyTriage(store, tri(t, "2026-12-11T23:59:00Z"), { source: "mac.screen", now: NOW })[0]);
    expect(new Set(ids).size).toBe(1);
    expect(open(store)).toEqual([titles[0]]);
  });

  it("folds screen copies into the QMplus task without touching its title or date", () => {
    const store = openDb(":memory:");
    const id = store.upsertTask({
      title: "ECS533U 2026/27: mySkills Task 3 - Submission Link (3%)",
      due_at: "2026-12-14T23:59:00.000Z",
      source: "moodle",
      source_ref: "moodle:assign:1",
    });
    const got = applyTriage(store, tri("Submit mySkills Task 3 for ECS533U", "2026-12-14T10:00:00Z"), { source: "mac.screen", now: NOW });
    expect(got).toEqual([id]);
    expect(store.getTask(id)).toMatchObject({ title: "ECS533U 2026/27: mySkills Task 3 - Submission Link (3%)", due_at: "2026-12-14T23:59:00.000Z" });
    expect(store.openTasks()).toHaveLength(1);
  });

  it("a copy of a task already done stays done", () => {
    const store = openDb(":memory:");
    const [id] = applyTriage(store, tri("Submit SEQ 002_CWK_Coursework on Section 3 and 4 (47%) for ECS533U"), { source: "mac.screen", now: NOW });
    store.setTaskStatus(id, "done");
    applyTriage(store, tri("Submit: SEQ 002_CWK_Coursework on Section 3 and 4 (47%)", "2026-12-17T23:59:00Z"), { source: "mac.screen", now: NOW });
    expect(store.openTasks()).toHaveLength(0);
  });

  it("mail beats a screen capture and the screen copy is merged into it", () => {
    const store = openDb(":memory:");
    const [a] = applyTriage(store, tri("Complete Caterpillar online assessment", "2026-12-17T23:59:00Z"), { source: "mac.screen", now: NOW });
    const [b] = applyTriage(store, tri("Complete Caterpillar online assessment", "2026-12-17T23:59:00Z"), { source: "gmail", refBase: "gmail:m1", now: NOW });
    expect(b).not.toBe(a);
    expect(store.openTasks().map((t) => t.id)).toEqual([b]);
  });

  it("web-form questions captured together are not tasks", () => {
    const store = openDb(":memory:");
    const t = {
      reason: "r",
      category: "can_wait" as const,
      tasks: [
        { title: "State school attended", due_at: null, evidence: "What type of school did you attend?" },
        { title: "Confirm free school meals", due_at: null, evidence: "When you were at school, did you qualify for free school meals?" },
        { title: "Confirm salary", due_at: null, evidence: "Please confirm you are happy with this." },
        { title: "Reply to Jue about the arm", due_at: null, evidence: "Could you tell me exactly what you'd like me to do and by when?" },
      ],
    };
    expect(applyTriage(store, t, { source: "mac.screen", now: NOW })).toHaveLength(4);
    expect(open(store)).toEqual(["Reply to Jue about the arm"]);
  });

  it("closes a task when the model quotes real submission words, not otherwise", () => {
    const store = openDb(":memory:");
    applyTriage(store, tri("Submit mySkills Task 3 for ECS533U"), { source: "mac.screen", now: NOW });
    applyTriage(store, { ...tri("x"), tasks: [], completed: [{ title: "mySkills Task 3", evidence: "I think it's done" }] }, { source: "mac.screen", now: NOW });
    expect(store.openTasks()).toHaveLength(1);
    applyTriage(store, { ...tri("x"), tasks: [], completed: [{ title: "mySkills Task 3", evidence: "Submission status: Submitted for grading" }] }, { source: "mac.screen", now: NOW });
    expect(store.openTasks()).toHaveLength(0);
  });
});

function seed(store: Store, rows: Array<[string, string, string | null, string?, string?]>) {
  return rows.map(([title, source, due, notes, created]) => {
    const id = store.upsertTask({ title, due_at: due, source, source_ref: `${source}:${title}:${Math.random()}`, notes: notes ?? null });
    if (created) store.db.prepare(`UPDATE tasks SET created_at=?, updated_at=? WHERE id=?`).run(created, created, id);
    return id;
  });
}

describe("one-off clean-up of what is already there", () => {
  it("merges duplicates, closes submitted work, drops noise and past one-offs, and is idempotent", () => {
    const store = openDb(":memory:");
    const t = "2026-12-16T10:00:00.000Z";
    const [moodle] = seed(store, [
      ["EMS515U 2026/27: SEQ001 - CWK - Python-based individual laboratory report (40%) - Due 11/12/2026 23:59", "moodle", "2026-12-11T23:59:00.000Z"],
    ]);
    seed(store, [
      ["Submit SEQ001 - CWK - Python-based individual laboratory report (40%)", "mac.screen", "2026-12-11T23:59:00Z", "Overdue", t],
      ["Submit SEQ001 Python report", "mac.screen", "2026-12-11T23:59:59.999Z", "due Dec 11", t],
      ["Submit SEQ001 - CWK - Python-based individual laboratory report", "mac.screen", "2025-12-11T23:59:00Z", "due Fri 11 Dec", t],
      ["Submit SEQ 002_CWK_Coursework on Section 3 and 4 (47%) for ECS533U", "mac.screen", "2026-12-15T11:59:00.000Z", "x", t],
      ["Review submission penalty for ECS533U SEQ 002_CWK_Coursework", "mac.screen", "2026-12-13T22:02:31.000Z", "Assignment was submitted 29 secs late", t],
      ["Submit: SEQ 002_CWK_Coursework on Section 3 and 4 (47%)", "mac.screen", "2026-12-17T23:59:00.000Z", "y", t],
      ["Check in for flight OZ 522 in the Asiana app", "mac.screen", "2026-12-14T15:40:00.000Z", "check in tonight", t],
      ["ECS533U notebook marking", "mac.screen", null, "ECS533U notebook marking", t],
      ["Confirm acceptance of salary", "mac.screen", null, "Please confirm you are happy with this.", "2026-12-14T10:00:00.000Z"],
      ["State school attended", "mac.screen", null, "What type of school did you attend?", "2026-12-14T10:01:00.000Z"],
      ["State main household earner's occupation", "mac.screen", null, "What was the occupation of your main household earner?", "2026-12-14T10:02:00.000Z"],
      ["Session 1 notes for EMS512U report: Session 1", "mac.screen", null, "Session 1 Tue 24 Nov", t],
      ["Session 2 notes for EMS512U report: Session 2", "mac.screen", null, "Session 2 Thu 26 Nov", t],
      ["Reply to Jue about the arm deadline", "mac.screen", null, "Could you tell me exactly what you'd like me to do and by when?", t],
    ]);
    const dry = cleanup(store, NOW, { dry: true });
    expect(dry.merged).toBeGreaterThan(0);
    expect(store.openTasks()).toHaveLength(15); // nothing changed

    const res = cleanup(store, NOW);
    expect(open(store).sort()).toEqual(
      [
        "EMS515U 2026/27: SEQ001 - CWK - Python-based individual laboratory report (40%) - Due 11/12/2026 23:59",
        "Reply to Jue about the arm deadline",
        "Review submission penalty for ECS533U SEQ 002_CWK_Coursework", // a follow-up, kept apart
        "Session 1 notes for EMS512U report: Session 1",
        "Session 2 notes for EMS512U report: Session 2",
      ].sort(),
    );
    expect(res.clusters.find((c) => c.into === moodle)?.from).toHaveLength(3);
    expect(res.closed).toBe(1); // the SEQ 002 group: it was submitted
    expect(store.getTask(moodle)?.due_at).toBe("2026-12-11T23:59:00.000Z");
    const again = cleanup(store, NOW);
    expect(again).toMatchObject({ merged: 0, closed: 0, noise: 0 });
  });

  it("moves references from any table and can be undone", () => {
    const store = openDb(":memory:");
    store.db.exec(`CREATE TABLE x_breakdowns (task_id INTEGER PRIMARY KEY, steps TEXT)`);
    store.db.exec(`CREATE TABLE x_commitments (id INTEGER PRIMARY KEY, task_id INTEGER, status TEXT NOT NULL DEFAULT 'open', updated_at TEXT)`);
    store.db.exec(`CREATE TRIGGER x_commitments_follow_task AFTER UPDATE OF status ON tasks BEGIN
      UPDATE x_commitments SET status=NEW.status WHERE task_id=NEW.id AND status='open' AND NEW.status IN ('done','dropped'); END;`);
    const [a, b] = seed(store, [
      ["Submit mySkills Task 3 for ECS533U", "mac.screen", "2026-12-18T23:59:00Z"],
      ["Submit mySkills Task 3 - Submission Link (3%)", "mac.screen", "2026-12-18T10:00:00Z"],
    ]);
    store.addResumePoint({ task_id: b, captured_at: NOW.toISOString(), app: "Word", document: "d", location: null, progress: null, context: [], summary: "s" });
    store.db.prepare(`INSERT INTO x_breakdowns (task_id, steps) VALUES (?, 'steps')`).run(b);
    store.db.prepare(`INSERT INTO x_commitments (task_id) VALUES (?)`).run(b);
    expect(mergeTasks(store, b, a, "test", NOW)).toBe(true);
    expect(store.latestResumePoint(a)?.document).toBe("d");
    expect(store.db.prepare(`SELECT task_id FROM x_breakdowns`).get()).toEqual({ task_id: a });
    expect(store.db.prepare(`SELECT task_id, status FROM x_commitments`).get()).toEqual({ task_id: a, status: "open" });
    expect(store.getTask(a)?.due_at).toBe("2026-12-18T10:00:00Z"); // earliest future date
    const mergeId = (store.db.prepare(`SELECT id FROM task_merges`).get() as { id: number }).id;
    expect(undoMerge(store, mergeId, NOW)).toBe(true);
    expect(store.getTask(b)?.status).toBe("open");
    expect(store.latestResumePoint(b)?.document).toBe("d");
    expect(store.getTask(a)?.due_at).toBe("2026-12-18T23:59:00Z");
  });
});

describe("expiry", () => {
  it("drops past one-offs and stale screen tasks, never QMplus or overdue coursework", () => {
    const store = openDb(":memory:");
    const old = "2026-12-05T10:00:00.000Z";
    const [flight, code, stale, coursework, moodle, fresh] = seed(store, [
      ["Check in for flight OZ 522", "mac.screen", "2026-12-14T15:40:00.000Z", undefined, old],
      ["Sign in to Google account in the browser pane", "mac.screen", null, undefined, "2026-12-15T10:00:00.000Z"],
      ["Download the Zoom installer", "mac.screen", null, undefined, old],
      ["Submit SEQ001 Python report", "mac.screen", "2026-12-11T23:59:00Z", undefined, old],
      ["EMS515U: Quiz 1", "moodle", "2026-10-01T00:00:00Z", undefined, old],
      ["Reply to Sam", "mac.screen", null, undefined, "2026-12-16T10:00:00.000Z"],
    ]);
    const r = expire(store, NOW);
    expect(r.expired).toEqual([flight]);
    expect(r.stale.sort()).toEqual([code, stale].sort());
    expect(r.overdue).toEqual([coursework]);
    expect(store.openTasks().map((t) => t.id).sort()).toEqual([coursework, moodle, fresh].sort());
    // Seen again: a stale task comes back.
    applyTriage(store, tri("Download the Zoom installer"), { source: "mac.screen", now: NOW });
    expect(store.getTask(stale)?.status).toBe("open");
  });
});

describe("evidence on screen and in mail", () => {
  it("closes the one task the page shows was submitted", () => {
    const store = openDb(":memory:");
    const [a, b] = seed(store, [
      ["Submit mySkills Task 3 for ECS533U", "mac.screen", "2026-12-18T23:59:00Z"],
      ["Submit SEQ 002_CWK_Coursework on Section 3 and 4 (47%) for ECS533U", "mac.screen", "2026-12-18T23:59:00Z"],
    ]);
    store.addEvent({ source: "mac.screen", occurred_at: NOW.toISOString(), window: "ECS533U 2026/27: mySkills Task 3 - Submission Link (3%) | MyQMUL", text: "Submission status Draft (not submitted)" });
    expect(scanEvidence(store, NOW)).toEqual([]);
    store.addEvent({ source: "mac.screen", occurred_at: NOW.toISOString(), window: "ECS533U 2026/27: mySkills Task 3 - Submission Link (3%) | MyQMUL", text: "Submission status Submitted for grading" });
    expect(scanEvidence(store, NOW)).toEqual([a]);
    expect(store.getTask(a)?.status).toBe("done");
    expect(store.getTask(b)?.status).toBe("open");
    expect(scanEvidence(store, NOW)).toEqual([]); // cursor moved on
  });
});

describe("other features deleting a task", () => {
  it("moveTaskReferences leaves nothing pointing at the deleted task", () => {
    const store = openDb(":memory:");
    const [a, b] = seed(store, [
      ["Submit mySkills Task 3", "moodle", "2026-12-18T23:59:00Z"],
      ["EMS512U Servo coursework", "moodle", "2026-12-19T23:59:00Z"],
    ]);
    const id = applyTriage(store, tri("Submit mySkills Task 3 - Submission Link"), { source: "mac.screen", now: NOW })[0];
    expect(id).toBe(a);
    const other = b;
    moveTaskReferences(store, id, other);
    store.db.prepare(`DELETE FROM tasks WHERE id=?`).run(id);
    expect(store.db.prepare(`SELECT COUNT(*) AS n FROM task_aliases WHERE task_id=?`).get(id)).toEqual({ n: 0 });
    expect(applyTriage(store, tri("Submit mySkills Task 3 - Submission Link"), { source: "mac.screen", now: NOW })).toEqual([other]);
  });
});

describe("merges the Mac run got wrong", () => {
  it("keeps different actions and follow-ups apart", () => {
    const s = (a: string, b: string, sb = "mac.screen") =>
      compare({ title: a, source: "mac.screen" }, { title: b, source: sb }).match;
    expect(s("Write Report: Working Principle of the Overall System for EMS512U", "Review EMS512U Lab-Student Pack 2026-27.pdf")).toBe(false);
    expect(s("Review 'Instrumentation and Control – Group Coursework Report..docx'", "Attend Session 1 Instrumentation and Control lab")).toBe(false);
    expect(s("Session 1: Identify required components", "Attend Session 1 EMS512U lab")).toBe(false);
    expect(s("Review submission penalty for ECS533U SEQ 002_CWK_Coursework", "ECS533U 2026/27: SEQ 002_CWK_Coursework on Section 3 and 4 (47%)", "moodle")).toBe(false);
    // Still merges what it should.
    expect(s("Submit mySkills Task 3 - Submission Link (3%)", "ECS533U 2026/27: mySkills Task 3 - Submission Link (3%)", "moodle")).toBe(true);
    expect(s("Submit Caterpillar Engineering - 12 Month Placement Scheme Application", "Complete Caterpillar Engineering - 12 Month Placement Scheme Application (Step 1: Create Account)")).toBe(true);
  });
});

describe("tasks put back by hand stay put", () => {
  it("an undone merge is not redone and a kept task does not expire", () => {
    const store = openDb(":memory:");
    const [a, b, old] = seed(store, [
      ["Verify file format and upload EMS512U Group Coursework Report", "mac.screen", "2026-12-18T23:59:00Z"],
      ["Upload EMS512U Group Coursework Report", "mac.screen", "2026-12-18T23:59:00Z"],
      ["Complete AI for Student Learning certificate", "mac.screen", "2026-12-01T23:59:00Z"],
    ]);
    const first = cleanup(store, NOW);
    expect(first.merged).toBe(1);
    const mergeId = (store.db.prepare(`SELECT id FROM task_merges`).get() as { id: number }).id;
    undoMerge(store, mergeId, NOW);
    keepTask(store, old, NOW);
    const again = cleanup(store, NOW);
    expect(again.merged).toBe(0);
    expect(store.openTasks().map((t) => t.id).sort()).toEqual([a, b, old].sort());
  });
});

describe("a hand-in receipt closes the checklist leftovers", () => {
  it("closes every task naming the submitted file", () => {
    const store = openDb(":memory:");
    const [a, b, c, other] = seed(store, [
      ["Verify and submit 'Level 5 - Task 3' form", "mac.screen", "2026-12-14T23:59:54Z"],
      ["Review and verify 'Level 5 - Task 3' form details before submission", "mac.screen", "2026-12-14T15:59:59Z"],
      ["Review and verify Level 5 - Task 3 - Seungho Shin.docx", "mac.screen", "2026-12-14T23:59:54Z"],
      ["Submit Level 5 - Task 4 form", "mac.screen", "2026-12-20T23:59:54Z"],
    ]);
    closeOnEvidence(
      store,
      "Turnitin receipt",
      "Dear Seungho Shin, You have successfully submitted the file Level 5 - Task 3 - Seungho Shin.docx to the assignment mySkills Task 3 - Submission Link (3%) in the class ECS533U",
      NOW,
    );
    expect([a, b, c].map((id) => store.getTask(id)?.status)).toEqual(["done", "done", "done"]);
    expect(store.getTask(other)?.status).toBe("open");
  });
});
