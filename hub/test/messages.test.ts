import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { beforeAll, describe, expect, it } from "vitest";
import type { Llm } from "../src/agent/llm.js";
import type { TriageResult } from "../src/agent/triage.js";
import type { MacEnv } from "../src/bootstrap/sources/mac/env.js";

process.env.HUB_TOKEN = "test-token";
process.env.TZ_NAME = "Europe/London";

let openDb: typeof import("../src/db.js").openDb;
let Alerts: typeof import("../src/sync/alerts.js").Alerts;
let R: typeof import("../src/messages/readers.js");
let messagesConnector: typeof import("../src/messages/connector.js").messagesConnector;
let chatSetupItems: typeof import("../src/messages/status.js").chatSetupItems;

beforeAll(async () => {
  ({ openDb } = await import("../src/db.js"));
  ({ Alerts } = await import("../src/sync/alerts.js"));
  R = await import("../src/messages/readers.js");
  ({ messagesConnector } = await import("../src/messages/connector.js"));
  ({ chatSetupItems } = await import("../src/messages/status.js"));
});

const NOW = new Date("2026-12-18T12:00:00Z");
const core = (iso: string) => (Date.parse(iso) - Date.UTC(2001, 0, 1)) / 1000;
const SENTINEL = "zebra-sentinel-7731";

function macEnv(home: string): MacEnv {
  return {
    home,
    tmpDir: path.join(home, ".tmp"),
    platform: "darwin",
    exec: async () => "",
    exists: (p) => fs.existsSync(p),
    readdir: (p) => fs.readdirSync(p),
    stat: (p) => fs.statSync(p),
  };
}

/** A WhatsApp ChatStorage.sqlite with the Core Data tables the reader uses. */
function whatsappHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "wa-home-"));
  const file = path.join(home, R.WHATSAPP_DB);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new Database(file);
  db.exec(`
    CREATE TABLE ZWACHATSESSION (Z_PK INTEGER PRIMARY KEY, ZCONTACTJID TEXT, ZPARTNERNAME TEXT, ZSESSIONTYPE INTEGER);
    CREATE TABLE ZWAGROUPMEMBER (Z_PK INTEGER PRIMARY KEY, ZMEMBERJID TEXT, ZCONTACTNAME TEXT);
    CREATE TABLE ZWAMESSAGE (Z_PK INTEGER PRIMARY KEY, ZTEXT TEXT, ZISFROMME INTEGER, ZMESSAGEDATE REAL, ZCHATSESSION INTEGER,
      ZSTANZAID TEXT, ZPUSHNAME TEXT, ZGROUPMEMBER INTEGER, ZMESSAGETYPE INTEGER);
    INSERT INTO ZWACHATSESSION VALUES (1, '447700@s.whatsapp.net', 'Sam Lee', 0), (2, 'g@g.us', 'Flat 4', 1), (3, 'status@broadcast', 'Status', 3);
  `);
  const add = db.prepare(`INSERT INTO ZWAMESSAGE (Z_PK, ZTEXT, ZISFROMME, ZMESSAGEDATE, ZCHATSESSION, ZSTANZAID) VALUES (?,?,?,?,?,?)`);
  add.run(1, `Can you send me the lab slides by Friday? ${SENTINEL}`, 0, core("2026-12-18T10:00:00Z"), 1, "S1");
  add.run(2, "Sure, I'll send them tonight", 1, core("2026-12-18T10:01:00Z"), 1, "S2");
  add.run(3, "lol", 0, core("2026-12-18T10:02:00Z"), 2, "S3");
  add.run(4, "my status", 0, core("2026-12-18T10:03:00Z"), 3, "S4");
  add.run(5, "old message", 0, core("2026-11-01T10:00:00Z"), 1, "S0");
  db.close();
  return { home, file };
}

function fakeLlm(result: TriageResult | null, fail = false): Llm & { calls: string[] } {
  const calls: string[] = [];
  return {
    name: "fake",
    calls,
    triage: async (e) => {
      calls.push(e.text);
      if (fail) throw new Error("ollama down");
      return result;
    },
    plan: async () => "",
    json: async () => null,
  };
}

const RESULT: TriageResult = {
  reason: "Sam asked for the slides and Scott promised them",
  tasks: [{ title: "Send Sam the lab slides", due_at: "2026-12-19T17:00:00Z", evidence: "Sure, I'll send them tonight" }],
  category: "needs_you_today",
};

function make(llm: Llm, home: string) {
  const store = openDb(":memory:");
  const alerts = new Alerts(store, async () => {}, () => "Europe/London", () => NOW);
  const env = macEnv(home);
  const conn = messagesConnector(R.whatsappReader(env), { llm, env, intervalMs: 300_000, enabled: () => true, llmPerHour: () => 20, tz: () => "Europe/London" });
  const ctx = { store, alerts, now: () => NOW, log: { info() {}, warn() {} } };
  return { store, alerts, conn, ctx, env };
}

describe("WhatsApp reader", () => {
  it("reads private chats and groups from two weeks back, not status or broadcasts", () => {
    const { home } = whatsappHome();
    const msgs = R.whatsappReader(macEnv(home)).read(null, new Date("2026-12-04T00:00:00Z"), 100);
    expect(msgs.map((m) => m.pk)).toEqual([1, 2, 3]);
    expect(msgs[0]).toMatchObject({ chatName: "Sam Lee", fromMe: false, sender: "Sam Lee", group: false, ref: "whatsapp:S1" });
    expect(msgs[2].group).toBe(true);
    expect(R.whatsappReader(macEnv(home)).read(2, new Date(0), 100).map((m) => m.pk)).toEqual([3, 5]);
  });

  it("an unknown schema is reported, not guessed", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "wa-bad-"));
    const file = path.join(home, R.WHATSAPP_DB);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const db = new Database(file);
    db.exec(`CREATE TABLE ZWAMESSAGE (Z_PK INTEGER PRIMARY KEY); CREATE TABLE ZWACHATSESSION (Z_PK INTEGER PRIMARY KEY);`);
    db.close();
    expect(() => R.whatsappReader(macEnv(home)).read(null, new Date(0), 10)).toThrow(/Unknown WhatsApp format/);
  });
});

describe("chats into tasks", () => {
  it("makes a promise task from the chat, keeps no message text, and moves the cursor", async () => {
    const { home } = whatsappHome();
    const llm = fakeLlm(RESULT);
    const { store, conn, ctx } = make(llm, home);
    const summary = await conn.poll(ctx);
    expect(summary).toMatch(/3 message/);
    // Only Sam's chat had a cue; the group chat he never spoke in is skipped.
    expect(llm.calls).toHaveLength(1);
    expect(llm.calls[0]).toContain("Me: Sure, I'll send them tonight");
    const t = store.openTasks().find((x) => x.title === "Send Sam the lab slides")!;
    expect(t.source).toBe("whatsapp");
    const c = store.memory.commitments({ status: "open" });
    expect(c[0]).toMatchObject({ direction: "promised", who: "Sam Lee" });
    expect(store.getState("mac.whatsapp.cursor")).toBe("3");
    // Nothing anywhere in the hub's database holds the message text.
    const dump = (store.db.prepare(`SELECT name FROM sqlite_master WHERE type='table'`).all() as Array<{ name: string }>)
      .filter((x) => !x.name.includes("fts"))
      .flatMap((x) => store.db.prepare(`SELECT * FROM "${x.name}"`).all())
      .map((r) => JSON.stringify(r))
      .join("\n");
    expect(dump).not.toContain(SENTINEL);
    // Unchanged database: the next poll doesn't even open it.
    expect(await conn.poll(ctx)).toBe("no new messages");
    expect(llm.calls).toHaveLength(1);
  });

  it("keeps the cursor when the model is down, so nothing is lost", async () => {
    const { home } = whatsappHome();
    const { store, conn, ctx } = make(fakeLlm(null, true), home);
    await conn.poll(ctx);
    expect(Number(store.getState("mac.whatsapp.cursor"))).toBe(0);
    expect(store.openTasks()).toHaveLength(0);
  });

  it("a later message he sent closes the promise", async () => {
    const { home, file } = whatsappHome();
    const { store, conn, ctx } = make(fakeLlm(RESULT), home);
    await conn.poll(ctx);
    const db = new Database(file);
    db.prepare(`INSERT INTO ZWAMESSAGE (Z_PK, ZTEXT, ZISFROMME, ZMESSAGEDATE, ZCHATSESSION, ZSTANZAID) VALUES (6, ?, 1, ?, 1, 'S6')`).run(
      "Here are the lab slides",
      core("2026-12-18T11:30:00Z"),
    );
    db.close();
    store.deleteState("mac.whatsapp.stat");
    await conn.poll(ctx);
    expect(store.openTasks().find((x) => x.title === "Send Sam the lab slides")).toBeUndefined();
  });

  it("shows a Connections row that says it never sends", () => {
    const { home } = whatsappHome();
    const env = macEnv(home);
    const store = openDb(":memory:");
    const [row] = chatSetupItems(store, env, [R.whatsappReader(env)], () => true);
    expect(row).toMatchObject({ id: "chat.whatsapp", state: "connected" });
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), "wa-none-"));
    expect(chatSetupItems(store, macEnv(empty), [R.whatsappReader(macEnv(empty))], () => true)[0].state).toBe("unavailable");
  });
});
