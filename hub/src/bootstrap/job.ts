import type Database from "better-sqlite3";
import type { Store } from "../db.js";
import type { Llm } from "../agent/llm.js";
import type { MemorySink } from "./sink.js";

/** Thrown by a reader when its source can't be read yet (no permission, not connected). */
export class Unavailable extends Error {
  constructor(readonly reason: string) {
    super(reason);
  }
}

export interface SweepRecord {
  source: string;
  kind: string;
  ref: string;
  at: string;
  thread?: string | null;
  direction?: "in" | "out" | null;
  who?: string | null;
  title?: string | null;
  snippet?: string | null;
  meta?: unknown;
}

export interface JobContext {
  store: Store;
  db: Database.Database;
  now: () => Date;
  /** Saves records (upsert by source+ref). Called inside the step's transaction. */
  stage(records: SweepRecord[]): number;
  sink: MemorySink;
  llm: Llm;
  /** True when the model may run now (gate + hourly cap). Each call to useModel() counts one. */
  modelAllowed(): boolean;
  /** False when no local model is configured (then the model step is skipped entirely). */
  modelEnabled: boolean;
  useModel(): void;
  /** Whether this is the first sweep or a weekly refresh. */
  run: number;
  incremental: boolean;
  log: (msg: string) => void;
}

export interface StepResult<C = Record<string, unknown>> {
  cursor: C;
  done: number; // items handled so far for this job
  total?: number | null;
  finished: boolean;
  note?: string | null;
}

export interface Job<C = Record<string, unknown>> {
  id: string;
  label: string;
  /** Mac/permission sources are re-checked every few hours while blocked. */
  kind: "source" | "derive";
  /** Derive jobs wait for all sources to finish (or be blocked). */
  step(ctx: JobContext, cursor: C, mode: "full" | "light"): Promise<StepResult<C>>;
}

export const stageRecords = (db: Database.Database) => {
  const ins = db.prepare(
    `INSERT INTO sweep_records (source, kind, ref, at, thread, direction, who, title, snippet, meta)
     VALUES (@source, @kind, @ref, @at, @thread, @direction, @who, @title, @snippet, @meta)
     ON CONFLICT(source, ref) DO UPDATE SET at=excluded.at, thread=excluded.thread, direction=excluded.direction,
       who=excluded.who, title=excluded.title, snippet=COALESCE(excluded.snippet, sweep_records.snippet), meta=excluded.meta`,
  );
  return (records: SweepRecord[]) => {
    let n = 0;
    for (const r of records) {
      ins.run({
        source: r.source,
        kind: r.kind,
        ref: r.ref,
        at: r.at,
        thread: r.thread ?? null,
        direction: r.direction ?? null,
        who: r.who ?? null,
        title: r.title?.slice(0, 300) ?? null,
        snippet: r.snippet?.slice(0, 300) ?? null,
        meta: r.meta === undefined ? null : JSON.stringify(r.meta),
      });
      n++;
    }
    return n;
  };
};
