import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { Store } from "../db.js";
import { answer, evidenceFor, getEvidence, listCompletions, undoEvidence, undoTaskClose } from "./store.js";

const Answer = z.object({ answer: z.enum(["yes", "no"]) });

export function registerCompletionRoutes(app: FastifyInstance, deps: { store: Store; now: () => Date }) {
  const { store, now } = deps;
  const id = (req: { params: unknown }) => Number((req.params as { id: string }).id);

  // What got finished and why, plus "did you finish …?" questions still waiting.
  app.get("/completions", async (req) => {
    const days = Math.min(90, Math.max(1, Number((req.query as { days?: string }).days ?? 14) || 14));
    return listCompletions(store, new Date(now().getTime() - days * 86400_000).toISOString());
  });

  app.post("/completions/:id/answer", async (req, reply) => {
    const p = Answer.safeParse(req.body ?? {});
    if (!p.success) return reply.code(400).send({ error: "answer must be yes or no" });
    if (!getEvidence(store, id(req))) return reply.code(404).send({ error: "no such question" });
    return { ok: answer(store, id(req), p.data.answer === "yes", now()) };
  });

  app.post("/completions/:id/undo", async (req, reply) => {
    if (!getEvidence(store, id(req))) return reply.code(404).send({ error: "no such completion" });
    return { ok: undoEvidence(store, id(req), now()) };
  });

  // "Reopen" anywhere in the app on a task the assistant closed: same as Undo above, so it sticks.
  app.addHook("onResponse", async (req, reply) => {
    if (req.method !== "POST" || reply.statusCode >= 300) return;
    if (req.routeOptions?.url !== "/tasks/:id/reopen") return;
    const taskId = id(req);
    if (evidenceFor(store, taskId)) undoTaskClose(store, taskId, now());
  });
}
