import type { FastifyInstance } from "fastify";
import type { Store } from "../db.js";
import { type TaskHygiene, cleanup, dropByHand, ensureSchema, keepTask, undoMerge } from "./hygiene.js";

export function registerTaskHygieneRoutes(app: FastifyInstance, deps: { store: Store; hygiene: TaskHygiene; now: () => Date }) {
  const { store, now } = deps;

  // POST /tasks/cleanup?dry=1 shows what would be merged, closed and dropped without changing anything.
  app.post("/tasks/cleanup", async (req) => {
    const dry = (req.query as { dry?: string }).dry === "1";
    return cleanup(store, now(), { dry });
  });

  app.get("/tasks/merges", async () => {
    ensureSchema(store.db);
    return store.db
      .prepare(
        `SELECT m.id, m.from_id, f.title AS from_title, m.into_id, i.title AS into_title, m.reason, m.at, m.undone_at
         FROM task_merges m LEFT JOIN tasks f ON f.id=m.from_id LEFT JOIN tasks i ON i.id=m.into_id
         ORDER BY m.id DESC LIMIT 500`,
      )
      .all();
  });

  app.post("/tasks/merges/:id/undo", async (req, reply) => {
    const ok = undoMerge(store, Number((req.params as { id: string }).id), now());
    return ok ? { ok } : reply.code(404).send({ error: "no such merge, or already undone" });
  });

  // Keep a task: reopen it and stop the automatic clean-up from merging, dropping or expiring it.
  app.post("/tasks/:id/keep", async (req, reply) => {
    const ok = keepTask(store, Number((req.params as { id: string }).id), now());
    return ok ? { ok } : reply.code(404).send({ error: "no such task" });
  });

  // "Not important": drops it and remembers why; undo with /tasks/:id/reopen or /keep.
  app.post("/tasks/:id/drop", async (req, reply) => {
    const ok = dropByHand(store, Number((req.params as { id: string }).id), now());
    return ok ? { ok } : reply.code(404).send({ error: "no such task" });
  });
}
