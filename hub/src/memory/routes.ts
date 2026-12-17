import type { FastifyInstance, FastifyReply } from "fastify";
import { z } from "zod";
import type { Llm } from "../agent/llm.js";
import type { Store } from "../db.js";
import { dayBounds, dayIn } from "../tz.js";
import { linkOrCreate } from "./commitments.js";
import type { MemoryWorker } from "./distill.js";
import type { Embedder } from "./embed.js";
import { contextBlock, dayMemory, exportJson, exportMarkdown } from "./export.js";
import { recall } from "./recall.js";
import { searchMemory } from "./search.js";
import type { DocKind, EntityKind } from "./store.js";

export interface MemoryRouteDeps {
  store: Store;
  llm: Llm;
  embedder: Embedder | null;
  worker: MemoryWorker;
  now: () => Date;
  tz: () => string;
}

const Iso = z.string().datetime({ offset: true });
const Day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const bad = (reply: FastifyReply, error: unknown) => reply.code(400).send({ error });
const idOf = (s: string, prefix: string) => {
  const m = s.trim().toUpperCase().match(new RegExp(`^${prefix}?(\\d+)$`));
  return m ? Number(m[1]) : null;
};

/**
 * Life memory for the menu, the iPhone, the main app and other AI tools (through the MCP server).
 * Routes under /memory and /commitments are the only ones MEMORY_TOKEN can reach.
 */
export function registerMemoryRoutes(app: FastifyInstance, { store, llm, embedder, worker, now, tz }: MemoryRouteDeps) {
  const m = store.memory;

  const SearchQ = z.object({
    q: z.string().min(1).max(500),
    from: Iso.optional(),
    to: Iso.optional(),
    kinds: z.string().optional(),
    limit: z.coerce.number().int().min(1).max(50).optional(),
  });
  app.get("/memory/search", async (req, reply) => {
    const p = SearchQ.safeParse(req.query);
    if (!p.success) return bad(reply, p.error.issues);
    const kinds = p.data.kinds?.split(",").filter((k): k is DocKind => ["episode", "fact", "commitment"].includes(k));
    const r = await searchMemory(store, embedder, p.data.q, { from: p.data.from, to: p.data.to, kinds, limit: p.data.limit, now: now(), tz: tz() });
    return { mode: r.mode, range: { from: r.parsed.from, to: r.parsed.to }, intent: r.parsed.intent, results: r.results };
  });

  app.post("/memory/recall", async (req, reply) => {
    const p = z.object({ q: z.string().min(1).max(500), answer: z.boolean().optional() }).safeParse(req.body);
    if (!p.success) return bad(reply, p.error.issues);
    return recall(store, llm, embedder, p.data.q, { now: now(), tz: tz(), answer: p.data.answer });
  });

  app.get("/memory/day", async (req, reply) => {
    const d = (req.query as { date?: string }).date;
    if (d && !Day.safeParse(d).success) return bad(reply, "date=YYYY-MM-DD");
    return dayMemory(store, d ?? dayIn(now(), tz()), tz());
  });

  app.get("/memory/episodes", async (req, reply) => {
    const p = z
      .object({ from: Iso.optional(), to: Iso.optional(), before: Iso.optional(), entity: z.coerce.number().int().optional(), limit: z.coerce.number().int().min(1).max(500).optional() })
      .safeParse(req.query);
    if (!p.success) return bad(reply, p.error.issues);
    return m.episodes({ from: p.data.from, to: p.data.to, before: p.data.before, entityId: p.data.entity, limit: p.data.limit ?? 50 }).map((e) => ({
      ...e,
      stats: JSON.parse(e.stats),
    }));
  });

  app.get("/memory/episodes/:id", async (req, reply) => {
    const id = idOf((req.params as { id: string }).id, "E");
    const e = id ? m.getEpisode(id) : null;
    if (!e || e.status === "forgotten") return reply.code(404).send({ error: "no such memory" });
    return {
      ...e,
      stats: JSON.parse(e.stats),
      entities: m.entitiesFor(e.id),
      facts: m.factsFor(e.id),
      commitments: store.db.prepare(`SELECT * FROM commitments WHERE episode_id=?`).all(e.id),
    };
  });

  app.patch("/memory/episodes/:id", async (req, reply) => {
    const id = idOf((req.params as { id: string }).id, "E");
    const p = z
      .object({ title: z.string().min(1).max(200).optional(), summary: z.string().max(2000).optional(), pinned: z.boolean().optional(), left_off: z.string().max(400).nullable().optional() })
      .safeParse(req.body);
    if (!p.success) return bad(reply, p.error.issues);
    const e = id ? m.getEpisode(id) : null;
    if (!e || e.status === "forgotten") return reply.code(404).send({ error: "no such memory" });
    const { pinned, ...rest } = p.data;
    // A memory Scott corrected by hand is never overwritten by the model.
    m.updateEpisode(e.id, { ...rest, ...(pinned === undefined ? {} : { pinned: pinned ? 1 : 0 }), ...(rest.title || rest.summary ? { status: "distilled", model: "you" } : {}) });
    return m.getEpisode(e.id);
  });

  const NoteBody = z.object({
    text: z.string().min(1).max(4000),
    at: Iso.optional(),
    title: z.string().max(200).optional(),
    people: z.array(z.string().min(1).max(120)).max(20).optional(),
    tags: z.array(z.string().min(1).max(120)).max(20).optional(),
    place: z.string().max(120).optional(),
  });
  const addNote = (body: unknown, origin: string, reply: FastifyReply) => {
    const p = NoteBody.safeParse(body);
    if (!p.success) return bad(reply, p.error.issues);
    if (store.activity.pausedUntil(now()) && origin === "phone") return { stored: false, paused: true };
    const at = p.data.at ? new Date(p.data.at).toISOString() : now().toISOString();
    const id = m.addNote({ text: p.data.text, at, day: dayIn(new Date(at), tz()), origin, title: p.data.title, people: p.data.people, topics: p.data.tags, place: p.data.place });
    return { id: `E${id}`, stored: true };
  };
  app.post("/memory", async (req, reply) => addNote(req.body, (req.headers["x-memory-origin"] as string | undefined)?.slice(0, 20) || "user", reply));
  // The iPhone's write-only "remember this" (Action Button / Siri / Shortcut).
  app.post("/memory/note", async (req, reply) => addNote(req.body, "phone", reply));

  app.delete("/memory/episodes/:id", async (req, reply) => {
    const id = idOf((req.params as { id: string }).id, "E");
    const e = id ? m.getEpisode(id) : null;
    if (!e) return reply.code(404).send({ error: "no such memory" });
    m.forgetEpisode(e.id);
    // ?raw=1 also deletes the screen, speech and timeline data the memory came from.
    if ((req.query as { raw?: string }).raw === "1" && e.kind === "auto") store.activity.deleteRange(e.started_at, e.ended_at, now());
    store.db.pragma("wal_checkpoint(TRUNCATE)");
    return { forgotten: `E${e.id}` };
  });

  app.delete("/memory/facts/:id", async (req, reply) => {
    const id = idOf((req.params as { id: string }).id, "F");
    if (!id || !m.deleteFact(id)) return reply.code(404).send({ error: "no such fact" });
    return { forgotten: `F${id}` };
  });

  // DELETE /memory?date=YYYY-MM-DD, ?from=&to=, or ?entity=<id>
  app.delete("/memory", async (req, reply) => {
    const q = req.query as { date?: string; from?: string; to?: string; entity?: string };
    if (q.entity) return { forgotten_episodes: m.forgetEntity(Number(q.entity)) };
    if (q.date && Day.safeParse(q.date).success) {
      const [from, to] = dayBounds(q.date, tz());
      return { forgotten_episodes: m.forgetRange(from, to) };
    }
    if (q.from && q.to && Iso.safeParse(q.from).success && Iso.safeParse(q.to).success) return { forgotten_episodes: m.forgetRange(q.from, q.to) };
    return bad(reply, "date=YYYY-MM-DD, from=&to= or entity=<id> is required");
  });

  app.get("/memory/entities", async (req) => {
    const q = req.query as { kind?: string; q?: string; limit?: string };
    const kind = ["person", "place", "topic"].includes(q.kind ?? "") ? (q.kind as EntityKind) : undefined;
    return m.entities({ kind, q: q.q, limit: Math.min(500, Number(q.limit ?? 100)) });
  });

  // A person (or place, or topic) page: when last seen, the memories, and open promises about them.
  app.get("/memory/entities/:id", async (req, reply) => {
    const ent = m.getEntity(Number((req.params as { id: string }).id));
    if (!ent) return reply.code(404).send({ error: "no such entity" });
    const episodes = m.episodes({ entityId: ent.id, limit: 50 });
    const name = ent.norm;
    const commitments = m.commitments({ status: "open" }).filter((c) => `${c.text} ${c.who ?? ""}`.toLowerCase().includes(name));
    const facts = m.profile().filter((f) => f.about && f.about.toLowerCase() === ent.name.toLowerCase());
    return { ...ent, aliases: JSON.parse(ent.aliases), episodes, commitments, facts };
  });

  app.get("/memory/profile", async () => m.profile());
  app.put("/memory/profile", async (req, reply) => {
    const p = z.object({ text: z.string().min(1).max(500), about: z.string().max(120).optional() }).safeParse(req.body);
    if (!p.success) return bad(reply, p.error.issues);
    return { id: `F${m.addFact({ kind: "profile", text: p.data.text, about: p.data.about ?? null, at: now().toISOString(), origin: "user" })}` };
  });
  app.delete("/memory/profile/:id", async (req, reply) => {
    const id = idOf((req.params as { id: string }).id, "F");
    if (!id || !m.deleteFact(id)) return reply.code(404).send({ error: "no such line" });
    return { ok: true };
  });

  // ---------- commitments ----------

  app.get("/commitments", async (req) => {
    const q = req.query as { status?: string; from?: string; to?: string; direction?: string };
    const status = (["open", "done", "dropped", "all"].includes(q.status ?? "") ? q.status : "open") as "open";
    return m.commitments({ status, from: q.from, to: q.to, direction: q.direction });
  });
  app.post("/commitments", async (req, reply) => {
    const p = z
      .object({ text: z.string().min(3).max(300), who: z.string().max(120).optional(), due_at: Iso.optional(), direction: z.enum(["promised", "asked"]).default("promised") })
      .safeParse(req.body);
    if (!p.success) return bad(reply, p.error.issues);
    const r = linkOrCreate(store, { ...p.data, source: "manual", said_at: now().toISOString() }, "manual");
    return { id: `C${r.id}`, created: r.created };
  });
  const setStatus = (status: "done" | "dropped") => async (req: { params: unknown }, reply: FastifyReply) => {
    const id = idOf((req.params as { id: string }).id, "C");
    const c = id ? m.getCommitment(id) : null;
    if (!c) return reply.code(404).send({ error: "no such commitment" });
    m.setCommitmentStatus(c.id, status);
    if (c.task_id) store.setTaskStatus(c.task_id, status);
    return { ok: true };
  };
  app.post("/commitments/:id/done", setStatus("done"));
  app.post("/commitments/:id/drop", setStatus("dropped"));

  // ---------- portability and status ----------

  app.get("/memory/export", async (req, reply) => {
    const q = req.query as { format?: string; from?: string; to?: string };
    if (q.format === "md") return reply.type("text/markdown; charset=utf-8").send(exportMarkdown(store, tz(), q.from, q.to));
    return exportJson(store, q.from, q.to);
  });

  app.get("/memory/context", async (req) => {
    const max = Math.min(20000, Math.max(500, Number((req.query as { max_chars?: string }).max_chars ?? 4000)));
    return { context: contextBlock(store, now(), tz(), max) };
  });

  app.get("/memory/status", async () => {
    const docs = store.db.prepare(`SELECT COUNT(*) n, SUM(embedding IS NOT NULL) e FROM mem_docs`).get() as { n: number; e: number | null };
    return {
      episodes: m.countByStatus(),
      docs: docs.n,
      embedded: docs.e ?? 0,
      search: embedder && embedder.available() ? "hybrid" : "keywords",
      embed_model: embedder?.model ?? null,
      chunked_until: store.getState("memory:chunkedUntil"),
      last_run: worker.lastRun,
      next: worker.gate(),
      open_commitments: m.commitments({ status: "open" }).length,
    };
  });

  app.post("/memory/distill/run", async () => (await worker.tick(true)) ?? { busy: true });
}
