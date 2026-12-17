import type { Job } from "../job.js";
import type { Fact, FactKind } from "../sink.js";
import { highlights } from "./highlights.js";
import { llmStep, type LlmCursor } from "./llm.js";
import { type DeriveOptions, coursesAndDeadlines, loopsAndCommitments, people, places, projects, routines, services } from "./rules.js";

const PHASES: Array<{ id: string; kinds: FactKind[]; run: (db: Parameters<typeof people>[0], o: DeriveOptions) => Fact[]; label: string }> = [
  { id: "people", kinds: ["person"], run: people, label: "Working out who matters" },
  { id: "loops", kinds: ["open_loop", "commitment"], run: loopsAndCommitments, label: "Finding loose ends" },
  { id: "courses", kinds: ["course", "deadline"], run: coursesAndDeadlines, label: "Courses and deadlines" },
  { id: "routines", kinds: ["routine"], run: routines, label: "Routines" },
  { id: "places", kinds: ["place"], run: (db) => places(db), label: "Places" },
  { id: "projects", kinds: ["project"], run: projects, label: "Projects" },
  { id: "services", kinds: ["service"], run: services, label: "Apps and services" },
];

/**
 * Turns what the sources found into people, deadlines, routines and so on, one kind per step.
 * Pure rules over SQLite; quick even on a year of mail.
 */
export function deriveJob(opts: () => Omit<DeriveOptions, "now">): Job<{ phase?: number }> {
  return {
    id: "derive",
    label: "Putting it together",
    kind: "derive",
    async step(ctx, c) {
      const i = c.phase ?? 0;
      const p = PHASES[i];
      if (!p) {
        ctx.store.setState("bootstrap.highlights", JSON.stringify(highlights(ctx.db, ctx.now())));
        return { cursor: {}, done: PHASES.length, total: PHASES.length, finished: true };
      }
      const o = { ...opts(), now: ctx.now() };
      const facts = p.run(ctx.db, o);
      // Anything this phase found last time but not now (answered email, finished course) goes stale.
      const keys = new Set(facts.map((f) => `${f.kind}|${f.key}`));
      const old = ctx.db
        .prepare(`SELECT id, kind, key FROM profile_entities WHERE origin='bootstrap' AND derived_by='rules' AND status='active' AND kind IN (${p.kinds.map(() => "?").join(",")})`)
        .all(...p.kinds) as Array<{ id: number; kind: string; key: string }>;
      const stale = ctx.db.prepare(`UPDATE profile_entities SET status='stale' WHERE id=?`);
      for (const r of old) if (!keys.has(`${r.kind}|${r.key}`)) stale.run(r.id);
      for (const f of facts) await ctx.sink.remember(f);
      ctx.store.setState("bootstrap.highlights", JSON.stringify(highlights(ctx.db, ctx.now())));
      return { cursor: { phase: i + 1 }, done: i + 1, total: PHASES.length, finished: false, note: p.label };
    },
  };
}

export function modelJob(): Job<LlmCursor> {
  return {
    id: "think",
    label: "Thinking it over (local model)",
    kind: "derive",
    async step(ctx, c) {
      const r = await llmStep(ctx, c);
      if (r.finished) ctx.store.setState("bootstrap.highlights", JSON.stringify(highlights(ctx.db, ctx.now())));
      return { cursor: r.cursor, done: r.cursor.done ?? 0, finished: r.finished, note: r.note };
    },
  };
}
