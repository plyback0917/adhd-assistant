import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { Store } from "../db.js";
import type { Alerts } from "../sync/alerts.js";
import { dayBounds, dayIn } from "../tz.js";
import type { FocusStore, WorkSession } from "./store.js";

export interface FocusDeps {
  store: Store;
  focus: FocusStore;
  alerts: Alerts;
  now: () => Date;
  tz: () => string;
}

const StartBody = z.object({
  goal: z.string().trim().min(1).max(200),
  task_id: z.number().int().positive().nullish(),
  minutes: z.number().int().min(5).max(90).default(25),
  kind: z.enum(["with_me", "focus"]).default("with_me"),
  checkin_minutes: z.union([z.literal(0), z.literal(10), z.literal(15), z.literal(25)]).default(15),
});
const CheckinBody = z.object({
  answer: z.enum(["on_it", "drifted", "break", "done"]),
  note: z.string().trim().max(300).nullish(),
});
const EndBody = z.object({ note: z.string().trim().max(300).nullish() }).nullish();
const ExtendBody = z.object({ minutes: z.number().int().min(5).max(30).default(15) }).nullish();

/** Alerts that have been waiting since the session began (what "End" reveals). */
function heldSince(store: Store, startedAt: string): number {
  const row = store.db
    .prepare(
      `SELECT COUNT(*) AS n FROM alerts WHERE notified_at IS NULL AND seen_at IS NULL AND created_at >= ? AND kind NOT IN ('guess','reminder','leave')`,
    )
    .get(startedAt) as { n: number };
  return row.n;
}

/** The session as the app shows it: time left, whether a check-in is due, what has waited. */
export function sessionView(deps: Pick<FocusDeps, "store" | "focus">, s: WorkSession, now: Date) {
  const due = deps.focus.checkinDueAt(s);
  const total = Math.max(1, Math.round((Date.parse(s.planned_end_at) - Date.parse(s.started_at)) / 60_000));
  const left = Math.max(0, Math.round((Date.parse(s.planned_end_at) - now.getTime()) / 60_000));
  return {
    ...s,
    minutes_total: total,
    minutes_left: left,
    over: now.getTime() > Date.parse(s.planned_end_at),
    checkin_due: Boolean(due && due.getTime() <= now.getTime()),
    next_checkin_at: due?.toISOString() ?? null,
    on_break: deps.focus.onBreak(s, now),
    held: heldSince(deps.store, s.started_at),
    checkins: deps.focus.checkins(s.id).length,
  };
}

export function doneToday(deps: Pick<FocusDeps, "focus">, now: Date, tz: string, day = dayIn(now, tz)) {
  const [from, to] = dayBounds(day, tz);
  return deps.focus.done(from, to);
}

export function registerFocusRoutes(app: FastifyInstance, deps: FocusDeps) {
  const { focus, store, now } = deps;
  const id = (req: { params: unknown }) => Number((req.params as { id: string }).id);

  app.post("/focus/sessions", async (req, reply) => {
    const p = StartBody.safeParse(req.body ?? {});
    if (!p.success) return reply.code(400).send({ error: p.error.issues });
    const t = now();
    const s = focus.start({ ...p.data, checkin_minutes: p.data.kind === "focus" ? 0 : p.data.checkin_minutes }, t);
    return { session: sessionView(deps, s, t) };
  });

  app.get("/focus/sessions/current", async () => {
    const t = now();
    const s = focus.current(t);
    return { session: s ? sessionView(deps, s, t) : null };
  });

  app.get("/focus/sessions", async (req) => {
    const t = now();
    const day = String((req.query as { date?: string }).date ?? "") || dayIn(t, deps.tz());
    const [from, to] = dayBounds(day, deps.tz());
    return { sessions: focus.between(from, to) };
  });

  app.post("/focus/sessions/:id/checkins", async (req, reply) => {
    const p = CheckinBody.safeParse(req.body ?? {});
    if (!p.success) return reply.code(400).send({ error: p.error.issues });
    const s = focus.get(id(req));
    if (!s || s.ended_at) return reply.code(404).send({ error: "no running session" });
    const t = now();
    focus.checkin(s.id, p.data.answer, p.data.note ?? null, t);
    // A break opens the gate: anything held can come through now.
    if (p.data.answer === "break") void deps.alerts.flush();
    return { session: sessionView(deps, focus.get(s.id)!, t) };
  });

  app.post("/focus/sessions/:id/extend", async (req, reply) => {
    const p = ExtendBody.safeParse(req.body ?? {});
    const s = focus.extend(id(req), p.success ? (p.data?.minutes ?? 15) : 15);
    if (!s) return reply.code(404).send({ error: "no running session" });
    return { session: sessionView(deps, s, now()) };
  });

  app.post("/focus/sessions/:id/end", async (req, reply) => {
    const p = EndBody.safeParse(req.body ?? null);
    const before = focus.get(id(req));
    if (!before) return reply.code(404).send({ error: "no such session" });
    const t = now();
    const held = heldSince(store, before.started_at);
    const s = focus.end(before.id, t, p.success ? (p.data?.note ?? null) : null)!;
    const done = focus.done(s.started_at, new Date(t.getTime() + 1000).toISOString());
    void deps.alerts.flush();
    return { session: s, done, held };
  });

  app.post("/focus/sessions/:id/resume", async (req, reply) => {
    const t = now();
    const s = focus.resume(id(req), t);
    if (!s) return reply.code(404).send({ error: "can't resume that session" });
    return { session: sessionView(deps, s, t) };
  });

  app.get("/done", async (req) => {
    const t = now();
    const day = String((req.query as { date?: string }).date ?? "") || undefined;
    return { done: doneToday(deps, t, deps.tz(), day) };
  });

  // "Done today" also counts tasks marked done in the app; undo takes them back off.
  app.addHook("onResponse", async (req, reply) => {
    if (req.method !== "POST" || reply.statusCode >= 300) return;
    const url = req.routeOptions?.url;
    if (url !== "/tasks/:id/done" && url !== "/tasks/:id/reopen") return;
    const taskId = id(req);
    const task = store.getTask(taskId);
    if (!task) return;
    const t = now();
    if (url === "/tasks/:id/done") {
      const s = focus.current(t);
      focus.log({ at: t.toISOString(), kind: "task", task_id: taskId, title: task.title, session_id: s?.id ?? null });
    } else {
      focus.unlogTask(taskId, new Date(t.getTime() - 24 * 3600_000).toISOString());
    }
  });
}
