import Fastify from "fastify";
import { z } from "zod";
import { config } from "./config.js";
import { openDb } from "./db.js";
import { syncMoodle } from "./connectors/moodle.js";
import { type Llm, defaultLlm } from "./agent/llm.js";

export function buildServer(store = openDb(config.dbPath), llm: Llm = defaultLlm()) {
  const app = Fastify({ logger: true });

  // Every route needs the shared token, so only your own devices can talk to the hub.
  app.addHook("onRequest", async (req, reply) => {
    if (req.url === "/health") return;
    if (!config.hubToken || req.headers.authorization !== `Bearer ${config.hubToken}`) {
      return reply.code(401).send({ error: "unauthorized" });
    }
  });

  app.get("/health", async () => ({ ok: true }));

  const EventBody = z.object({
    source: z.string().min(1),
    occurred_at: z.string().datetime({ offset: true }),
    app: z.string().nullish(),
    window: z.string().nullish(),
    url: z.string().nullish(),
    text: z.string().min(1).max(20000),
  });

  // The Mac app posts batches of captured activity here.
  app.post("/events", async (req, reply) => {
    const parsed = z.array(EventBody).max(100).safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.issues });
    const ids: number[] = [];
    for (const e of parsed.data) {
      const id = store.addEvent(e);
      ids.push(id);
      // Triage in the background so the Mac app never waits on the model.
      llm
        .triage(e, new Date().toISOString())
        .then((t) => {
          if (!t) return;
          store.setTriage(id, t);
          for (const task of t.tasks) {
            store.upsertTask({
              title: task.title,
              due_at: task.due_at,
              source: e.source,
              source_ref: `event:${id}:${task.title}`,
              notes: task.evidence,
            });
          }
        })
        .catch((err) => app.log.error({ err, id }, "triage failed"));
    }
    return { stored: ids.length };
  });

  app.get("/tasks", async () =>
    store.openTasks().map((t) => ({ ...t, resume: store.latestResumePoint(t.id) })),
  );

  const ResumeBody = z.object({
    task_id: z.number().int(),
    captured_at: z.string().datetime({ offset: true }),
    app: z.string().nullable(),
    document: z.string().nullable(),
    location: z.string().nullable(),
    progress: z.string().nullable(),
    context: z.array(z.string()).max(50),
    summary: z.string().min(1),
  });
  app.post("/resume-points", async (req, reply) => {
    const parsed = ResumeBody.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.issues });
    return { id: store.addResumePoint(parsed.data) };
  });

  app.post("/tasks/:id/done", async (req) => {
    store.setTaskStatus(Number((req.params as { id: string }).id), "done");
    return { ok: true };
  });

  // Repeated clicks share one plan; a fresh plan is written at most every 10 minutes.
  let planCache: { at: number; plan: Promise<string> } | null = null;
  app.get("/plan/today", async (req) => {
    const fresh = (req.query as { fresh?: string }).fresh === "1";
    if (!fresh && planCache && Date.now() - planCache.at < 10 * 60_000) return { plan: await planCache.plan };
    const since = new Date(Date.now() - 24 * 3600_000).toISOString();
    const recent = store
      .recentEvents(since, 40)
      .map((e) => `${e.occurred_at} ${e.app ?? e.source}: ${e.window ?? ""}`.trim());
    const plan = llm.plan({
      now: new Date().toISOString(),
      timezone: config.timezone,
      tasks: store.openTasks().map((t) => ({ ...t, resume: store.latestResumePoint(t.id) })),
      recentActivity: recent,
    });
    planCache = { at: Date.now(), plan };
    plan.catch(() => (planCache = null));
    return { plan: await plan };
  });

  app.post("/sync/moodle", async (_req, reply) => {
    if (!config.moodleIcalUrl) return reply.code(400).send({ error: "MOODLE_ICAL_URL is not set" });
    return { synced: await syncMoodle(store, config.moodleIcalUrl) };
  });

  return { app, store, llm };
}

// Start the server and the QMplus poller when run directly.
if (import.meta.url === `file://${process.argv[1]}`) {
  const { app, store, llm } = buildServer();
  if (config.moodleIcalUrl) {
    const poll = () =>
      syncMoodle(store, config.moodleIcalUrl)
        .then((n) => app.log.info(`QMplus: synced ${n} deadlines`))
        .catch((err) => app.log.error({ err }, "QMplus sync failed"));
    poll();
    setInterval(poll, config.moodlePollMinutes * 60_000);
  }
  app.log.info(`Model provider: ${llm.name}`);
  await app.listen({ port: config.port, host: "0.0.0.0" });
}
