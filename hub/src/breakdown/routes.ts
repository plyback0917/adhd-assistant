import type { FastifyInstance, FastifyReply } from "fastify";
import type { BreakdownEngine } from "./engine.js";

/** Step-by-step progress on a task. Every change returns the new view; undo is a second call, never a confirm. */
export function registerBreakdownRoutes(app: FastifyInstance, deps: { engine: BreakdownEngine }) {
  const { engine } = deps;
  const p = (req: { params: unknown }) => req.params as { id: string; n?: string };
  const load = (req: { params: unknown }, reply: FastifyReply) => {
    const task = engine.taskById(Number(p(req).id));
    if (!task) {
      void reply.code(404).send({ error: "no such task" });
      return null;
    }
    return task;
  };
  // A phone replaying an old tap after the list changed (a split) must not tick the wrong step.
  const stale = (req: { body: unknown }, rev: number) => {
    const sent = (req.body as { rev?: unknown } | null)?.rev;
    return typeof sent === "number" && sent !== rev;
  };

  app.get("/tasks/:id/breakdown", async (req, reply) => {
    const task = load(req, reply);
    return task && engine.view(task);
  });

  app.post("/tasks/:id/steps/:n/done", async (req, reply) => {
    const task = load(req, reply);
    if (!task) return;
    const before = engine.ensure(task);
    if (stale(req, before.rev)) return reply.code(409).send({ error: "changed", breakdown: engine.view(task) });
    if (!engine.stepDone(task, Number(p(req).n))) return reply.code(404).send({ error: "no such step" });
    return engine.view(task);
  });

  app.delete("/tasks/:id/steps/:n/done", async (req, reply) => {
    const task = load(req, reply);
    if (!task) return;
    if (!engine.stepUndone(task, Number(p(req).n))) return reply.code(404).send({ error: "no such step" });
    return engine.view(task);
  });

  app.post("/tasks/:id/steps/:n/split", async (req, reply) => {
    const task = load(req, reply);
    if (!task) return;
    const before = engine.ensure(task);
    if (stale(req, before.rev)) return reply.code(409).send({ error: "changed", breakdown: engine.view(task) });
    const r = await engine.split(task, Number(p(req).n));
    if (!r) return reply.code(404).send({ error: "no such step" });
    return engine.view(task, undefined, r.hint);
  });

  app.post("/tasks/:id/stuck", async (req, reply) => {
    const task = load(req, reply);
    if (!task) return;
    const r = engine.stuck(task);
    return engine.view(task, undefined, r.hint);
  });

  app.post("/tasks/:id/breakdown/undo", async (req, reply) => {
    const task = load(req, reply);
    if (!task) return;
    engine.undo(task);
    return engine.view(task);
  });

  app.post("/tasks/:id/breakdown/refresh", async (req, reply) => {
    const task = load(req, reply);
    if (!task) return;
    engine.request(task);
    return { ok: true };
  });
}
