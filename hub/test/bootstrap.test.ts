process.env.HUB_TOKEN = "test-token";
process.env.BOOTSTRAP = "0";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { openDb } from "../src/db.js";
import type { Llm } from "../src/agent/llm.js";
import { GoogleAuth } from "../src/connectors/google/auth.js";
import { decide } from "../src/bootstrap/gate.js";
import { BootstrapRunner } from "../src/bootstrap/runner.js";
import { type Job, type JobContext, Unavailable, stageRecords } from "../src/bootstrap/job.js";
import { sqliteSink } from "../src/bootstrap/sink.js";
import { gmailSweep, calendarSweep, normPhone } from "../src/bootstrap/sources/google.js";
import { decodeAttributedBody, imessageSweep, toAppleNs } from "../src/bootstrap/sources/mac/imessage.js";
import { browserSweep, toChrome } from "../src/bootstrap/sources/mac/browser.js";
import { notesSweep } from "../src/bootstrap/sources/mac/notes.js";
import { parseMdls } from "../src/bootstrap/sources/mac/files.js";
import { parseBattery } from "../src/bootstrap/sources/mac/battery.js";
import { type MacEnv, closeAll } from "../src/bootstrap/sources/mac/env.js";
import { coursesAndDeadlines, loopsAndCommitments, people, routines, services } from "../src/bootstrap/derive/rules.js";
import { deriveJob, modelJob } from "../src/bootstrap/derive/job.js";
import { buildServer } from "../src/server.js";
import { config } from "../src/config.js";

const NOW = new Date("2026-12-17T12:00:00Z");
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const fakeLlm = (answers: unknown[] = []): Llm & { calls: number } => {
  const l = {
    name: "fake",
    calls: 0,
    triage: async () => null,
    plan: async () => "",
    async json<T>(_s: string, _u: string, schema: z.ZodType<T>) {
      l.calls++;
      const a = answers.shift();
      return a === undefined ? null : schema.parse(a);
    },
  };
  return l;
};

function ctxFor(store = openDb(":memory:"), llm: Llm = fakeLlm(), over: Partial<JobContext> = {}): JobContext {
  return {
    store,
    db: store.db,
    now: () => NOW,
    stage: stageRecords(store.db),
    sink: sqliteSink(store.db),
    llm,
    modelAllowed: () => true,
    modelEnabled: true,
    useModel: () => {},
    run: 1,
    incremental: false,
    log: () => {},
    ...over,
  };
}

function tmpHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "sweep-home-"));
}
function macEnv(home: string, exec: MacEnv["exec"] = async () => ""): MacEnv {
  return {
    home,
    tmpDir: path.join(home, ".tmp"),
    platform: "darwin",
    exec,
    exists: (p) => fs.existsSync(p),
    readdir: (p) => fs.readdirSync(p),
    stat: (p) => fs.statSync(p),
  };
}

describe("gate", () => {
  const base = { userPaused: false, capturePaused: false, onBattery: false, percent: 80, sessionKind: "idle", sessionEndedAgoS: 30, load1: 1, cores: 8 };
  it("goes fast while the Mac is idle and plugged in, and allows the model", () => {
    expect(decide(base)).toEqual({ mode: "full", reason: null, model: true });
  });
  it("crawls while Scott uses the Mac", () => {
    expect(decide({ ...base, sessionKind: "active" }).mode).toBe("light");
    expect(decide({ ...base, sessionKind: "active" }).model).toBe(false);
  });
  it("stops when the Mac is busy and in use", () => {
    expect(decide({ ...base, sessionKind: "active", load1: 6 }).mode).toBe("paused");
  });
  it("stops on low battery and when paused", () => {
    expect(decide({ ...base, onBattery: true, percent: 20 }).mode).toBe("paused");
    expect(decide({ ...base, userPaused: true }).mode).toBe("paused");
    expect(decide({ ...base, capturePaused: true }).mode).toBe("paused");
  });
  it("on battery and idle: fast, but the model only above half charge", () => {
    expect(decide({ ...base, onBattery: true, percent: 40 })).toMatchObject({ mode: "full", model: false });
    expect(decide({ ...base, onBattery: true, percent: 70 })).toMatchObject({ mode: "full", model: true });
  });
  it("reads pmset", () => {
    expect(parseBattery("Now drawing from 'Battery Power'\n -InternalBattery-0 (id=1)	57%; discharging;")).toEqual({ onBattery: true, percent: 57 });
    expect(parseBattery("Now drawing from 'AC Power'\n -InternalBattery-0	100%; charged;")).toEqual({ onBattery: false, percent: 100 });
  });
});

describe("runner", () => {
  const counting = (id: string, steps: number, log: string[]): Job<{ n?: number }> => ({
    id,
    label: id,
    kind: "source",
    async step(ctx, c) {
      const n = (c.n ?? 0) + 1;
      log.push(`${id}${n}`);
      ctx.stage([{ source: id, kind: "x", ref: String(n), at: NOW.toISOString() }]);
      return { cursor: { n }, done: n, total: steps, finished: n >= steps };
    },
  });
  const idle = (store: ReturnType<typeof openDb>) =>
    store.activity.addSpans("mac", [{ kind: "idle", started_at: "2026-12-17T11:50:00Z", ended_at: "2026-12-17T11:59:30Z" } as never], NOW);

  it("runs sources round robin, then derive, and resumes after a restart from the same database", async () => {
    const file = path.join(tmpHome(), "hub.sqlite");
    let store = openDb(file);
    const log: string[] = [];
    const derive: Job = { id: "derive", label: "d", kind: "derive", step: async () => (log.push("derive"), { cursor: {}, done: 1, finished: true }) };
    const mk = (s: ReturnType<typeof openDb>) =>
      new BootstrapRunner({ store: s, llm: fakeLlm(), sink: sqliteSink(s.db), jobs: [counting("a", 3, log), counting("b", 2, log), derive], now: () => NOW, loadavg: () => 0, cores: 8 });
    let r = mk(store);
    await r.step();
    await r.step();
    await r.step();
    expect(log).toEqual(["a1", "b1", "a2"]);
    store.db.close();
    store = openDb(file); // hub restarted
    r = mk(store);
    while (await r.step());
    // Picks up where it stopped: nothing repeated, derive last.
    expect(log.slice(3).sort()).toEqual(["a3", "b2", "derive"]);
    expect(log[log.length - 1]).toBe("derive");
    expect(r.status().state).toBe("done");
    expect((store.db.prepare(`SELECT COUNT(*) n FROM sweep_records`).get() as { n: number }).n).toBe(5);
  });

  it("marks a source that needs permission as skipped, and re-runs analysis when it becomes readable", async () => {
    const store = openDb(":memory:");
    idle(store);
    let allowed = false;
    let derived = 0;
    const msgs: Job = {
      id: "imessage",
      label: "Messages",
      kind: "source",
      async step() {
        if (!allowed) throw new Unavailable("Needs Full Disk Access for the assistant");
        return { cursor: {}, done: 1, finished: true };
      },
    };
    const derive: Job = { id: "derive", label: "d", kind: "derive", step: async () => (derived++, { cursor: {}, done: 1, finished: true }) };
    const r = new BootstrapRunner({ store, llm: fakeLlm(), sink: sqliteSink(store.db), jobs: [msgs, derive], now: () => NOW, loadavg: () => 0, cores: 8 });
    while (await r.step());
    const s = r.status();
    expect(s.sources[0]).toMatchObject({ state: "skipped", note: "Needs Full Disk Access for the assistant" });
    expect(s.state).toBe("done");
    expect(derived).toBe(1);
    allowed = true;
    r.poke();
    while (await r.step());
    expect(r.status().sources[0].state).toBe("done");
    expect(derived).toBe(2);
  });

  it("does nothing while paused, and backs off after errors", async () => {
    const store = openDb(":memory:");
    let calls = 0;
    const flaky: Job = { id: "x", label: "x", kind: "source", step: async () => (calls++, Promise.reject(new Error("boom"))) };
    const r = new BootstrapRunner({ store, llm: fakeLlm(), sink: sqliteSink(store.db), jobs: [flaky], now: () => NOW, loadavg: () => 0, cores: 8 });
    r.pause();
    expect(await r.step()).toBe(false);
    expect(r.status().state).toBe("paused");
    r.resume();
    await r.step();
    await r.step(); // backing off: not retried yet
    expect(calls).toBe(1);
    expect(r.status().sources[0].note).toBe("boom");
  });
});

describe("Google readers", () => {
  function auth(routes: Array<(u: URL) => Response | undefined>, calls: string[], scope?: string) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tok-"));
    const tokenPath = path.join(dir, "t.json");
    fs.writeFileSync(tokenPath, JSON.stringify({ refresh_token: "rt", obtained_at: "x", ...(scope ? { scope } : {}) }));
    const fetchImpl = (async (input: string | URL) => {
      const u = new URL(String(input));
      calls.push(`${u.pathname}${u.search}`);
      if (u.hostname === "oauth2.googleapis.com") return json({ access_token: "at", expires_in: 3600 });
      for (const r of routes) {
        const res = r(u);
        if (res) return res;
      }
      return json({}, 404);
    }) as typeof fetch;
    return new GoogleAuth({ clientId: "i", clientSecret: "s", tokenPath, fetchImpl });
  }

  it("Gmail: lists a year of mail and fetches headers only, resuming across steps", async () => {
    const calls: string[] = [];
    const a = auth(
      [
        (u) => (u.pathname.endsWith("/profile") ? json({ emailAddress: "Scott@gmail.com" }) : undefined),
        (u) =>
          u.pathname.endsWith("/messages")
            ? json({ messages: Array.from({ length: 30 }, (_, i) => ({ id: `m${i}` })) })
            : undefined,
        (u) => {
          const m = u.pathname.match(/messages\/(m\d+)$/);
          if (!m) return undefined;
          const i = Number(m[1].slice(1));
          const out = i % 2 === 1;
          return json({
            id: m[1],
            threadId: `t${Math.floor(i / 2)}`,
            labelIds: out ? ["SENT"] : ["INBOX"],
            snippet: "Could you send the notes?",
            internalDate: String(Date.parse("2026-12-01T10:00:00Z") + i * 60_000),
            payload: {
              headers: [
                { name: "From", value: out ? "Scott <scott@gmail.com>" : "Sam Lee <sam@qmul.ac.uk>" },
                { name: "To", value: out ? "sam@qmul.ac.uk" : "scott@gmail.com" },
                { name: "Subject", value: "Notes for ECS401U" },
              ],
            },
          });
        },
      ],
      calls,
    );
    const ctx = ctxFor();
    const job = gmailSweep(a, { universityDomains: ["qmul.ac.uk"] });
    let c = {};
    let finished = false;
    for (let i = 0; i < 5 && !finished; i++) {
      const r = await job.step(ctx, c, "full");
      c = r.cursor;
      finished = r.finished;
    }
    expect(finished).toBe(true);
    const list = calls.find((x) => x.startsWith("/gmail/v1/users/me/messages?"))!;
    expect(decodeURIComponent(list.replace(/\+/g, " "))).toContain("newer_than:12m -category:promotions -category:social");
    const get = calls.find((x) => /messages\/m0\?/.test(x))!;
    expect(get).toContain("format=metadata");
    expect(get).toContain("metadataHeaders=From");
    expect(calls.some((x) => x.includes("format=full"))).toBe(false);
    const rows = ctx.db.prepare(`SELECT * FROM sweep_records WHERE source='gmail'`).all() as Array<{ direction: string; who: string }>;
    expect(rows).toHaveLength(30);
    expect(rows.filter((r) => r.direction === "out")[0].who).toBe("sam@qmul.ac.uk");
    expect(ctx.store.getState("gmail.owner")).toBe("scott@gmail.com");
  });

  it("Calendar: six months either side, declined events dropped", async () => {
    const calls: string[] = [];
    const a = auth(
      [
        (u) => (u.pathname.endsWith("/calendarList") ? json({ items: [{ id: "primary", summary: "Me", primary: true }, { id: "en.uk#holiday@group.v.calendar.google.com" }] }) : undefined),
        (u) =>
          u.pathname.endsWith("/events")
            ? json({
                items: [
                  { id: "e1", summary: "ECS401U Lecture", start: { dateTime: "2026-12-01T10:00:00Z" }, location: "Bancroft Building, Mile End" },
                  { id: "e2", summary: "Party", start: { dateTime: "2026-12-02T20:00:00Z" }, attendees: [{ self: true, responseStatus: "declined" }] },
                ],
              })
            : undefined,
      ],
      calls,
    );
    const ctx = ctxFor();
    const job = calendarSweep(a);
    let c = {};
    for (let i = 0; i < 4; i++) {
      const r = await job.step(ctx, c, "full");
      c = r.cursor;
      if (r.finished) break;
    }
    expect(calls.filter((x) => x.includes("/events")).length).toBe(1); // holiday calendar skipped
    expect(calls.find((x) => x.includes("/events"))).toContain("singleEvents=true");
    expect((ctx.db.prepare(`SELECT title FROM sweep_records`).all() as Array<{ title: string }>).map((r) => r.title)).toEqual(["ECS401U Lecture"]);
  });

  it("asks for one more sign-in when an old sign-in lacks Contacts", async () => {
    const a = auth([], [], "https://www.googleapis.com/auth/gmail.readonly");
    expect(a.missingScopes()).toContain("https://www.googleapis.com/auth/contacts.readonly");
  });

  it("normalises phone numbers", () => {
    expect(normPhone("07700 900123")).toBe("+447700900123");
    expect(normPhone("010-1234-5678")).toBe("+821012345678");
    expect(normPhone("+44 7700 900123")).toBe("+447700900123");
  });
});

describe("Mac readers", () => {
  function chatDb(home: string) {
    const dir = path.join(home, "Library/Messages");
    fs.mkdirSync(dir, { recursive: true });
    const db = new Database(path.join(dir, "chat.db"));
    db.exec(`
      CREATE TABLE handle (ROWID INTEGER PRIMARY KEY, id TEXT);
      CREATE TABLE chat (ROWID INTEGER PRIMARY KEY, display_name TEXT);
      CREATE TABLE message (ROWID INTEGER PRIMARY KEY, text TEXT, attributedBody BLOB, date INTEGER, is_from_me INTEGER, handle_id INTEGER);
      CREATE TABLE chat_message_join (chat_id INTEGER, message_id INTEGER);
      CREATE TABLE chat_handle_join (chat_id INTEGER, handle_id INTEGER);
      INSERT INTO handle VALUES (1, '07700 900123');
      INSERT INTO chat VALUES (1, NULL);
      INSERT INTO chat_handle_join VALUES (1, 1);
    `);
    const body = (s: string) => {
      const str = Buffer.from(s, "utf8");
      return Buffer.concat([Buffer.from("\x04\x0bstreamtyped\x81\xe8\x03\x84\x01@\x84\x84\x84\x12NSAttributedString\x00\x84\x84\x08NSObject\x00\x85\x92\x84\x84\x84\x08NSString\x01\x94\x84\x01+", "latin1"), Buffer.from([str.length]), str, Buffer.from([0x86])]);
    };
    const t = (iso: string) => toAppleNs(new Date(iso));
    const ins = db.prepare(`INSERT INTO message VALUES (?, ?, ?, ?, ?, 1)`);
    ins.run(1, "hey are you coming tonight?", null, t("2026-12-10T21:00:00Z"), 0);
    ins.run(2, "yes I'll bring the charger", null, t("2026-12-10T21:05:00Z"), 1);
    ins.run(3, null, body("can you send me the slides?"), t("2026-12-15T23:30:00Z"), 0);
    for (let i = 1; i <= 3; i++) db.prepare(`INSERT INTO chat_message_join VALUES (1, ?)`).run(i);
    db.close();
  }

  it("decodes attributedBody", () => {
    const s = "hello there";
    const buf = Buffer.concat([Buffer.from("....NSString\x01\x94\x84\x01+", "latin1"), Buffer.from([s.length]), Buffer.from(s)]);
    expect(decodeAttributedBody(buf)).toBe(s);
  });

  it("Messages: who, when and cues, never the text", async () => {
    const home = tmpHome();
    chatDb(home);
    const ctx = ctxFor();
    const job = imessageSweep(macEnv(home));
    let r = await job.step(ctx, {}, "full");
    expect(r.done).toBe(3);
    r = await job.step(ctx, r.cursor, "full");
    expect(r.finished).toBe(true);
    const rows = ctx.db.prepare(`SELECT * FROM sweep_records ORDER BY ref`).all() as Array<{ who: string; direction: string; meta: string; title: string | null; snippet: string | null }>;
    expect(rows.map((x) => x.who)).toEqual(["+447700900123", "+447700900123", "+447700900123"]);
    expect(JSON.parse(rows[1].meta)).toMatchObject({ commit: true });
    expect(JSON.parse(rows[2].meta)).toMatchObject({ request: true });
    const dump = JSON.stringify(ctx.db.prepare(`SELECT * FROM sweep_records`).all());
    expect(dump).not.toContain("charger");
    expect(dump).not.toContain("slides");
    // The private copy is deleted once released.
    closeAll();
    expect(fs.readdirSync(path.join(home, ".tmp"))).toEqual([]);
  });

  it("Messages without Full Disk Access is reported, not fatal", async () => {
    const home = tmpHome();
    const env = macEnv(home);
    env.readdir = () => {
      throw Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" });
    };
    env.exists = () => false;
    await expect(imessageSweep(env).step(ctxFor(), {}, "full")).rejects.toMatchObject({ reason: "Needs Full Disk Access for the assistant" });
  });

  it("Chrome history becomes one row per site per day, without excluded sites", async () => {
    const home = tmpHome();
    const dir = path.join(home, "Library/Application Support/Google/Chrome/Default");
    fs.mkdirSync(dir, { recursive: true });
    const db = new Database(path.join(dir, "History"));
    db.exec(`CREATE TABLE urls (id INTEGER PRIMARY KEY, url TEXT, title TEXT); CREATE TABLE visits (id INTEGER PRIMARY KEY, url INTEGER, visit_time INTEGER);`);
    db.prepare(`INSERT INTO urls VALUES (1, 'https://qmplus.qmul.ac.uk/course/view.php?id=1', 'ECS401U Procedural Programming')`).run();
    db.prepare(`INSERT INTO urls VALUES (2, 'https://monzo.com/account', 'Monzo')`).run();
    for (const [i, u, iso] of [[1, 1, "2026-12-16T10:00:00Z"], [2, 1, "2026-12-16T11:00:00Z"], [3, 2, "2026-12-16T12:00:00Z"]] as const) {
      db.prepare(`INSERT INTO visits VALUES (?, ?, ?)`).run(i, u, toChrome(Date.parse(iso)));
    }
    db.close();
    const ctx = ctxFor();
    const job = browserSweep(macEnv(home), { days: 3 });
    let c = {};
    for (let i = 0; i < 10; i++) {
      const r = await job.step(ctx, c, "full");
      c = r.cursor;
      if (r.finished) break;
    }
    const rows = ctx.db.prepare(`SELECT who, meta FROM sweep_records`).all() as Array<{ who: string; meta: string }>;
    expect(rows.map((r) => r.who)).toEqual(["qmplus.qmul.ac.uk"]);
    expect(JSON.parse(rows[0].meta).visits).toBe(2);
    expect(JSON.parse(rows[0].meta).paths[0]).toBe("https://qmplus.qmul.ac.uk/course/view.php");
  });

  it("Notes: titles only, locked notes skipped", async () => {
    const home = tmpHome();
    const dir = path.join(home, "Library/Group Containers/group.com.apple.notes");
    fs.mkdirSync(dir, { recursive: true });
    const db = new Database(path.join(dir, "NoteStore.sqlite"));
    db.exec(`CREATE TABLE ZICCLOUDSYNCINGOBJECT (Z_PK INTEGER PRIMARY KEY, ZTITLE1 TEXT, ZTITLE2 TEXT, ZMODIFICATIONDATE1 REAL, ZFOLDER INTEGER, ZISPASSWORDPROTECTED INTEGER, ZMARKEDFORDELETION INTEGER);
      INSERT INTO ZICCLOUDSYNCINGOBJECT VALUES (1, NULL, 'Uni', NULL, NULL, 0, 0);
      INSERT INTO ZICCLOUDSYNCINGOBJECT VALUES (2, 'Dissertation ideas', NULL, 787000000, 1, 0, 0);
      INSERT INTO ZICCLOUDSYNCINGOBJECT VALUES (3, 'Secret', NULL, 787000000, 1, 1, 0);`);
    db.close();
    const ctx = ctxFor();
    await notesSweep(macEnv(home)).step(ctx, {}, "full");
    const rows = ctx.db.prepare(`SELECT title, thread FROM sweep_records`).all();
    expect(rows).toEqual([{ title: "Dissertation ideas", thread: "Uni" }]);
  });

  it("parses mdls output", () => {
    const out = `kMDItemContentCreationDate     = 2026-11-01 10:00:00 +0000
kMDItemContentModificationDate = 2026-12-01 10:00:00 +0000
kMDItemLastUsedDate            = 2026-12-10 09:00:00 +0000
kMDItemUseCount                = 7
kMDItemWhereFroms              = (
    "https://qmplus.qmul.ac.uk/file.pdf"
)
kMDItemContentCreationDate     = (null)
kMDItemContentModificationDate = 2026-12-02 10:00:00 +0000
kMDItemLastUsedDate            = (null)
kMDItemUseCount                = (null)
kMDItemWhereFroms              = (null)
`;
    const names = ["kMDItemLastUsedDate", "kMDItemUseCount", "kMDItemWhereFroms"];
    const r = parseMdls(out, names, ["a", "b"]);
    expect(r[0]).toMatchObject({ kMDItemUseCount: "7", kMDItemLastUsedDate: "2026-12-10 09:00:00 +0000" });
    expect(r[0].kMDItemWhereFroms).toContain("qmplus.qmul.ac.uk");
    expect(r[1]).toEqual({ kMDItemLastUsedDate: null, kMDItemUseCount: null, kMDItemWhereFroms: null });
  });
});

describe("derive", () => {
  function seeded() {
    const store = openDb(":memory:");
    const stage = stageRecords(store.db);
    const mail = (id: string, thread: string, dir: "in" | "out", at: string, who: string, title: string, snippet: string, m: Record<string, unknown> = {}) => ({
      source: "gmail",
      kind: "mail",
      ref: id,
      at,
      thread,
      direction: dir,
      who,
      title,
      snippet,
      meta: { to_me: dir === "in", bulk: false, from_domain: who.split("@")[1], name: null, ...m },
    });
    stage([
      { source: "gcontacts", kind: "contact", ref: "p1", at: NOW.toISOString(), title: "Sam Lee", who: "sam@qmul.ac.uk", meta: { saved: true, emails: ["sam@qmul.ac.uk"], phones: ["+447700900123"] } },
      mail("1", "t1", "in", "2026-12-01T10:00:00Z", "sam@qmul.ac.uk", "ECS401U group project", "can you send your part?"),
      mail("2", "t1", "out", "2026-12-02T10:00:00Z", "sam@qmul.ac.uk", "Re: ECS401U group project", "I'll send it by Friday"),
      mail("3", "t2", "in", "2026-12-10T10:00:00Z", "sam@qmul.ac.uk", "Lab sign-up?", "could you confirm the time?"),
      mail("4", "t3", "in", "2026-12-10T10:00:00Z", "news@notion.so", "Welcome to Notion", "", { bulk: true }),
      mail("5", "t4", "in", "2026-11-10T10:00:00Z", "hello@obscure.app", "Your receipt from Obscure", "", { bulk: false, to_me: true }),
      { source: "imessage", kind: "message", ref: "10", at: "2026-12-15T23:30:00Z", thread: "chat:1", direction: "in", who: "+447700900123", meta: { request: true } },
      { source: "imessage", kind: "message", ref: "9", at: "2026-12-15T23:00:00Z", thread: "chat:1", direction: "out", who: "+447700900123", meta: {} },
      { source: "moodle", kind: "task", ref: "7", at: "2027-01-10T12:00:00Z", title: "ECS401U: Coursework 2", meta: { due: "2027-01-10T12:00:00Z", status: "open", course: "ECS401U" } },
      ...[0, 7, 14, 21].map((d) => ({
        source: "calendar",
        kind: "event",
        ref: `c${d}`,
        at: new Date(Date.parse("2026-11-16T10:00:00Z") + d * 86400_000).toISOString(),
        thread: "rec1",
        title: "ECS401U Lecture",
        meta: { location: "Bancroft Building, Mile End", attendees: [] },
      })),
      ...[0, 1, 2, 3].map((d) => ({ source: "browser", kind: "visit_day", ref: `n${d}`, at: `2026-12-1${d}T10:00:00Z`, who: "www.notion.so", meta: { visits: 5 } })),
      ...[0, 1, 2].map((d) => ({ source: "browser", kind: "visit_day", ref: `o${d}`, at: `2026-12-1${d}T10:00:00Z`, who: "obscure.app", meta: { visits: 2 } })),
      { source: "apps", kind: "app", ref: "Notion", at: NOW.toISOString(), title: "Notion" },
    ]);
    store.setState("gmail.owner", "scott@gmail.com");
    return store;
  }
  const o = { now: NOW, timezone: "Europe/London", universityDomains: ["qmul.ac.uk"], owner: "scott@gmail.com", googleConnected: true };

  it("merges a person across Gmail and Messages using contacts", () => {
    const store = seeded();
    const ps = people(store.db, o);
    expect(ps).toHaveLength(1);
    expect(ps[0]).toMatchObject({ kind: "person", title: "Sam Lee" });
    expect(ps[0].attrs).toMatchObject({ mail_in: 2, mail_out: 1, msg_in: 1, msg_out: 1, relationship: "university" });
  });

  it("finds open loops and promises", () => {
    const facts = loopsAndCommitments(seeded().db, o);
    const keys = facts.map((f) => `${f.kind}:${f.key}`);
    expect(keys).toContain("open_loop:gmail:t2");
    expect(keys).toContain("open_loop:imessage:chat:1");
    expect(keys).toContain("commitment:gmail:t1");
    expect(keys).not.toContain("open_loop:gmail:t3"); // newsletter
    expect(facts.find((f) => f.key === "imessage:chat:1")!.title).toContain("Sam Lee");
  });

  it("finds courses and deadlines", () => {
    const facts = coursesAndDeadlines(seeded().db, o);
    expect(facts.find((f) => f.kind === "course")).toMatchObject({ key: "ecs401u" });
    expect(facts.find((f) => f.kind === "deadline")).toMatchObject({ title: "ECS401U: Coursework 2", when: "2027-01-10T12:00:00Z" });
  });

  it("finds weekly routines", () => {
    const r = routines(seeded().db, o);
    expect(r[0].title).toBe("ECS401U Lecture on Mondays at 10:00");
  });

  it("discovers services from mail, browsing and apps", () => {
    const s = services(seeded().db, o);
    const ids = s.map((f) => f.key);
    expect(ids).toContain("notion");
    expect(ids).toContain("domain:obscure.app");
    expect(s.find((f) => f.key === "notion")!.attrs).toMatchObject({ connect: "oauth" });
  });

  it("derive job writes facts and highlights, then the model refines people within its cap", async () => {
    const store = seeded();
    const llm = fakeLlm([{ relationship: "coursemate", note: "Group project partner for ECS401U", confidence: 0.7 }]);
    const ctx = ctxFor(store, llm);
    const job = deriveJob(() => ({ timezone: "Europe/London", universityDomains: ["qmul.ac.uk"], owner: "scott@gmail.com", googleConnected: true }));
    let c = {};
    for (let i = 0; i < 10; i++) {
      const r = await job.step(ctx, c, "full");
      c = r.cursor;
      if (r.finished) break;
    }
    const hl = JSON.parse(store.getState("bootstrap.highlights")!) as string[];
    expect(hl[0]).toBe("You're most in touch with Sam Lee.");
    let budget = 1;
    const mctx = ctxFor(store, llm, { modelAllowed: () => budget > 0, useModel: () => void budget-- });
    const m = modelJob();
    let mc = {};
    for (let i = 0; i < 5; i++) {
      const r = await m.step(mctx, mc, "full");
      mc = r.cursor;
    }
    expect(llm.calls).toBe(1);
    const sam = store.db.prepare(`SELECT detail, derived_by FROM profile_entities WHERE kind='person'`).get() as { detail: string; derived_by: string };
    expect(sam).toEqual({ detail: "coursemate. Group project partner for ECS401U", derived_by: "model" });
  });
});

describe("routes", () => {
  it("serves status, services and profile without leaking snippets", async () => {
    const store = openDb(":memory:");
    const job: Job = {
      id: "gmail",
      label: "Gmail",
      kind: "source",
      async step(ctx) {
        ctx.stage([{ source: "gmail", kind: "mail", ref: "1", at: NOW.toISOString(), who: "x@y.com", title: "Hi", snippet: "secret words" }]);
        return { cursor: {}, done: 1, total: 1, finished: true };
      },
    };
    const { app, bootstrap } = buildServer(store, fakeLlm(), { now: () => NOW, bootstrapJobs: [job] });
    await bootstrap.step();
    sqliteSink(store.db).remember({ kind: "open_loop", key: "k", title: "Reply to X", confidence: 0.6, sources: [], attrs: { snippet: "secret words" } });
    config.hubToken = "test-token";
    const auth = { authorization: "Bearer test-token" };
    const s = await app.inject({ url: "/bootstrap/status", headers: auth });
    expect(s.json()).toMatchObject({ sources: [{ id: "gmail", state: "done", done: 1, total: 1 }], found: { open_loop: 1 } });
    const p = await app.inject({ url: "/bootstrap/profile?kind=open_loop", headers: auth });
    expect(JSON.stringify(p.json())).not.toContain("secret words");
    expect((await app.inject({ url: "/bootstrap/services", headers: auth })).statusCode).toBe(200);
    expect((await app.inject({ method: "POST", url: "/bootstrap/pause", headers: auth })).json().state).toBe("paused");
  });
});
