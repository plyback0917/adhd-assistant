import type { Store } from "../db.js";
import { ensureSchema } from "../tasks/hygiene.js";
import type { RankInput } from "./index.js";

/** Reads what rank() needs besides the tasks: kept flags, last-seen times and who is waiting. */
export function loadRankInput(store: Store, now: Date, tz: string): RankInput {
  ensureSchema(store.db);
  const kept = new Set<number>();
  const lastSeen = new Map<number, string>();
  for (const m of store.db.prepare(`SELECT task_id, auto, last_seen_at FROM task_meta`).all() as Array<{ task_id: number; auto: string | null; last_seen_at: string }>) {
    if (m.auto === "kept") kept.add(m.task_id);
    lastSeen.set(m.task_id, m.last_seen_at);
  }
  const people = new Map<number, { who: string | null; direction: "asked" | "promised"; said_at: string; source: string }>();
  const has = store.db.prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name='commitments'`).get();
  if (has) {
    const rows = store.db
      .prepare(`SELECT task_id, who, direction, said_at, source FROM commitments WHERE status='open' AND task_id IS NOT NULL ORDER BY said_at DESC`)
      .all() as Array<{ task_id: number; who: string | null; direction: "asked" | "promised"; said_at: string; source: string }>;
    for (const r of rows) if (!people.has(r.task_id)) people.set(r.task_id, { who: r.who, direction: r.direction, said_at: r.said_at, source: r.source });
  }
  return { now, tz, kept, lastSeen, people };
}
