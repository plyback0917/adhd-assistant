import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { openDb, type Store } from "../src/db.js";
import { Alerts, noNotifier } from "../src/sync/alerts.js";
import { MoodleToken } from "../src/sites/moodle/token.js";
import { MoodleClient, READ_ONLY } from "../src/sites/moodle/client.js";
import { moodleReader } from "../src/sites/moodle/reader.js";
import { siteConnector } from "../src/sites/index.js";
import { syncMoodle } from "../src/connectors/moodle.js";
import { cap } from "../src/sites/text.js";

const SITE = "https://qmplus.example.ac.uk";
const NOW = new Date("2026-12-10T12:00:00Z");
const S = (iso: string) => Math.floor(Date.parse(iso) / 1000);

function tmpToken() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "moodle-"));
  const t = new MoodleToken(SITE, path.join(dir, "moodle-token.json"), () => NOW.getTime());
  t.save({ token: "abcdef0123456789abcdef", site: SITE, obtained_at: NOW.toISOString() });
  return t;
}

type Handler = (params: URLSearchParams) => unknown;

function fakeMoodle(overrides: Record<string, Handler> = {}) {
  const calls: string[] = [];
  const urls: string[] = [];
  let status = "new";
  let assignDue = S("2026-12-18T17:00:00Z");
  const handlers: Record<string, Handler> = {
    core_webservice_get_site_info: () => ({
      userid: 42,
      fullname: "Scott",
      functions: [...READ_ONLY].filter((f) => f !== "core_grading_get_definitions").map((name) => ({ name })),
    }),
    core_enrol_get_users_courses: () => [
      { id: 7, shortname: "ECS501", fullname: "Essays", visible: 1 },
      { id: 8, shortname: "MTH402", fullname: "Maths", visible: 1 },
      { id: 9, shortname: "OLD100", fullname: "Old", visible: 1, enddate: S("2025-01-01T00:00:00Z") },
    ],
    core_calendar_get_calendar_export_token: () => ({ token: "caltoken" }),
    core_calendar_get_action_events_by_timesort: () => ({
      events: [
        { id: 555, name: "ECS essay is due", modulename: "assign", instance: 11, timesort: assignDue, course: { id: 7, shortname: "ECS501" } },
        {
          id: 556,
          name: "Peer review should be completed",
          modulename: "workshop",
          instance: 3,
          timesort: S("2026-12-20T12:00:00Z"),
          course: { id: 8, shortname: "MTH402" },
          action: { url: `${SITE}/mod/workshop/view.php?id=99` },
        },
      ],
    }),
    mod_assign_get_assignments: () => ({
      courses: [
        {
          id: 7,
          assignments: [
            {
              id: 11,
              cmid: 101,
              course: 7,
              name: "ECS essay",
              duedate: assignDue,
              timemodified: 1,
              intro: "<p>Write a <b>2,000 word</b> essay on X.</p><ul><li>Harvard referencing</li></ul>",
              introattachments: [{ filename: "brief.pdf" }],
              configs: [
                { plugin: "file", subtype: "assignsubmission", name: "enabled", value: "1" },
                { plugin: "file", subtype: "assignsubmission", name: "filetypeslist", value: ".pdf,.docx" },
              ],
            },
            { id: 12, cmid: 102, course: 7, name: "Old essay", duedate: S("2026-01-01T00:00:00Z") },
          ],
        },
      ],
    }),
    mod_assign_get_submission_status: () => ({ lastattempt: { submission: { status }, gradingstatus: "notgraded" } }),
    mod_quiz_get_quizzes_by_courses: () => ({
      quizzes: [{ id: 21, coursemodule: 201, course: 8, name: "Week 10 quiz", timeclose: S("2026-12-15T09:00:00Z"), timelimit: 1800, attempts: 1 }],
    }),
    mod_quiz_get_user_attempts: () => ({ attempts: [] }),
    mod_forum_get_forums_by_courses: () => [
      { id: 31, course: 7, type: "news" },
      { id: 32, course: 7, type: "general" },
    ],
    mod_forum_get_forum_discussions: () => ({
      discussions: [{ id: 1, discussion: 77, name: "Room change", message: "<p>Lecture moves to Bancroft 1.13</p>", created: S("2026-12-09T10:00:00Z") }],
    }),
    message_popup_get_popup_notifications: () => ({ notifications: [] }),
    core_course_get_contents: () => [{ name: "Week 10", modules: [{ id: 301, name: "Reading list", modname: "url" }] }],
    ...overrides,
  };
  const fetchImpl = (async (url: string, init: RequestInit) => {
    urls.push(url);
    const p = new URLSearchParams(String(init.body));
    const fn = p.get("wsfunction")!;
    calls.push(fn);
    const h = handlers[fn];
    if (!h) return Response.json({ exception: "webservice_access_exception", errorcode: "accessexception", message: "no" });
    return Response.json(h(p));
  }) as unknown as typeof fetch;
  return {
    fetchImpl,
    calls,
    urls,
    setStatus: (s: string) => (status = s),
    setDue: (iso: string) => (assignDue = S(iso)),
  };
}

function setup(m = fakeMoodle()) {
  const store = openDb(":memory:");
  const alerts = new Alerts(store, noNotifier, () => "Europe/London", () => NOW);
  const token = tmpToken();
  const changed: number[] = [];
  const reader = moodleReader({ site: SITE, token, intervalMs: 3600_000, fetchImpl: m.fetchImpl, gapMs: 0, lowBattery: async () => false });
  const conn = siteConnector(reader, { onTaskChanged: (id) => changed.push(id) });
  const ctx = { store, alerts, now: () => NOW, log: { info: () => {}, warn: () => {} } };
  return { store, alerts, token, reader, conn, ctx, changed, m };
}

const titles = (store: Store) => store.openTasks().map((t) => t.title);

describe("QMplus site reader", () => {
  it("turns assignments, quizzes and other activities into tasks with briefs and links", async () => {
    const { store, conn, ctx, changed, token, m } = setup();
    await conn.poll(ctx);
    expect(titles(store)).toEqual(["MTH402: Week 10 quiz", "ECS501: ECS essay", "MTH402: Peer review"]);
    const essay = store.taskByRef("moodle:assign:11")!;
    expect(essay.url).toBe(`${SITE}/mod/assign/view.php?id=101`);
    expect(essay.details).toContain("2,000 word essay");
    expect(essay.details).toContain("• Harvard referencing");
    expect(essay.details).toContain("Files with the brief: brief.pdf");
    expect(essay.details).toContain("Upload a file (.pdf,.docx)");
    expect(store.taskByRef("moodle:quiz:21")!.details).toContain("Time limit: 30 minutes");
    // Old assignment outside the window is ignored, as is the course that ended long ago.
    expect(store.taskByRef("moodle:assign:12")).toBeNull();
    expect(changed).toHaveLength(3);
    // Calendar link derived from the API, stored with the token.
    expect(token.read()!.ical_url).toContain("authtoken=caltoken");
    // The token never appears in a URL.
    expect(m.urls.join(" ")).not.toContain("abcdef0123456789");
    // First poll: alerts are stored silently.
    expect(store.listAlerts(false).every((a) => a.notified_at === "silent")).toBe(true);
    expect(store.listAlerts(true)).toEqual([]); // already-there things don't fill the menu
    expect(store.listAlerts(false).some((a) => a.title.includes("Room change"))).toBe(true);
  });

  it("writes nothing on an unchanged second poll and stays within budget", async () => {
    const { store, conn, ctx, changed, m } = setup();
    await conn.poll(ctx);
    const first = m.calls.length;
    expect(first).toBeLessThanOrEqual(20);
    const before = store.db.prepare(`SELECT id, updated_at FROM tasks`).all();
    changed.length = 0;
    await conn.poll(ctx);
    expect(store.db.prepare(`SELECT id, updated_at FROM tasks`).all()).toEqual(before);
    expect(changed).toEqual([]);
    expect(m.calls.length - first).toBeLessThan(first); // daily and twice-daily parts are skipped
  });

  it("raises a high alert when a deadline moves, after the first poll", async () => {
    const { store, conn, ctx, changed, m } = setup();
    await conn.poll(ctx);
    m.setDue("2026-12-19T17:00:00Z");
    changed.length = 0;
    await conn.poll(ctx);
    const moved = store.listAlerts(false).find((a) => a.title.startsWith("Deadline moved"));
    expect(moved?.severity).toBe("high");
    expect(moved?.notified_at).not.toBe("silent");
    expect(changed).toEqual([store.taskByRef("moodle:assign:11")!.id]);
  });

  it("ticks off submitted work but never reopens a task Scott closed", async () => {
    const { store, conn, ctx, m } = setup();
    await conn.poll(ctx);
    const quiz = store.taskByRef("moodle:quiz:21")!;
    store.setTaskStatus(quiz.id, "done"); // Scott closed it himself
    m.setStatus("submitted");
    ctx.store.deleteState("moodle:status:11"); // force a re-check
    await conn.poll(ctx);
    expect(store.taskByRef("moodle:assign:11")!.status).toBe("done");
    await conn.poll(ctx);
    expect(store.taskByRef("moodle:quiz:21")!.status).toBe("done");
  });

  it("closes copies of submitted work picked up from the screen or mail, never manual ones", async () => {
    const { store, conn, ctx, m } = setup();
    const screen = store.upsertTask({ title: "Submit: ECS essay (40%)", due_at: null, source: "mac.screen", source_ref: "s1" });
    const other = store.upsertTask({ title: "MTH402 essay plan", due_at: null, source: "gmail", source_ref: "g1" });
    const plural = store.upsertTask({ title: "Submit ECS essays (ECS501)", due_at: null, source: "mac.screen", source_ref: "s2" });
    const mine = store.upsertTask({ title: "ECS essay", due_at: null, source: "manual", source_ref: null });
    m.setStatus("submitted");
    await conn.poll(ctx);
    expect(store.getTask(screen)!.status).toBe("done");
    expect(store.getTask(plural)!.status).toBe("done");
    expect(store.getTask(other)!.status).toBe("open");
    expect(store.getTask(mine)!.status).toBe("open");
  });

  it("merges a deadline the calendar feed already added instead of duplicating it", async () => {
    const { store, conn, ctx } = setup();
    const ics = [
      "BEGIN:VCALENDAR",
      "BEGIN:VEVENT",
      "UID:555@qmplus.example.ac.uk",
      "SUMMARY:ECS essay is due",
      "DTSTART:20261218T170000Z",
      "DTEND:20261218T170000Z",
      "CATEGORIES:ECS501",
      "END:VEVENT",
      "END:VCALENDAR",
    ].join("\r\n");
    const icsFetch = (async () => new Response(ics)) as unknown as typeof fetch;
    await syncMoodle(store, "https://x.test/cal.ics", icsFetch);
    const icalId = store.taskByRef("moodle:555@qmplus.example.ac.uk")!.id;
    await conn.poll(ctx);
    expect(store.taskByRef("moodle:assign:11")!.id).toBe(icalId);
    await syncMoodle(store, "https://x.test/cal.ics", icsFetch);
    expect(store.openTasks().filter((t) => t.title.includes("ECS essay"))).toHaveLength(1);
  });

  it("merges a feed deadline with a different event id when due time and name match", async () => {
    const { store, conn, ctx } = setup();
    const ics = [
      "BEGIN:VCALENDAR",
      "BEGIN:VEVENT",
      "UID:999@qmplus.example.ac.uk",
      "SUMMARY:ECS essay is due",
      "DTSTART:20261218T170000Z",
      "DTEND:20261218T170000Z",
      "CATEGORIES:ECS501",
      "END:VEVENT",
      "END:VCALENDAR",
    ].join("\r\n");
    const icsFetch = (async () => new Response(ics)) as unknown as typeof fetch;
    await syncMoodle(store, "https://x.test/cal.ics", icsFetch);
    await conn.poll(ctx);
    await syncMoodle(store, "https://x.test/cal.ics", icsFetch);
    expect(store.openTasks().filter((t) => t.title.includes("ECS essay"))).toHaveLength(1);
    expect(store.taskByRef("moodle:assign:11")).not.toBeNull();
  });

  it("keeps the brief and the step breakdown when merging a duplicate", async () => {
    const { store, conn, ctx } = setup();
    store.db.exec(`CREATE TABLE task_breakdowns (task_id INTEGER PRIMARY KEY REFERENCES tasks(id), steps TEXT)`);
    store.db.pragma("foreign_keys = ON");
    const icsId = store.upsertTask({ title: "ECS501: ECS essay", due_at: "2026-12-18T17:00:00.000Z", source: "moodle", source_ref: "moodle:999@qmplus.example.ac.uk" });
    store.db.prepare(`INSERT INTO task_breakdowns VALUES (?, '[]')`).run(icsId);
    // The API copy appears under its own ref first (e.g. older poll), then the merge runs.
    const apiId = store.upsertTask({ title: "ECS501: ECS essay", due_at: "2026-12-18T17:00:00.000Z", source: "moodle", source_ref: "moodle:assign:11", details: "Brief" });
    store.db.prepare(`INSERT INTO task_breakdowns VALUES (?, '[1]')`).run(apiId);
    await conn.poll(ctx);
    const t = store.taskByRef("moodle:assign:11")!;
    expect(t.id).toBe(icsId);
    expect(t.details).toContain("2,000 word");
    expect(store.db.prepare(`SELECT COUNT(*) AS n FROM task_breakdowns`).get()).toEqual({ n: 1 });
  });

  it("doesn't alert about old posts or materials in a part of the site read for the first time", async () => {
    let courses = [{ id: 7, shortname: "ECS501", fullname: "Essays", visible: 1 }];
    const m = fakeMoodle({ core_enrol_get_users_courses: () => courses });
    const { store, conn, ctx } = setup(m);
    await conn.poll(ctx);
    // A course appears later (or the first pass ran out of budget): its old materials stay quiet.
    courses = [...courses, { id: 8, shortname: "MTH402", fullname: "Maths", visible: 1 }];
    store.deleteState("moodle:courses");
    store.deleteState("moodle:heavy");
    store.deleteState("moodle:forums");
    await conn.poll(ctx);
    expect(store.listAlerts(true).filter((a) => a.kind === "resource" || a.kind === "announcement")).toEqual([]);
  });

  it("skips a function QMplus refuses and keeps going", async () => {
    const m = fakeMoodle({ mod_quiz_get_quizzes_by_courses: undefined as unknown as Handler });
    const { store, conn, ctx, reader } = setup(m);
    await conn.poll(ctx);
    expect(store.taskByRef("moodle:assign:11")).not.toBeNull();
    expect(store.taskByRef("moodle:quiz:21")).toBeNull();
    expect(reader.status().skipped_functions).toContain("mod_quiz_get_quizzes_by_courses");
  });

  it("asks for a reconnect and stops when the token is revoked", async () => {
    const m = fakeMoodle({ core_webservice_get_site_info: () => ({ exception: "moodle_exception", errorcode: "invalidtoken", message: "Invalid token" }) });
    const { store, conn, ctx, reader } = setup(m);
    await expect(conn.poll(ctx)).rejects.toThrow("invalidtoken");
    expect(reader.connected()).toBe(false);
    expect(store.listAlerts(false).find((a) => a.kind === "auth")?.title).toBe("Reconnect QMplus");
  });

  it("refuses functions that aren't read-only", async () => {
    const c = new MoodleClient({ site: SITE, token: "t", fetchImpl: fakeMoodle().fetchImpl });
    await expect(c.call("mod_assign_save_submission")).rejects.toThrow("read-only");
  });
});

describe("QMplus token hand-off", () => {
  it("accepts only a link signed for a passport this hub issued, once", () => {
    const t = tmpToken();
    const { launch_url, passport } = t.launch();
    expect(launch_url).toContain("service=moodle_mobile_app");
    const sig = crypto.createHash("md5").update(SITE + passport).digest("hex");
    const link = `moodlemobile://token=${Buffer.from(`${sig}:::abcdefabcdef1234567890:::private`).toString("base64")}`;
    expect(t.decode(link)).toBe("abcdefabcdef1234567890");
    expect(() => t.decode(link)).toThrow("recent connect request");
    const forged = `moodlemobile://token=${Buffer.from(`${"0".repeat(32)}:::abcdefabcdef1234567890`).toString("base64")}`;
    expect(() => t.decode(forged)).toThrow();
  });

  it("keeps the token file private", () => {
    const t = tmpToken();
    const file = (t as unknown as { file: string }).file;
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });

  it("caps long briefs", () => {
    expect(cap("x\n".repeat(5000)).length).toBeLessThanOrEqual(6000);
  });
});

describe("rekeyTask merging a feed task into an API task", () => {
  it("moves a task breakdown and keeps the API copy's details", () => {
    const store = openDb(":memory:");
    const feed = store.upsertTask({ title: "CWK servo", due_at: "2026-12-18T23:59:00.000Z", source: "moodle", source_ref: "moodle:1@x" });
    const api = store.upsertTask({ title: "CWK servo", due_at: "2026-12-18T23:59:00.000Z", source: "moodle", source_ref: "moodle:assign:2@x", details: "the brief" });
    const hasTable = store.db.prepare(`SELECT 1 FROM sqlite_master WHERE name='task_breakdowns'`).get();
    if (hasTable) store.db.prepare(`INSERT INTO task_breakdowns (task_id, type, steps, input_hash, content_hash) VALUES (?, 'x', '[]', 'h', 'h')`).run(api);
    expect(() => store.rekeyTask("moodle:1@x", "moodle:assign:2@x")).not.toThrow();
    const rows = store.db.prepare(`SELECT id, details FROM tasks WHERE source='moodle'`).all() as Array<{ id: number; details: string | null }>;
    expect(rows).toEqual([{ id: feed, details: "the brief" }]);
    if (hasTable) expect(store.db.prepare(`SELECT task_id FROM task_breakdowns`).all()).toEqual([{ task_id: feed }]);
  });
});
