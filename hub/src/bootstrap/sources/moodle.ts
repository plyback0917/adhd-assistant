import type { Job } from "../job.js";

/** QMplus work the hub already syncs (calendar link and the QMplus API reader in sites/moodle). */
export function moodleSweep(opts: { configured: () => boolean }): Job<Record<string, never>> {
  return {
    id: "moodle",
    label: "QMplus deadlines",
    kind: "source",
    async step(ctx) {
      const rows = ctx.db
        .prepare(`SELECT id, title, due_at, status, url, updated_at FROM tasks WHERE source='moodle'`)
        .all() as Array<{ id: number; title: string; due_at: string | null; status: string; url: string | null; updated_at: string }>;
      if (!rows.length && !opts.configured()) {
        const { Unavailable } = await import("../job.js");
        throw new Unavailable("QMplus not connected yet");
      }
      ctx.stage(
        rows.map((r) => ({
          source: "moodle",
          kind: "task",
          ref: String(r.id),
          at: r.due_at ?? r.updated_at,
          title: r.title,
          meta: { due: r.due_at, status: r.status, url: r.url, course: r.title.includes(":") ? r.title.split(":")[0].trim() : null },
        })),
      );
      return { cursor: {}, done: rows.length, total: rows.length, finished: true };
    },
  };
}
