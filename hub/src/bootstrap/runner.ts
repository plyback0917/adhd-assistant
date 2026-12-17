import os from "node:os";
import type { Store } from "../db.js";
import type { Llm } from "../agent/llm.js";
import { type GateDecision, type GateInput, decide } from "./gate.js";
import { type Job, type JobContext, Unavailable, stageRecords } from "./job.js";
import type { MemorySink } from "./sink.js";

export type JobState = "pending" | "running" | "blocked" | "done" | "error";

interface JobRow {
  id: string;
  label: string;
  state: JobState;
  cursor: string;
  done: number;
  total: number | null;
  note: string | null;
  attempts: number;
  next_at: string | null;
  run: number;
  updated_at: string;
}

export interface RunnerOptions {
  store: Store;
  llm: Llm;
  sink: MemorySink;
  jobs: Job[];
  now?: () => Date;
  /** Gate inputs that come from outside SQLite (battery via pmset, load average). */
  readBattery?: () => Promise<{ onBattery: boolean; percent: number | null } | null>;
  loadavg?: () => number;
  cores?: number;
  modelEnabled?: boolean; // false when the provider isn't local
  modelPerHour?: number;
  fullDelayMs?: number;
  lightDelayMs?: number;
  refreshDays?: number;
  log?: (msg: string) => void;
}

const BLOCKED_RECHECK_MS = 6 * 3600_000;

/**
 * Runs the sweep's jobs one small step at a time on a single timer. Each step's records and
 * cursor are saved in one transaction, so a restart or sleep resumes exactly where it stopped.
 */
export class BootstrapRunner {
  private timer: NodeJS.Timeout | null = null;
  private stepping = false;
  private lastTick = Date.now();
  private lastGate: GateDecision = { mode: "light", reason: null, model: false };
  private rr = 0;
  private readonly now: () => Date;
  private readonly stage: (r: Parameters<ReturnType<typeof stageRecords>>[0]) => number;
  private stopped = true;
  private batteryCache: { at: number; v: { onBattery: boolean; percent: number | null } | null } | null = null;

  constructor(private readonly o: RunnerOptions) {
    this.now = o.now ?? (() => new Date());
    this.stage = stageRecords(o.store.db);
    this.ensureJobs();
  }

  private get db() {
    return this.o.store.db;
  }

  private ensureJobs() {
    const ins = this.db.prepare(
      `INSERT INTO bootstrap_jobs (id, label, state, updated_at) VALUES (?, ?, 'pending', ?)
       ON CONFLICT(id) DO UPDATE SET label=excluded.label`,
    );
    for (const j of this.o.jobs) ins.run(j.id, j.label, this.now().toISOString());
    if (!this.o.store.getState("bootstrap.started_at")) this.o.store.setState("bootstrap.started_at", this.now().toISOString());
  }

  private rows(): JobRow[] {
    return this.db.prepare(`SELECT * FROM bootstrap_jobs`).all() as JobRow[];
  }
  private row(id: string): JobRow {
    return this.db.prepare(`SELECT * FROM bootstrap_jobs WHERE id=?`).get(id) as JobRow;
  }
  private save(id: string, patch: Partial<JobRow>) {
    const cur = this.row(id);
    const next = { ...cur, ...patch, updated_at: this.now().toISOString() };
    this.db
      .prepare(
        `UPDATE bootstrap_jobs SET state=@state, cursor=@cursor, done=@done, total=@total, note=@note,
         attempts=@attempts, next_at=@next_at, run=@run, updated_at=@updated_at WHERE id=@id`,
      )
      .run(next);
  }

  start() {
    this.stopped = false;
    this.maybeRefresh();
    this.schedule(1000);
  }

  stop() {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  pause() {
    this.o.store.setState("bootstrap.user_paused", "1");
  }

  resume() {
    this.o.store.setState("bootstrap.user_paused", "0");
    this.poke();
  }

  /** Forget everything the sweep found and start again. */
  restart() {
    this.db.exec(
      `DELETE FROM sweep_records; DELETE FROM profile_entities WHERE origin='bootstrap';
       DELETE FROM profile_evidence WHERE entity_id NOT IN (SELECT id FROM profile_entities);`,
    );
    this.db.prepare(`UPDATE bootstrap_jobs SET state='pending', cursor='{}', done=0, total=NULL, note=NULL, attempts=0, next_at=NULL, run=1`).run();
    this.o.store.setState("bootstrap.completed_at", "");
    this.o.store.setState("bootstrap.started_at", this.now().toISOString());
    this.o.store.setState("bootstrap.user_paused", "0");
    this.poke();
  }

  /** A source may have become readable (Google connected, Full Disk Access granted): retry blocked jobs now. */
  poke() {
    this.db.prepare(`UPDATE bootstrap_jobs SET next_at=NULL, state=CASE WHEN state IN ('blocked','error') THEN 'pending' ELSE state END`).run();
    if (!this.stopped) this.schedule(200);
  }

  private schedule(ms: number) {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.tick(), ms);
    this.timer.unref?.();
  }

  /** Every refreshDays, sweep again from where the last run ended (only new things). */
  private maybeRefresh() {
    const done = this.o.store.getState("bootstrap.completed_at");
    const days = this.o.refreshDays ?? 7;
    if (!done || this.now().getTime() - Date.parse(done) < days * 86400_000) return;
    this.db
      .prepare(`UPDATE bootstrap_jobs SET state='pending', done=0, total=NULL, note=NULL, attempts=0, next_at=NULL, run=run+1`)
      .run();
    this.o.store.setState("bootstrap.completed_at", "");
  }

  async gate(): Promise<GateDecision> {
    const a = this.o.store.activity;
    const t = this.now();
    const fresh = (iso: string | undefined) => iso !== undefined && t.getTime() - Date.parse(iso) < 10 * 60_000;
    const power = a.latestSignal("power", "mac");
    const batt = a.latestSignal("battery", "mac");
    let onBattery: boolean | null = power && fresh(power.occurred_at) ? power.value === "battery" : null;
    let percent: number | null = batt && fresh(batt.occurred_at) && batt.value ? Number(batt.value) : null;
    if (onBattery === null && this.o.readBattery) {
      if (!this.batteryCache || Date.now() - this.batteryCache.at > 60_000) {
        this.batteryCache = { at: Date.now(), v: await this.o.readBattery().catch(() => null) };
      }
      if (this.batteryCache.v) ({ onBattery, percent } = this.batteryCache.v);
    }
    const last = a.lastSession("mac");
    const input: GateInput = {
      userPaused: this.o.store.getState("bootstrap.user_paused") === "1",
      capturePaused: a.pausedUntil(t) !== null,
      onBattery,
      percent,
      sessionKind: last?.kind ?? null,
      sessionEndedAgoS: last ? (t.getTime() - Date.parse(last.ended_at)) / 1000 : null,
      load1: (this.o.loadavg ?? (() => os.loadavg()[0]))(),
      cores: this.o.cores ?? os.cpus().length,
    };
    this.lastGate = decide(input);
    return this.lastGate;
  }

  private modelCalls(): number[] {
    const hourAgo = this.now().getTime() - 3600_000;
    try {
      return (JSON.parse(this.o.store.getState("bootstrap.llm_calls") ?? "[]") as number[]).filter((x) => x > hourAgo);
    } catch {
      return [];
    }
  }

  private context(job: Job, run: number, model: boolean): JobContext {
    return {
      store: this.o.store,
      db: this.db,
      now: this.now,
      stage: this.stage,
      sink: this.o.sink,
      llm: this.o.llm,
      run,
      incremental: run > 1,
      modelEnabled: this.o.modelEnabled !== false,
      modelAllowed: () => model && this.o.modelEnabled !== false && this.modelCalls().length < (this.o.modelPerHour ?? 12),
      useModel: () => this.o.store.setState("bootstrap.llm_calls", JSON.stringify([...this.modelCalls(), this.now().getTime()])),
      log: (m) => this.o.log?.(`bootstrap ${job.id}: ${m}`),
    };
  }

  /** Picks the next job that can run, sources first (round robin), then derive jobs in order. */
  private pick(): Job | null {
    const t = this.now().getTime();
    const rows = new Map(this.rows().map((r) => [r.id, r]));
    const ready = (j: Job) => {
      const r = rows.get(j.id);
      if (!r) return false;
      if (r.next_at && Date.parse(r.next_at) > t) return false;
      if (r.state === "blocked" || r.state === "error") return !r.next_at || Date.parse(r.next_at) <= t;
      return r.state === "pending" || r.state === "running";
    };
    const sources = this.o.jobs.filter((j) => j.kind === "source");
    for (let i = 0; i < sources.length; i++) {
      const j = sources[(this.rr + i) % sources.length];
      if (ready(j)) {
        this.rr = (this.rr + i + 1) % sources.length;
        return j;
      }
    }
    const sourcesSettled = sources.every((j) => {
      const s = rows.get(j.id)?.state;
      return s === "done" || s === "blocked" || s === "error";
    });
    if (!sourcesSettled) return null;
    return this.o.jobs.find((j) => j.kind === "derive" && ready(j)) ?? null;
  }

  /** One step of one job. Exposed for tests. Returns false when there was nothing to do. */
  async step(): Promise<boolean> {
    if (this.stepping) return true;
    this.stepping = true;
    try {
      const g = await this.gate();
      if (g.mode === "paused") return false;
      const job = this.pick();
      if (!job) {
        this.checkComplete();
        return false;
      }
      const r = this.row(job.id);
      const ctx = this.context(job, r.run, g.model);
      let cursor: Record<string, unknown> = {};
      try {
        cursor = JSON.parse(r.cursor || "{}");
      } catch {
        cursor = {};
      }
      try {
        const res = await job.step(ctx, cursor, g.mode === "full" ? "full" : "light");
        this.db.transaction(() =>
          this.save(job.id, {
            state: res.finished ? "done" : "running",
            cursor: JSON.stringify(res.cursor),
            done: res.done,
            total: res.total ?? r.total,
            note: res.note ?? null,
            attempts: 0,
            next_at: null,
          }),
        )();
        // A source finishing after derive already ran (e.g. permission granted later) re-runs derive.
        if (res.finished && job.kind === "source") {
          this.db
            .prepare(`UPDATE bootstrap_jobs SET state='pending', cursor='{}', done=0 WHERE id IN (${this.o.jobs.filter((j) => j.kind === "derive").map(() => "?").join(",") || "''"}) AND state='done'`)
            .run(...this.o.jobs.filter((j) => j.kind === "derive").map((j) => j.id));
        }
      } catch (err) {
        if (err instanceof Unavailable) {
          this.save(job.id, {
            state: "blocked",
            note: err.reason,
            next_at: new Date(this.now().getTime() + BLOCKED_RECHECK_MS).toISOString(),
          });
        } else {
          const attempts = r.attempts + 1;
          const status = (err as { status?: number }).status;
          this.save(job.id, {
            state: attempts >= 8 ? "error" : r.state === "pending" ? "pending" : "running",
            attempts,
            note: status === 429 ? "Google asked us to slow down" : String((err as Error).message ?? err).slice(0, 200),
            next_at: new Date(this.now().getTime() + Math.min(3600_000, 15_000 * 2 ** attempts)).toISOString(),
          });
          this.o.log?.(`bootstrap ${job.id} failed: ${(err as Error).message}`);
        }
      }
      return true;
    } finally {
      this.stepping = false;
    }
  }

  private checkComplete() {
    const rows = this.rows();
    const settled = rows.every((r) => r.state === "done" || r.state === "blocked" || r.state === "error");
    if (settled && !this.o.store.getState("bootstrap.completed_at")) {
      this.o.store.setState("bootstrap.completed_at", this.now().toISOString());
      // Mail snippets were only kept for the model; they go once the sweep is done.
      this.db.exec(`UPDATE sweep_records SET snippet=NULL WHERE snippet IS NOT NULL`);
    }
  }

  private async tick() {
    if (this.stopped) return;
    const gap = Date.now() - this.lastTick;
    this.lastTick = Date.now();
    if (gap > 5 * 60_000) this.maybeRefresh();
    let worked = false;
    try {
      worked = await this.step();
    } catch (err) {
      this.o.log?.(`bootstrap tick failed: ${(err as Error).message}`);
    }
    const g = this.lastGate;
    const delay = !worked
      ? 60_000
      : g.mode === "full"
        ? (this.o.fullDelayMs ?? 2000)
        : (this.o.lightDelayMs ?? 30_000);
    this.schedule(delay);
  }

  status() {
    const rows = this.rows();
    const byId = new Map(rows.map((r) => [r.id, r]));
    const completed = this.o.store.getState("bootstrap.completed_at") || null;
    const userPaused = this.o.store.getState("bootstrap.user_paused") === "1";
    const anyBlockedOnly = rows.every((r) => r.state === "done" || r.state === "blocked" || r.state === "error");
    const state = completed && anyBlockedOnly ? "done" : userPaused || this.lastGate.mode === "paused" ? "paused" : rows.some((r) => r.state !== "pending") ? "running" : "idle";
    const counts = Object.fromEntries(
      (this.db.prepare(`SELECT kind, COUNT(*) n FROM profile_entities WHERE status='active' GROUP BY kind`).all() as Array<{ kind: string; n: number }>).map(
        (r) => [r.kind, r.n],
      ),
    );
    const kinds = ["person", "commitment", "course", "deadline", "routine", "place", "project", "open_loop", "service"];
    let highlights: string[] = [];
    try {
      highlights = JSON.parse(this.o.store.getState("bootstrap.highlights") ?? "[]");
    } catch {
      highlights = [];
    }
    return {
      state,
      reason: state === "paused" || state === "running" ? (userPaused ? "Paused" : this.lastGate.reason) : null,
      started_at: this.o.store.getState("bootstrap.started_at"),
      completed_at: completed,
      updated_at: rows.map((r) => r.updated_at).sort().pop() ?? null,
      sources: this.o.jobs
        .filter((j) => j.kind === "source")
        .map((j) => {
          const r = byId.get(j.id)!;
                    // "skipped" = can't be read yet (needs permission or a sign-in); the note says why.
          return { id: j.id, label: j.label, state: r.state === "blocked" ? "skipped" : r.state, done: r.done, total: r.total, note: r.note };
        }),
      analysis: this.o.jobs
        .filter((j) => j.kind === "derive")
        .map((j) => ({ id: j.id, label: j.label, state: byId.get(j.id)!.state, note: byId.get(j.id)!.note })),
      found: Object.fromEntries(kinds.map((k) => [k, counts[k] ?? 0])),
      highlights,
    };
  }
}
