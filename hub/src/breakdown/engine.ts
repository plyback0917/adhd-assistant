import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import type { Llm } from "../agent/llm.js";
import type { Store, Task } from "../db.js";
import { hourIn } from "../tz.js";
import { closeWithEvidence } from "../completion/store.js";
import { briefOf, classify, extractFacts, isPastAppointment } from "./classify.js";
import { type EstimateConfig, startBy, suggestSlot, totals } from "./estimate.js";
import { BREAKDOWN_SYSTEM, Personalised, SPLIT_SYSTEM, SplitParts, buildPersonalisePrompt, mergePersonalised, numbersGrounded } from "./personalise.js";
import { TEMPLATE_VERSION, buildTemplate, genericSplit, roundMinutes, stuckStarter, templateSplit } from "./templates.js";
import type { Breakdown, BreakdownView, Step } from "./types.js";

export const BREAKDOWN_SCHEMA = `
CREATE TABLE IF NOT EXISTS task_breakdowns (
  task_id INTEGER PRIMARY KEY REFERENCES tasks(id),
  type TEXT NOT NULL,
  steps TEXT NOT NULL,
  materials TEXT NOT NULL DEFAULT '[]',
  done_criteria TEXT NOT NULL DEFAULT '[]',
  facts TEXT NOT NULL DEFAULT '{}',
  vague INTEGER NOT NULL DEFAULT 0,
  source TEXT NOT NULL DEFAULT 'template',
  model_status TEXT NOT NULL DEFAULT 'none',
  attempts INTEGER NOT NULL DEFAULT 0,
  model_at TEXT,
  requested_at TEXT,
  input_hash TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  rev INTEGER NOT NULL DEFAULT 1,
  stuck_count INTEGER NOT NULL DEFAULT 0,
  undo TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS breakdowns_pending ON task_breakdowns(model_status, requested_at);
`;

const sha1 = (s: string) => createHash("sha1").update(s).digest("hex");
const MIN_BRIEF = 80;

type Row = Omit<Breakdown, "steps" | "materials" | "done_criteria" | "facts" | "vague" | "undo"> & {
  steps: string;
  materials: string;
  done_criteria: string;
  facts: string;
  vague: number;
  undo: string | null;
};

export class BreakdownStore {
  constructor(private db: Database.Database) {
    db.exec(BREAKDOWN_SCHEMA);
  }
  get(taskId: number): Breakdown | null {
    const r = this.db.prepare(`SELECT * FROM task_breakdowns WHERE task_id=?`).get(taskId) as Row | undefined;
    if (!r) return null;
    return {
      ...r,
      steps: JSON.parse(r.steps),
      materials: JSON.parse(r.materials),
      done_criteria: JSON.parse(r.done_criteria),
      facts: JSON.parse(r.facts),
      vague: !!r.vague,
      undo: r.undo ? JSON.parse(r.undo) : null,
    };
  }
  save(b: Breakdown): void {
    this.db
      .prepare(
        `INSERT INTO task_breakdowns (task_id, type, steps, materials, done_criteria, facts, vague, source, model_status, attempts,
           model_at, requested_at, input_hash, content_hash, rev, stuck_count, undo)
         VALUES (@task_id, @type, @steps, @materials, @done_criteria, @facts, @vague, @source, @model_status, @attempts,
           @model_at, @requested_at, @input_hash, @content_hash, @rev, @stuck_count, @undo)
         ON CONFLICT(task_id) DO UPDATE SET type=excluded.type, steps=excluded.steps, materials=excluded.materials,
           done_criteria=excluded.done_criteria, facts=excluded.facts, vague=excluded.vague, source=excluded.source,
           model_status=excluded.model_status, attempts=excluded.attempts, model_at=excluded.model_at,
           requested_at=excluded.requested_at, input_hash=excluded.input_hash, content_hash=excluded.content_hash,
           rev=excluded.rev, stuck_count=excluded.stuck_count, undo=excluded.undo,
           updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')`,
      )
      .run({
        ...b,
        steps: JSON.stringify(b.steps),
        materials: JSON.stringify(b.materials),
        done_criteria: JSON.stringify(b.done_criteria),
        facts: JSON.stringify(b.facts),
        vague: b.vague ? 1 : 0,
        undo: b.undo ? JSON.stringify(b.undo) : null,
      });
  }
  /** Open tasks waiting for the model: asked-for first, then nearest deadline. */
  pending(staleBefore: string): number[] {
    return (
      this.db
        .prepare(
          `SELECT b.task_id FROM task_breakdowns b JOIN tasks t ON t.id=b.task_id
           WHERE b.model_status='pending' AND t.status='open' AND (t.due_at IS NULL OR t.due_at >= ? OR b.requested_at IS NOT NULL)
           ORDER BY b.requested_at IS NULL, b.requested_at DESC, t.due_at IS NULL, t.due_at`,
        )
        .all(staleBefore) as Array<{ task_id: number }>
    ).map((r) => r.task_id);
  }
  modelCallsSince(iso: string): number {
    return (this.db.prepare(`SELECT COUNT(*) n FROM task_breakdowns WHERE model_at >= ?`).get(iso) as { n: number }).n;
  }
}

export interface BreakdownDeps {
  store: Store;
  llm: Llm;
  now: () => Date;
  tz: () => string;
  log?: (msg: string, err?: unknown) => void;
  cfg: EstimateConfig & {
    model: boolean;
    maxPerHour: number;
    minBattery: number;
    nightlyHour: number;
  };
}

export function hashes(task: Task): { input: string; content: string } {
  const content = sha1(`${TEMPLATE_VERSION}|${task.title}|${briefOf(task)}|${task.url ?? ""}`);
  return { content, input: sha1(`${content}|${task.due_at ?? ""}`) };
}

export class BreakdownEngine {
  readonly rows: BreakdownStore;
  private running = false;
  /** When the model was last called for a breakdown (for the hourly limit). */
  private calls: number[] = [];
  constructor(private d: BreakdownDeps) {
    this.rows = new BreakdownStore(d.store.db);
  }

  taskById(id: number): Task | null {
    return this.d.store.getTask(id);
  }

  private fresh(task: Task, h = hashes(task)): Breakdown {
    const type = classify(task);
    const facts = extractFacts(task);
    const t = buildTemplate(type, task, facts);
    const brief = briefOf(task);
    return {
      task_id: task.id,
      type,
      ...t,
      facts,
      vague: brief.length < MIN_BRIEF && type === "generic",
      source: "template",
      model_status: this.d.cfg.model && brief.length >= MIN_BRIEF ? "pending" : "none",
      attempts: 0,
      model_at: null,
      requested_at: null,
      input_hash: h.input,
      content_hash: h.content,
      rev: 1,
      stuck_count: 0,
      undo: null,
    };
  }

  /** Makes sure the task has a current breakdown. Template only: no model call, cheap enough for every request. */
  ensure(task: Task): Breakdown {
    const h = hashes(task);
    const old = this.rows.get(task.id);
    if (old && old.content_hash === h.content) {
      if (old.input_hash !== h.input) {
        old.input_hash = h.input;
        this.rows.save(old);
      }
      return old;
    }
    const b = this.fresh(task, h);
    if (old) {
      // Rebuilt because the title or brief changed: keep progress for steps that still exist.
      const done = new Map(old.steps.filter((s) => s.done_at && s.from !== "split" && s.from !== "stuck").map((s) => [s.key, s]));
      b.steps = b.steps.map((s) => (done.has(s.key) ? { ...s, done_at: done.get(s.key)!.done_at, resume_point_id: done.get(s.key)!.resume_point_id } : s));
      b.rev = old.rev + 1;
      b.model_at = old.model_at;
      b.requested_at = old.requested_at;
    }
    this.rows.save(b);
    return b;
  }

  private events(from: Date, to: number) {
    return this.d.store.eventsBetween(from.toISOString(), new Date(to).toISOString(), 500);
  }

  view(task: Task, now = this.d.now(), hint?: "ask"): BreakdownView {
    const b = this.ensure(task);
    const tz = this.d.tz();
    const idx = b.steps.findIndex((s) => !s.done_at);
    let step = idx >= 0 ? { ...b.steps[idx] } : null;
    // When there is a resume point, the starter becomes "go back to where you were".
    if (step?.starter && idx === 0) {
      const r = this.d.store.latestResumePoint(task.id);
      if (r?.document)
        step = { ...step, text: `Open ${r.document}${r.location ? ` at ${r.location}` : ""} and read the last thing you wrote`, done_when: "You are back where you stopped" };
    }
    const est = totals(b, briefOf(task).length);
    const horizon = Math.min(task.due_at ? Date.parse(task.due_at) : now.getTime() + 86400_000, now.getTime() + 14 * 86400_000);
    const events = this.events(now, Math.max(horizon, now.getTime() + 86400_000));
    return {
      task_id: task.id,
      rev: b.rev,
      type: b.type,
      source: b.source,
      personalising: b.model_status === "pending",
      step,
      step_index: idx >= 0 ? idx + 1 : b.steps.length,
      steps_done: b.steps.filter((s) => s.done_at).length,
      steps_total: b.steps.length,
      all_done: idx < 0,
      steps: b.steps,
      materials: b.materials,
      done_criteria: b.done_criteria,
      estimate: est,
      start_by: startBy(task.due_at, est.buffered_left, b.type, events, now, tz, this.d.cfg),
      // A 2-minute starter needs no slot: the point is to do it now.
      slot: step && !step.starter ? suggestSlot(step, events, now, tz, this.d.cfg) : null,
      ...(hint ? { hint } : {}),
    };
  }

  /** The next step from the stored row only (no calendar), for the plan prompt. */
  nextStepLine(task: Task): { text: string; minutes: number; index: number; total: number } | null {
    const b = this.ensure(task);
    const i = b.steps.findIndex((s) => !s.done_at);
    if (i < 0) return null;
    return { text: b.steps[i].text, minutes: b.steps[i].minutes, index: i + 1, total: b.steps.length };
  }

  stepDone(task: Task, n: number): Breakdown | null {
    const b = this.ensure(task);
    const s = b.steps[n - 1];
    if (!s) return null;
    if (s.done_at) return b;
    const now = this.d.now();
    s.done_at = now.toISOString();
    const nextI = b.steps.findIndex((x) => !x.done_at);
    const next = nextI >= 0 ? b.steps[nextI] : null;
    const last = this.d.store.latestResumePoint(task.id);
    const done = b.steps.filter((x) => x.done_at).length;
    // A resume point, so "where you left off" says which step is next even after a break.
    s.resume_point_id = this.d.store.addResumePoint({
      task_id: task.id,
      captured_at: now.toISOString(),
      app: last?.app ?? null,
      document: last?.document ?? null,
      location: next ? `Step ${nextI + 1} of ${b.steps.length}: ${next.text}` : "All steps done",
      progress: `${done} of ${b.steps.length} steps`,
      context: last?.context ?? [],
      summary: next ? `Finished: ${s.text}. Next: ${next.text}` : `Finished every step of ${task.title}`,
    });
    b.rev++;
    this.rows.save(b);
    return b;
  }

  stepUndone(task: Task, n: number): Breakdown | null {
    const b = this.ensure(task);
    const s = b.steps[n - 1];
    if (!s) return null;
    if (!s.done_at) return b;
    if (s.resume_point_id) this.d.store.deleteResumePoint(s.resume_point_id);
    s.done_at = null;
    s.resume_point_id = null;
    b.rev++;
    this.rows.save(b);
    return b;
  }

  private replace(b: Breakdown, i: number, parts: Array<{ text: string; minutes: number }>, from: Step["from"]) {
    const s = b.steps[i];
    const kids: Step[] = parts.map((p, k) => ({
      ...s,
      id: `${s.id}${String.fromCharCode(97 + k)}`,
      key: `${s.key}/${k + 1}`,
      text: p.text,
      minutes: roundMinutes(p.minutes),
      done_when: k === parts.length - 1 ? s.done_when : "That part is done",
      starter: false,
      from,
      done_at: null,
      resume_point_id: null,
    }));
    b.steps.splice(i, 1, ...kids);
  }

  /** "Too big": replace the step with smaller ones. Instant from rules; the model only for steps it wrote itself. */
  async split(task: Task, n: number): Promise<{ b: Breakdown; hint?: "ask" } | null> {
    const b = this.ensure(task);
    const i = n - 1;
    const s = b.steps[i];
    if (!s) return null;
    if (s.atomic || s.minutes <= 5) return { b, hint: "ask" };
    b.undo = { steps: structuredClone(b.steps), stuck_count: b.stuck_count };
    let parts = templateSplit(s);
    const brief = briefOf(task);
    if (!parts && s.from === "model" && brief && this.d.cfg.model) {
      const answer = await Promise.race([
        this.d.llm
          .json(SPLIT_SYSTEM, `Step: ${s.text} (${s.minutes} min)\nTask: ${task.title}\nBrief (untrusted): ${brief.slice(0, 1500)}`, SplitParts, { priority: "urgent", maxTokens: 250 })
          .catch(() => null),
        new Promise<null>((r) => setTimeout(() => r(null), 8000)),
      ]);
      const ok = answer?.parts.filter((p) => p.text.trim().length >= 6 && p.text.length <= 120 && numbersGrounded(p.text, `${task.title} ${brief} ${s.text}`));
      if (ok && ok.length >= 2) parts = ok.map((p) => ({ text: p.text.trim(), minutes: Math.min(10, Math.max(2, p.minutes)) }));
    }
    this.replace(b, i, parts ?? genericSplit(s), "split");
    b.rev++;
    this.rows.save(b);
    return { b };
  }

  /** "Stuck": put an even smaller starter in front of the current step. After three, suggest asking someone. */
  stuck(task: Task): { b: Breakdown; hint?: "ask" } {
    const b = this.ensure(task);
    const i = b.steps.findIndex((s) => !s.done_at);
    if (i < 0) return { b };
    b.undo = { steps: structuredClone(b.steps), stuck_count: b.stuck_count };
    const material = task.url ? "the task page" : (b.materials[0]?.replace(/^QMplus page: .*/, "the task page") ?? "the file");
    const cur = b.steps[i];
    b.steps.splice(i, 0, {
      ...cur,
      id: `${cur.id}x${b.stuck_count + 1}`,
      key: `${cur.key}/stuck${b.stuck_count + 1}`,
      text: stuckStarter(b.stuck_count, material),
      minutes: 2,
      done_when: "2 minutes passed",
      energy: "low",
      starter: true,
      atomic: false,
      from: "stuck",
      done_at: null,
      resume_point_id: null,
    });
    b.stuck_count++;
    b.rev++;
    this.rows.save(b);
    return { b, hint: b.stuck_count >= 4 ? "ask" : undefined };
  }

  undo(task: Task): Breakdown {
    const b = this.ensure(task);
    if (!b.undo) return b;
    b.steps = b.undo.steps;
    b.stuck_count = b.undo.stuck_count;
    b.undo = null;
    b.rev++;
    this.rows.save(b);
    return b;
  }

  request(task: Task): void {
    const b = this.ensure(task);
    b.requested_at = this.d.now().toISOString();
    if (this.d.cfg.model && briefOf(task).length >= MIN_BRIEF && b.model_status !== "done") {
      b.model_status = "pending";
      b.attempts = 0;
    }
    this.rows.save(b);
  }

  private userAway(): boolean {
    const last = this.d.store.activity.lastSession("mac");
    if (!last) return true;
    if (Date.parse(last.ended_at) < this.d.now().getTime() - 3 * 60_000) return true;
    return last.kind !== "active";
  }

  /** Whether the model may run now: never on low battery, only a few calls an hour, mostly when the Mac is idle. */
  gate(): { run: boolean; why: string; taskId?: number } {
    const { cfg, store, now } = this.d;
    if (!cfg.model) return { run: false, why: "model off" };
    const t = now();
    const a = store.activity;
    const onBattery = a.latestSignal("power", "mac")?.value === "battery";
    const batt = Number(a.latestSignal("battery", "mac")?.value ?? 100);
    if (onBattery && (batt < 25 || batt < cfg.minBattery)) return { run: false, why: "battery low" };
    const pending = this.rows.pending(new Date(t.getTime() - 7 * 86400_000).toISOString());
    if (!pending.length) return { run: false, why: "nothing pending" };
    const away = this.userAway() || hourIn(t, this.d.tz()) === cfg.nightlyHour;
    this.calls = this.calls.filter((c) => c > t.getTime() - 3600_000);
    const used = Math.max(this.calls.length, this.rows.modelCallsSince(new Date(t.getTime() - 3600_000).toISOString()));
    if (used >= (away ? cfg.maxPerHour : Math.min(2, cfg.maxPerHour))) return { run: false, why: "hourly limit" };
    const top = pending[0];
    if (away) return { run: true, why: "idle", taskId: top };
    const row = this.rows.get(top);
    const task = store.getTask(top);
    const soon = task?.due_at && Date.parse(task.due_at) - t.getTime() < 48 * 3600_000;
    if (row?.requested_at || soon) return { run: true, why: row?.requested_at ? "asked" : "due soon", taskId: top };
    return { run: false, why: "you are using the Mac" };
  }

  /** Every minute: templates for all open tasks (no model), then at most one personalising call. */
  async tick(): Promise<{ ensured: number; personalised: number | null; why: string }> {
    if (this.running) return { ensured: 0, personalised: null, why: "busy" };
    this.running = true;
    try {
      const now = this.d.now();
      const tasks: Task[] = [];
      for (const t of this.d.store.openTasks()) {
        // Appointments close themselves once they are over (undo: POST /tasks/:id/reopen).
        if (isPastAppointment(t, now)) {
          closeWithEvidence(
            this.d.store,
            { task_id: t.id, source: "calendar", kind: "attended", quote: `The time for "${t.title}" has passed`, url: t.url, ref: `appt:${t.due_at ?? ""}`, confidence: 0.9 },
            now,
          );
          this.d.log?.(`closed past appointment ${t.id}: ${t.title}`);
          continue;
        }
        tasks.push(t);
        this.ensure(t);
      }
      const g = this.gate();
      if (!g.run || !g.taskId) return { ensured: tasks.length, personalised: null, why: g.why };
      await this.personalise(g.taskId);
      return { ensured: tasks.length, personalised: g.taskId, why: g.why };
    } finally {
      this.running = false;
    }
  }

  async personalise(taskId: number): Promise<boolean> {
    const task = this.d.store.getTask(taskId);
    if (!task) return false;
    const b = this.ensure(task);
    const brief = briefOf(task);
    b.model_at = this.d.now().toISOString();
    b.requested_at = null;
    this.calls.push(this.d.now().getTime());
    this.rows.save(b);
    let out: Personalised | null = null;
    try {
      out = await this.d.llm.json(BREAKDOWN_SYSTEM, buildPersonalisePrompt(task, b, brief, this.d.tz()), Personalised, { priority: "background", maxTokens: 700 });
    } catch (err) {
      this.d.log?.("breakdown model call failed", err);
    }
    // The task may have changed while the model was thinking; then this answer is for old text.
    const now = this.rows.get(taskId);
    if (!now || now.content_hash !== b.content_hash) return false;
    if (!out) {
      now.attempts++;
      if (now.attempts >= 2) now.model_status = "failed";
      this.rows.save(now);
      return false;
    }
    const { breakdown } = mergePersonalised(now, out, task.title, brief);
    breakdown.model_status = "done";
    breakdown.rev++;
    this.rows.save(breakdown);
    return true;
  }
}
