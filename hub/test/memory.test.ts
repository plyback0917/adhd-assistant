import "./helpers/memory-env.js";
import { beforeAll, describe, expect, it } from "vitest";
import type { z } from "zod";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";


import type { JsonOpts, Llm } from "../src/agent/llm.js";
import { openDb, type Store } from "../src/db.js";
import { chunkEpisodes } from "../src/memory/chunk.js";
import { buildTimeline } from "../src/activity/timeline.js";
import { Distilled, MemoryWorker, type MemoryConfig } from "../src/memory/distill.js";
import { type Embedder, normalise } from "../src/memory/embed.js";
import { parseQuery, searchMemory } from "../src/memory/search.js";
import { recall } from "../src/memory/recall.js";
import { linkOrCreate, recordCommitments } from "../src/memory/commitments.js";
import { memorySink } from "../src/memory/sink.js";
import { Alerts, noNotifier } from "../src/sync/alerts.js";
import { buildMcpServer } from "../src/mcp/server.js";

let buildServer: typeof import("../src/server.js").buildServer;
beforeAll(async () => {
  ({ buildServer } = await import("../src/server.js"));
});

const TZ = "Europe/London";
const NOW = new Date("2026-12-17T18:00:00Z");

/** A fake model: answers json() from a queue (or a function), records calls and concurrency. */
function fakeLlm(answer: (system: string, user: string) => unknown = () => null) {
  const calls: Array<{ system: string; user: string; opts?: JsonOpts }> = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const llm: Llm & { calls: typeof calls; maxInFlight: () => number } = {
    name: "fake",
    calls,
    maxInFlight: () => maxInFlight,
    triage: async () => null,
    plan: async () => "",
    async json<T>(system: string, user: string, schema: z.ZodType<T>, opts?: JsonOpts) {
      calls.push({ system, user, opts });
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 2));
      inFlight--;
      const raw = answer(system, user);
      if (raw === null) return null;
      const p = schema.safeParse(raw);
      return p.success ? p.data : null;
    },
  };
  return llm;
}

const cfg = (over: Partial<MemoryConfig> = {}): MemoryConfig => ({
  enabled: true,
  rawRetentionHours: 48,
  activityRetentionDays: 30,
  retentionDays: 0,
  chunkMinutes: 15,
  maxPerRun: 6,
  maxPerDay: 60,
  minBattery: 50,
  nightlyHour: 3,
  deadlineHours: 12,
  universityDomains: ["qmul.ac.uk"],
  ...over,
});

const at = (hhmm: string, day = "2026-12-17") => new Date(`${day}T${hhmm}:00Z`).toISOString();

/** A study block with speech, then a long gap, then a YouTube block. */
function seedDay(store: Store) {
  const a = store.activity;
  a.addSpans(
    "mac",
    [
      { kind: "active", app: "Microsoft Word", title: "ECS612 essay draft.docx", started_at: at("14:00"), ended_at: at("14:40") },
      { kind: "active", app: "Google Chrome", title: "QMplus: ECS612", url: "https://qmplus.qmul.ac.uk/course/view.php?id=1", started_at: at("14:40"), ended_at: at("14:50") },
      { kind: "active", app: "Google Chrome", title: "YouTube", url: "https://www.youtube.com/watch?v=x", started_at: at("16:00"), ended_at: at("16:30") },
    ],
    NOW,
  );
  a.addSpeech("mac", { text: "I need to email Dr Patel about the essay extension", speaker: "me", occurred_at: at("14:10") });
  a.addSpeech("mac", { text: "okay section three is the methodology bit", speaker: "me", occurred_at: at("14:30") });
}

function worker(store: Store, llm: Llm, embedder: Embedder | null = null, now = () => NOW, over: Partial<MemoryConfig> = {}) {
  return new MemoryWorker({ store, llm, embedder, now, tz: () => TZ, cfg: cfg(over) });
}

const good = {
  title: "Essay draft and Dr Patel",
  summary: "You worked on the ECS612 essay draft and said you'd email Dr Patel about an extension.",
  people: ["Dr Patel", "Professor Invented"],
  topics: ["ECS612"],
  facts: [{ kind: "said", text: "Section three is the methodology bit", about: "ECS612" }],
  commitments: [
    { text: "Email Dr Patel about the essay extension", to: "Dr Patel", due_at: null, evidence: "I need to email Dr Patel about the essay extension" },
    { text: "Buy a new laptop", to: null, due_at: null, evidence: "totally made up words here" },
  ],
  left_off: "Section three, methodology",
  task_id: null,
  importance: 0.8,
};

/** A fake embedder: bag of words over a tiny vocabulary, so "lecturer" lands near "Dr Patel". */
function fakeEmbedder(fail = false): Embedder & { calls: number } {
  const vocab = ["patel", "lecturer|tutor|professor|dr", "essay|draft|ecs612", "youtube|video", "extension|deadline"];
  return {
    model: "fake@5",
    calls: 0,
    available: () => true,
    async embed(texts) {
      this.calls++;
      if (fail) throw new Error("down");
      return texts.map((t) => normalise(vocab.map((v) => (new RegExp(v, "i").test(t) ? 1 : 0.01)), 5));
    },
  };
}

describe("memory schema", () => {
  it("opens twice, has FTS5, and closes a commitment when its task is done", () => {
    const store = openDb(":memory:");
    store.db.exec((store.db.prepare(`SELECT sql FROM sqlite_master WHERE name='mem_episodes'`).get() as { sql: string }).sql.replace("CREATE TABLE", "CREATE TABLE IF NOT EXISTS"));
    const taskId = store.upsertTask({ title: "Return library book", due_at: null, source: "x", source_ref: "x:1" });
    const { id } = store.memory.addCommitment({ text: "Return library book", direction: "promised", source: "speech", said_at: NOW.toISOString(), task_id: taskId });
    store.setTaskStatus(taskId, "done");
    expect(store.memory.getCommitment(id)?.status).toBe("done");
  });
});

describe("chunking episodes", () => {
  it("cuts at gaps, keeps study blocks, leaves in-progress time, and is idempotent", () => {
    const store = openDb(":memory:");
    seedDay(store);
    const from = at("13:00");
    const to = at("16:35");
    const a = store.activity;
    const { chunks, watermark } = chunkEpisodes(
      {
        timeline: buildTimeline(a.sessionsBetween(from, to), from, to, [], ["qmul.ac.uk"], to),
        speech: a.speechBetween(from, to),
        locations: [],
        calendar: [],
      },
      from,
      to,
    );
    // Study 14:00-14:50 is settled; the YouTube block is still within 10 minutes of `to`.
    expect(chunks).toHaveLength(1);
    expect(chunks[0].started_at).toBe(at("14:00"));
    expect(chunks[0].ended_at).toBe(at("14:50"));
    expect(chunks[0].title).toContain("Microsoft Word");
    expect(chunks[0].stats.speech_lines).toBe(2);
    expect(watermark).toBe(at("16:00"));

    const w = worker(store, fakeLlm());
    store.setState("memory:chunkedUntil", at("13:00"));
    expect(w.chunk()).toBe(2); // study block + YouTube (settled by 18:00)
    store.setState("memory:chunkedUntil", at("13:00"));
    expect(w.chunk()).toBe(0);
  });

  it("splits at 60 minutes and at a calendar event", () => {
    const { chunks } = chunkEpisodes(
      {
        timeline: [
          { kind: "active", device: "mac", app: "Word", title: "Doc", domain: null, url: null, category: "study", started_at: at("09:00"), ended_at: at("11:00"), seconds: 7200 },
        ],
        speech: [],
        locations: [],
        calendar: [{ title: "Lecture", starts_at: at("10:30"), ends_at: at("11:30"), all_day: 0 }],
      },
      at("08:00"),
      at("13:00"),
    );
    expect(chunks.map((c) => [c.started_at.slice(11, 16), c.ended_at.slice(11, 16)])).toEqual([
      ["09:00", "10:00"],
      ["10:00", "10:30"],
      ["10:30", "11:30"],
    ]);
    expect(chunks[2].title).toContain("Lecture");
  });

  it("leaves out paused time", () => {
    const store = openDb(":memory:");
    store.activity.pause(new Date(at("13:59")), new Date(at("15:00")));
    seedDay(store);
    store.setState("memory:chunkedUntil", at("13:00"));
    worker(store, fakeLlm()).chunk();
    expect(store.memory.episodes().map((e) => e.title).join()).not.toContain("Word");
  });
});

describe("distilling memories", () => {
  it("stores the model's memory, drops invented people and promises, and survives the raw-data prune", async () => {
    const store = openDb(":memory:");
    seedDay(store);
    store.setState("memory:chunkedUntil", at("13:00"));
    const llm = fakeLlm((sys) => (sys.includes("private memory") ? good : null));
    const w = worker(store, llm);
    const r = await w.tick(true);
    expect(r?.distilled).toBe(1); // YouTube block is low value: no model call
    expect(llm.calls).toHaveLength(1);
    expect(llm.calls[0].opts).toEqual({ maxTokens: 700, priority: "background" });
    const [ep] = store.memory.episodes({ status: "distilled" });
    expect(ep.title).toBe("Essay draft and Dr Patel");
    expect(ep.left_off).toBe("Section three, methodology");
    const names = store.memory.entitiesFor(ep.id).map((e) => e.name);
    expect(names).toContain("Dr Patel");
    expect(names).not.toContain("Professor Invented");
    const cs = store.memory.commitments();
    expect(cs.map((c) => c.text)).toEqual(["Email Dr Patel about the essay extension"]);
    expect(cs[0].direction).toBe("promised");
    expect(store.openTasks().map((t) => t.title)).toEqual(["Email Dr Patel about the essay extension"]);
    expect(store.memory.episodes({ status: "rules" })).toHaveLength(1);

    // Two days later the raw speech is gone, but the memory is still found.
    const later = new Date(NOW.getTime() + 3 * 86400_000);
    store.activity.prune(later, 48, 30);
    expect(store.activity.speechBetween(at("00:00"), at("23:59"))).toHaveLength(0);
    const found = await searchMemory(store, null, "what did I say about the essay extension", { now: later, tz: TZ });
    expect(found.results.slice(0, 2).map((x) => x.id)).toContain(`E${ep.id}`);
  });

  it("marks an episode failed after three model failures and keeps the rule summary", async () => {
    const store = openDb(":memory:");
    seedDay(store);
    store.setState("memory:chunkedUntil", at("13:00"));
    const w = worker(store, fakeLlm(() => null));
    for (let i = 0; i < 3; i++) await w.tick(true);
    const failed = store.memory.episodes({ status: "failed" });
    expect(failed).toHaveLength(1);
    expect(failed[0].summary).toContain("Microsoft Word");
  });

  it("only runs the model when the Mac is idle or charging, one call at a time", async () => {
    const store = openDb(":memory:");
    seedDay(store);
    store.setState("memory:chunkedUntil", at("13:00"));
    const llm = fakeLlm(() => good);
    // Scott is at the Mac on battery right now.
    store.activity.addSpans("mac", [{ kind: "active", app: "Safari", title: "x", started_at: at("17:58"), ended_at: at("18:00") }], NOW);
    store.activity.addSignal("mac", "power", "battery", NOW.toISOString());
    store.activity.addSignal("mac", "battery", "80", NOW.toISOString());
    const w = worker(store, llm);
    const r = await w.tick();
    expect(r?.chunked).toBeGreaterThan(0);
    expect(r?.skipped).toBe("you are using the Mac");
    expect(llm.calls).toHaveLength(0);

    // Away for 10 minutes: it runs, sequentially.
    const away = new Date(NOW.getTime() + 10 * 60_000);
    const w2 = worker(store, llm, null, () => away);
    await w2.tick();
    expect(llm.calls.length).toBeGreaterThan(0);
    expect(llm.maxInFlight()).toBe(1);
  });

  it("runs one episode while active when its raw data is about to expire", async () => {
    const store = openDb(":memory:");
    seedDay(store);
    store.setState("memory:chunkedUntil", at("13:00"));
    const later = new Date(NOW.getTime() + 38 * 3600_000);
    store.activity.addSpans("mac", [{ kind: "active", app: "Safari", title: "x", started_at: new Date(later.getTime() - 60_000).toISOString(), ended_at: later.toISOString() }], later);
    const llm = fakeLlm(() => good);
    const r = await worker(store, llm, null, () => later).tick();
    expect(r?.distilled).toBe(1);
  });
});

describe("searching memory", () => {
  function seeded() {
    const store = openDb(":memory:");
    const m = store.memory;
    const e1 = m.addNote({ text: "Talked with Dr Patel about the ECS612 essay extension; she said Friday is fine.", at: at("10:00", "2026-12-16"), day: "2026-12-16", origin: "user", people: ["Dr Patel"] });
    const e2 = m.addNote({ text: "Watched YouTube videos about guitar.", at: at("20:00", "2026-12-16"), day: "2026-12-16", origin: "user" });
    const e3 = m.addNote({ text: "도서관에서 과제를 했다", at: at("11:00", "2026-12-10"), day: "2026-12-10", origin: "user" });
    return { store, e1, e2, e3 };
  }

  it("parses time phrases and intents", () => {
    const { store } = seeded();
    const p = parseQuery(store, "what did I promise Dr Patel yesterday?", NOW, TZ);
    expect(p.from).toBe("2026-12-16T00:00:00.000Z");
    expect(p.to).toBe("2026-12-17T00:00:00.000Z");
    expect(p.intent).toBe("commitments");
    expect(p.entities.map((e) => e.name)).toEqual(["Dr Patel"]);
    expect(parseQuery(store, "where did I leave off on the essay", NOW, TZ).intent).toBe("left_off");
    expect(parseQuery(store, "what did I do last week", NOW, TZ).from).toBe("2026-12-07T00:00:00.000Z");
  });

  it("ranks by keywords, matches Korean by prefix, and survives FTS syntax in the question", async () => {
    const { store, e1, e3 } = seeded();
    const r = await searchMemory(store, null, "essay extension", { now: NOW, tz: TZ });
    expect(r.mode).toBe("fts");
    expect(r.results[0].id).toBe(`E${e1}`);
    expect((await searchMemory(store, null, "도서관", { now: NOW, tz: TZ })).results[0].id).toBe(`E${e3}`);
    await expect(searchMemory(store, null, 'essay" OR NEAR(* AND', { now: NOW, tz: TZ })).resolves.toBeTruthy();
    const yesterday = await searchMemory(store, null, "what did I do yesterday", { now: NOW, tz: TZ });
    expect(yesterday.results.map((x) => x.id)).not.toContain(`E${e3}`);
    expect(yesterday.results).toHaveLength(2);
  });

  it("uses embeddings when available and falls back to keywords when not", async () => {
    const { store, e1 } = seeded();
    const emb = fakeEmbedder();
    const w = worker(store, fakeLlm(), emb);
    expect(await w.embedBacklog()).toBe(3);
    const r = await searchMemory(store, emb, "my tutor", { now: NOW, tz: TZ });
    expect(r.mode).toBe("hybrid");
    expect(r.results[0].id).toBe(`E${e1}`);
    const down = await searchMemory(store, fakeEmbedder(true), "essay", { now: NOW, tz: TZ });
    expect(down.mode).toBe("fts");
    expect(down.results[0].id).toBe(`E${e1}`);
  });
});

describe("recall", () => {
  it("answers with citations limited to what it was shown", async () => {
    const store = openDb(":memory:");
    const id = store.memory.addNote({ text: "Dr Patel said the essay extension to Friday is fine.", at: at("10:00"), day: "2026-12-17", origin: "user" });
    const llm = fakeLlm(() => ({ answer: "Dr Patel agreed to Friday.", cited: [`E${id}`, "E999"], confident: true }));
    const r = await recall(store, llm, null, "what did Patel say about the extension", { now: NOW, tz: TZ });
    expect(r.answer).toBe("Dr Patel agreed to Friday.");
    expect(r.citations.map((c) => c.id)).toEqual([`E${id}`]);
    expect(llm.calls[0].opts?.priority).toBe("urgent");
  });

  it("does not call the model when nothing matches, and returns results when the model fails", async () => {
    const store = openDb(":memory:");
    const llm = fakeLlm(() => null);
    const none = await recall(store, llm, null, "what about quantum physics", { now: NOW, tz: TZ });
    expect(llm.calls).toHaveLength(0);
    expect(none.results).toHaveLength(0);
    store.memory.addNote({ text: "Quantum physics reading group on Monday", at: at("10:00"), day: "2026-12-17", origin: "user" });
    const r = await recall(store, llm, null, "quantum physics", { now: NOW, tz: TZ });
    expect(r.answer).toBeNull();
    expect(r.results).toHaveLength(1);
  });
});

describe("commitments", () => {
  it("links speech and mail tasks without new tasks, and the distiller restating one adds nothing", () => {
    const store = openDb(":memory:");
    const t1 = store.upsertTask({ title: "Email Dr Patel about the extension", due_at: null, source: "mac.speech", source_ref: "s:1" });
    recordCommitments(store, [{ title: "Email Dr Patel about the extension", due_at: null, evidence: "I need to email Dr Patel" }], [t1], {
      source: "speech",
      direction: "promised",
      said_at: at("14:10"),
    });
    const r = linkOrCreate(store, { text: "Email Dr Patel about the essay extension", direction: "promised", source: "memory", said_at: at("15:00"), episode_id: 5 });
    expect(r.created).toBe(false);
    expect(store.openTasks()).toHaveLength(1);
    expect(store.memory.commitments()).toHaveLength(1);
    expect(store.memory.commitments()[0].episode_id).toBe(5);
  });

  it("raises one digest a day for old undated promises", async () => {
    const { app, store, minuteCheck } = buildServer(openDb(":memory:"), fakeLlm(), { now: () => new Date("2026-12-17T11:00:00Z"), notifier: noNotifier, embedder: null });
    store.memory.addCommitment({ text: "Return the library book", direction: "promised", source: "speech", said_at: "2026-12-12T10:00:00Z" });
    await minuteCheck();
    await minuteCheck();
    const digests = store.listAlerts(false).filter((a) => a.kind === "commitment");
    expect(digests).toHaveLength(1);
    expect(digests[0].title).toContain("Return the library book");
    await app.close();
  });
});

describe("forgetting", () => {
  it("removes an episode with its search entries and keeps a tombstone so it is not cut again", async () => {
    const store = openDb(":memory:");
    seedDay(store);
    store.setState("memory:chunkedUntil", at("13:00"));
    const w = worker(store, fakeLlm((s) => (s.includes("private memory") ? good : null)));
    await w.tick(true);
    const [ep] = store.memory.episodes({ status: "distilled" });
    store.memory.forgetEpisode(ep.id);
    expect((await searchMemory(store, null, "Patel", { now: NOW, tz: TZ })).results.filter((r) => r.kind === "episode")).toHaveLength(0);
    expect(store.db.prepare(`SELECT COUNT(*) n FROM mem_facts WHERE episode_id=?`).get(ep.id)).toEqual({ n: 0 });
    store.setState("memory:chunkedUntil", at("13:00"));
    w.chunk();
    expect(store.memory.episodes().some((e) => e.started_at === ep.started_at)).toBe(false);
  });

  it("DELETE /activity also forgets memories, and retention keeps pinned ones", async () => {
    const t = new Date(at("15:00"));
    const { app, store } = buildServer(openDb(":memory:"), fakeLlm(), { now: () => t, notifier: noNotifier, embedder: null });
    const a = store.memory.addNote({ text: "just now", at: at("14:55"), day: "2026-12-17", origin: "user" });
    const res = await app.inject({ method: "DELETE", url: "/activity?minutes=15", headers: { authorization: "Bearer test-token" } });
    expect(res.json().deleted.memories).toBe(1);
    expect(store.memory.getEpisode(a)).toBeNull();

    const old = store.memory.addNote({ text: "old", at: "2026-01-01T10:00:00Z", day: "2026-01-01", origin: "user" });
    const pinned = store.memory.addNote({ text: "old pinned", at: "2026-01-01T11:00:00Z", day: "2026-01-01", origin: "user" });
    store.memory.updateEpisode(pinned, { pinned: 1 });
    store.memory.prune(t, 48, 90);
    expect(store.memory.getEpisode(old)).toBeNull();
    expect(store.memory.getEpisode(pinned)).not.toBeNull();
    await app.close();
  });
});

describe("memory routes", () => {
  const build = () => buildServer(openDb(":memory:"), fakeLlm(), { now: () => NOW, notifier: noNotifier, embedder: null });

  it("scopes tokens: memory token reads memory only, phone token only adds notes", async () => {
    const { app } = build();
    const mem = { authorization: "Bearer memory-token" };
    const phone = { authorization: "Bearer phone-token" };
    expect((await app.inject({ method: "GET", url: "/memory/search?q=x", headers: mem })).statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url: "/alerts", headers: mem })).statusCode).toBe(401);
    expect((await app.inject({ method: "DELETE", url: "/memory?date=2026-12-17", headers: mem })).statusCode).toBe(403);
    const note = await app.inject({ method: "POST", url: "/memory/note", headers: phone, payload: { text: "Parked on level 3, bay 42" } });
    expect(note.json().stored).toBe(true);
    expect((await app.inject({ method: "GET", url: "/memory/search?q=parked", headers: phone })).statusCode).toBe(401);
    const found = await app.inject({ method: "GET", url: "/memory/search?q=where%20did%20I%20park", headers: mem });
    expect(found.json().results[0].snippet).toContain("level 3");
    await app.close();
  });

  it("exports markdown and JSON, gives a context block, a day, and status", async () => {
    const { app, store } = build();
    const h = { authorization: "Bearer test-token" };
    await app.inject({ method: "POST", url: "/memory", headers: h, payload: { text: "Met Jisoo at the library to plan the group project", people: ["Jisoo"], place: "library" } });
    await app.inject({ method: "PUT", url: "/memory/profile", headers: h, payload: { text: "Studies Computer Science at QMUL" } });
    await app.inject({ method: "POST", url: "/commitments", headers: h, payload: { text: "Send Jisoo the project outline" } });
    const md = await app.inject({ method: "GET", url: "/memory/export?format=md", headers: h });
    expect(md.body).toContain("Met Jisoo");
    expect(md.body).toContain("Send Jisoo the project outline");
    const json = (await app.inject({ method: "GET", url: "/memory/export", headers: h })).json();
    expect(json.format).toBe("adhd-assistant-memory/1");
    expect(json.profile[0].text).toContain("QMUL");
    const ctx = (await app.inject({ method: "GET", url: "/memory/context", headers: h })).json();
    expect(ctx.context).toContain("Studies Computer Science");
    const day = (await app.inject({ method: "GET", url: "/memory/day?date=2026-12-17", headers: h })).json();
    expect(day.people).toEqual(["Jisoo"]);
    const ent = store.memory.entities({ kind: "person" })[0];
    const page = (await app.inject({ method: "GET", url: `/memory/entities/${ent.id}`, headers: h })).json();
    expect(page.commitments.map((c: { text: string }) => c.text)).toEqual(["Send Jisoo the project outline"]);
    const status = (await app.inject({ method: "GET", url: "/memory/status", headers: h })).json();
    expect(status.search).toBe("keywords");
    expect(status.open_commitments).toBe(1);
    const cid = store.memory.commitments()[0].id;
    await app.inject({ method: "POST", url: `/commitments/C${cid}/done`, headers: h });
    expect(store.openTasks()).toHaveLength(0);
    await app.close();
  });
});

describe("first-launch sweep sink", () => {
  it("stores people, courses and confident open loops; unsure ones stay facts", async () => {
    const store = openDb(":memory:");
    const sink = memorySink(store, () => NOW);
    const src = [{ source: "gmail", ref: "m1", at: at("09:00") }];
    await sink.remember({ kind: "person", key: "patel", title: "Dr Patel", detail: "ECS612 module lead", confidence: 0.9, sources: src });
    await sink.remember({ kind: "person", key: "patel", title: "Dr Patel", detail: "ECS612 module lead and tutor", confidence: 0.9, sources: src });
    await sink.remember({ kind: "course", key: "ecs612", title: "ECS612", detail: "Advanced Software", confidence: 0.9, sources: src });
    await sink.remember({ kind: "open_loop", key: "reply-sam", title: "Reply to Sam about the flat viewing", confidence: 0.8, sources: src });
    await sink.remember({ kind: "commitment", key: "maybe", title: "Maybe call mum", confidence: 0.3, sources: src });
    expect(store.memory.entities().map((e) => e.name).sort()).toEqual(["Dr Patel", "ECS612"]);
    expect(store.memory.profile().filter((f) => f.about === "Dr Patel")).toHaveLength(1);
    expect(store.memory.commitments().map((c) => c.text)).toEqual(["Reply to Sam about the flat viewing"]);
    expect(store.openTasks()).toHaveLength(1);
    const r = await searchMemory(store, null, "module lead", { now: NOW, tz: TZ });
    expect(r.results[0].snippet).toContain("Dr Patel");
  });
});

describe("MCP server", () => {
  async function connect(allowForget: boolean, fetchImpl: typeof fetch) {
    const server = buildMcpServer({ hubUrl: "http://127.0.0.1:8787", token: "memory-token", allowForget, fetchImpl });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test", version: "1" });
    await Promise.all([server.connect(a), client.connect(b)]);
    return client;
  }

  it("lists tools (forget only when allowed) and calls the hub with the memory token", async () => {
    const seen: Array<{ url: string; auth: string | null }> = [];
    const fetchImpl = (async (url: URL, init: RequestInit) => {
      seen.push({ url: String(url), auth: new Headers(init.headers).get("authorization") });
      return new Response(JSON.stringify({ mode: "fts", results: [{ id: "E1", at: "2026-12-17T10:00:00Z", title: "Essay", snippet: "Worked on essay", place: null }] }), {
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;
    const client = await connect(false, fetchImpl);
    const names = (await client.listTools()).tools.map((t) => t.name).sort();
    expect(names).toEqual(["add_memory", "get_day", "get_profile", "list_commitments", "recall", "search_memory"]);
    const res = await client.callTool({ name: "search_memory", arguments: { query: "essay yesterday" } });
    expect((res.content as Array<{ text: string }>)[0].text).toContain("[E1]");
    expect(seen[0].url).toBe("http://127.0.0.1:8787/memory/search?q=essay%20yesterday");
    expect(seen[0].auth).toBe("Bearer memory-token");
    const withForget = await connect(true, fetchImpl);
    expect((await withForget.listTools()).tools.map((t) => t.name)).toContain("forget");
  });

  it("says plainly when the hub is not running", async () => {
    const client = await connect(false, (async () => {
      throw new Error("ECONNREFUSED");
    }) as unknown as typeof fetch);
    const res = await client.callTool({ name: "recall", arguments: { question: "x" } });
    expect(res.isError).toBe(true);
    expect((res.content as Array<{ text: string }>)[0].text).toContain("not running");
  });
});

describe("ollama json options", () => {
  it("passes maxTokens to num_predict and runs urgent jobs before queued background ones", async () => {
    const { ollamaLlm } = await import("../src/agent/llm.js");
    const order: string[] = [];
    const bodies: Array<{ options: { num_predict: number } }> = [];
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    let first = true;
    const fetchImpl = (async (_u: URL, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      bodies.push(body);
      order.push(body.messages[1].content);
      if (first) {
        first = false;
        await gate;
      }
      return new Response(JSON.stringify({ message: { content: JSON.stringify({ title: "t", summary: "s", people: [], topics: [], facts: [], commitments: [], left_off: null, task_id: null, importance: 0.5 }) } }));
    }) as unknown as typeof fetch;
    const llm = ollamaLlm("http://x", "m", "m", fetchImpl);
    const p1 = llm.json("s", "bg1", Distilled, { maxTokens: 700 });
    const p2 = llm.json("s", "bg2", Distilled);
    const p3 = llm.json("s", "urgent", Distilled, { priority: "urgent" });
    release();
    await Promise.all([p1, p2, p3]);
    expect(order).toEqual(["bg1", "urgent", "bg2"]);
    expect(bodies[0].options.num_predict).toBe(700);
  });
});

// Keep Alerts import used for type-checking in editors.
void Alerts;
