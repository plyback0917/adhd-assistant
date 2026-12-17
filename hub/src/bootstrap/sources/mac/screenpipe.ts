import path from "node:path";
import { isExcluded } from "../../../activity/privacy.js";
import { type Job, type SweepRecord, Unavailable } from "../../job.js";
import { type MacEnv, columns, openCopy, requireMac, tables } from "./env.js";

/**
 * What Screenpipe already recorded before the assistant existed: per day, which apps and windows
 * were on screen and for roughly how long. Only app and window names; the screen text stays in
 * Screenpipe.
 */
export function screenpipeSweep(env: MacEnv, opts: { days?: number } = {}): Job<{ day?: string; done?: number }> {
  return {
    id: "screenpipe",
    label: "Screenpipe history",
    kind: "source",
    async step(ctx, c) {
      requireMac(env);
      const file = path.join(env.home, ".screenpipe/db.sqlite");
      if (!env.exists(file)) throw new Unavailable("Screenpipe has no history yet");
      // The Screenpipe database can be large; only copy it while the Mac is otherwise quiet.
      const { db, close } = openCopy(env, file);
      try {
        if (!tables(db).includes("frames")) throw new Unavailable("Unknown Screenpipe format");
        const cols = columns(db, "frames");
        const appCol = cols.includes("app_name") ? "app_name" : null;
        const winCol = cols.includes("window_name") ? "window_name" : null;
        if (!appCol || !cols.includes("timestamp")) throw new Unavailable("Unknown Screenpipe format");
        const first = new Date(ctx.now().getTime() - (opts.days ?? 30) * 86400_000).toISOString().slice(0, 10);
        const today = ctx.now().toISOString().slice(0, 10);
        const day = c.day && c.day > first ? c.day : first;
        if (day > today) return { cursor: { day: today }, done: c.done ?? 0, finished: true };
        const next = new Date(Date.parse(`${day}T00:00:00Z`) + 86400_000).toISOString().slice(0, 10);
        const rows = db
          .prepare(
            `SELECT ${appCol} app, ${winCol ?? "NULL"} win, COUNT(*) frames, MIN(timestamp) first, MAX(timestamp) last
             FROM frames WHERE timestamp >= ? AND timestamp < ? AND ${appCol} IS NOT NULL
             GROUP BY ${appCol}, ${winCol ?? "1"} ORDER BY frames DESC LIMIT 300`,
          )
          .all(`${day}T00:00:00`, `${next}T00:00:00`) as Array<{ app: string; win: string | null; frames: number; first: string; last: string }>;
        const records: SweepRecord[] = rows
          .filter((r) => !isExcluded({ app: r.app, title: r.win }))
          .map((r) => ({
            source: "screenpipe",
            kind: "screen_day",
            ref: `${day}:${r.app}:${r.win ?? ""}`.slice(0, 400),
            at: new Date(r.first.endsWith("Z") || r.first.includes("+") ? r.first : `${r.first}Z`).toISOString(),
            who: r.app,
            title: r.win ?? r.app,
            meta: { frames: r.frames, last: r.last },
          }));
        ctx.stage(records);
        const done = (c.done ?? 0) + 1;
        if (next > today) return { cursor: { day: today, done: 0 }, done, finished: true };
        return { cursor: { day: next, done }, done, total: opts.days ?? 30, finished: false };
      } finally {
        close();
      }
    },
  };
}
