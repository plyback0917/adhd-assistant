import type Database from "better-sqlite3";
import type { Store } from "../db.js";
import type { Alerts } from "../sync/alerts.js";
import { FOCUS_SCHEMA } from "../focus/store.js";
import { hourIn } from "../tz.js";
import type { CompletionKind } from "./detect.js";

/**
 * How the assistant knows what's finished. Every automatic close goes through closeWithEvidence,
 * which keeps the proof (where it was seen, the words, a link), puts the task in "Done", and can be
 * undone. Evidence it isn't sure about becomes one yes/no question instead of a close.
 */
export const COMPLETION_SCHEMA = `
CREATE TABLE IF NOT EXISTS completion_evidence (
  id INTEGER PRIMARY KEY,
  task_id INTEGER,                  -- not the primary key, so task merges move these rows too
  commitment_id INTEGER,
  source TEXT NOT NULL,             -- moodle, gmail.receipt, gmail.sent, whatsapp.sent, imessage.sent, screen, web, calendar, steps, checkin
  kind TEXT NOT NULL,               -- submitted, paid, booked, ordered, sent, attended, confirmed, steps_done, said_done
  quote TEXT, url TEXT, ref TEXT,
  confidence REAL NOT NULL,
  state TEXT NOT NULL,              -- closed, asked, yes, no, undone, noted
  at TEXT NOT NULL,
  decided_at TEXT,
  UNIQUE(task_id, source, ref)
);
CREATE INDEX IF NOT EXISTS completion_task ON completion_evidence(task_id, state);
CREATE INDEX IF NOT EXISTS completion_at ON completion_evidence(at);
`;

export interface Evidence {
  task_id: number;
  commitment_id?: number | null;
  source: string;
  kind: CompletionKind;
  quote?: string | null;
  url?: string | null;
  /** Stable id of the proof within its source (a message id, a page id), so it's counted once. */
  ref?: string | null;
  confidence: number;
}

export interface EvidenceRow extends Required<Omit<Evidence, "commitment_id">> {
  id: number;
  commitment_id: number | null;
  state: "closed" | "asked" | "yes" | "no" | "undone" | "noted";
  at: string;
  decided_at: string | null;
}

export const COMPLETION_CFG = {
  auto: Number(process.env.COMPLETION_AUTO ?? 0.85),
  ask: Number(process.env.COMPLETION_ASK ?? 0.55),
  asksPerDay: Number(process.env.COMPLETION_ASKS_PER_DAY ?? 3),
};

/** Checked every call (cheap): a rolled-back dry run can drop tables created inside it. */
export function ensureCompletionSchema(db: Database.Database) {
  if (db.prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name='completion_evidence'`).get()) return;
  db.exec(COMPLETION_SCHEMA);
  db.exec(FOCUS_SCHEMA); // done_log lives with focus sessions
}

const AUTO_LINE = /\n?\[auto\] Done [^\n]*/g;

/** Scott undid an automatic close, or answered "no": never close this task on its own again. */
export function isVetoed(store: Store, taskId: number): boolean {
  ensureCompletionSchema(store.db);
  return Boolean(
    store.db.prepare(`SELECT 1 FROM completion_evidence WHERE task_id=? AND state IN ('undone','no') LIMIT 1`).get(taskId),
  );
}

function insert(store: Store, e: Evidence, state: EvidenceRow["state"], now: Date): number | null {
  const r = store.db
    .prepare(
      `INSERT INTO completion_evidence (task_id, commitment_id, source, kind, quote, url, ref, confidence, state, at, decided_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(task_id, source, ref) DO NOTHING`,
    )
    .run(
      e.task_id,
      e.commitment_id ?? null,
      e.source,
      e.kind,
      e.quote?.slice(0, 240) ?? null,
      e.url ?? null,
      e.ref ?? `${e.source}:${now.toISOString()}`,
      e.confidence,
      state,
      now.toISOString(),
      state === "closed" || state === "noted" ? now.toISOString() : null,
    );
  return r.changes ? Number(r.lastInsertRowid) : null;
}

function logDone(store: Store, taskId: number, title: string, now: Date) {
  const recent = store.db
    .prepare(`SELECT 1 FROM done_log WHERE kind='task' AND task_id=? AND at >= ?`)
    .get(taskId, new Date(now.getTime() - 12 * 3600_000).toISOString());
  if (recent) return;
  store.db
    .prepare(`INSERT INTO done_log (at, kind, task_id, title, session_id) VALUES (?, 'task', ?, ?, NULL)`)
    .run(now.toISOString(), taskId, title);
}

/**
 * The one way the assistant closes a task by itself. Returns false when the task isn't open or
 * Scott vetoed automatic closes for it (then the evidence is kept as a note).
 */
export function closeWithEvidence(store: Store, e: Evidence, now: Date): boolean {
  ensureCompletionSchema(store.db);
  const t = store.getTask(e.task_id);
  if (!t || t.status !== "open") return false;
  if (isVetoed(store, t.id)) {
    insert(store, e, "noted", now);
    return false;
  }
  store.db.transaction(() => {
    store.setTaskStatus(t.id, "done");
    insert(store, e, "closed", now);
    logDone(store, t.id, t.title, now);
  })();
  return true;
}

/** Keeps proof for a task that's already done (e.g. closed by hand), so "Done" can say why. */
export function noteEvidence(store: Store, e: Evidence, now: Date) {
  ensureCompletionSchema(store.db);
  insert(store, e, "noted", now);
}

/** Questions asked today, to keep within the daily budget. */
function askedToday(store: Store, now: Date): number {
  return (
    store.db
      .prepare(`SELECT COUNT(*) AS n FROM completion_evidence WHERE state IN ('asked','yes','no') AND at >= ?`)
      .get(new Date(now.getTime() - 24 * 3600_000).toISOString()) as { n: number }
  ).n;
}

/**
 * Evidence with a confidence: sure enough closes (with undo), unsure asks once, weak is noted.
 * A vetoed task is never closed automatically again; it can still be asked about.
 */
export function propose(
  store: Store,
  alerts: Alerts | null,
  e: Evidence,
  now: Date,
  opts: { tz?: string; quiet?: boolean } = {},
): "closed" | "asked" | "noted" | "skipped" {
  ensureCompletionSchema(store.db);
  const t = store.getTask(e.task_id);
  if (!t) return "skipped";
  if (t.status !== "open") {
    noteEvidence(store, e, now);
    return "noted";
  }
  const vetoed = isVetoed(store, t.id);
  if (e.confidence >= COMPLETION_CFG.auto && !vetoed) return closeWithEvidence(store, e, now) ? "closed" : "skipped";
  if (e.confidence >= COMPLETION_CFG.ask) {
    // One open question per task.
    const open = store.db.prepare(`SELECT 1 FROM completion_evidence WHERE task_id=? AND state='asked'`).get(t.id);
    if (open) {
      insert(store, e, "noted", now);
      return "noted";
    }
    const id = insert(store, e, "asked", now);
    if (id === null) return "skipped";
    const hour = opts.tz ? hourIn(now, opts.tz) : 12;
    const inHours = hour >= 9 && hour < 22;
    const withinBudget = askedToday(store, now) <= COMPLETION_CFG.asksPerDay;
    if (alerts && inHours && withinBudget) {
      alerts.raise({
        kind: "done-check",
        severity: "normal",
        title: `Did you finish "${t.title.slice(0, 80)}"?`,
        body: e.quote ? `Saw: "${e.quote.slice(0, 140)}"` : null,
        url: "/app/#done",
        dedupe_key: `done-check:${id}`,
        silent: opts.quiet,
      });
    }
    return "asked";
  }
  insert(store, e, "noted", now);
  return "noted";
}

export function getEvidence(store: Store, id: number): EvidenceRow | null {
  ensureCompletionSchema(store.db);
  return (store.db.prepare(`SELECT * FROM completion_evidence WHERE id=?`).get(id) as EvidenceRow | undefined) ?? null;
}

/** "Yes, it's done" closes the task; "no" keeps it open and stops further automatic closes. */
export function answer(store: Store, id: number, yes: boolean, now: Date): boolean {
  const ev = getEvidence(store, id);
  if (!ev || ev.state !== "asked") return false;
  store.db.transaction(() => {
    store.db.prepare(`UPDATE completion_evidence SET state=?, decided_at=? WHERE id=?`).run(yes ? "yes" : "no", now.toISOString(), id);
    store.db.prepare(`UPDATE alerts SET seen_at=COALESCE(seen_at, ?) WHERE dedupe_key=?`).run(now.toISOString(), `done-check:${id}`);
    if (yes && ev.task_id) {
      const t = store.getTask(ev.task_id);
      if (t && t.status === "open") {
        store.setTaskStatus(t.id, "done");
        logDone(store, t.id, t.title, now);
      }
    }
  })();
  return true;
}

/**
 * Undo of an automatic close: reopens the task (and promises the close finished), drops it from
 * "Done", strips the "[auto] Done" note so the hourly clean-up can't re-close it, and records the veto.
 */
export function undoTaskClose(store: Store, taskId: number, now: Date): boolean {
  ensureCompletionSchema(store.db);
  const last = store.db
    .prepare(`SELECT * FROM completion_evidence WHERE task_id=? AND state IN ('closed','yes') ORDER BY id DESC LIMIT 1`)
    .get(taskId) as EvidenceRow | undefined;
  const t = store.getTask(taskId);
  if (!t) return false;
  store.db.transaction(() => {
    if (t.status !== "open") store.setTaskStatus(taskId, "open");
    if (last) store.db.prepare(`UPDATE completion_evidence SET state='undone', decided_at=? WHERE id=?`).run(now.toISOString(), last.id);
    else insert(store, { task_id: taskId, source: "manual", kind: "said_done", ref: `undo:${now.toISOString()}`, confidence: 0 }, "undone", now);
    if (t.notes?.includes("[auto] Done")) {
      store.db.prepare(`UPDATE tasks SET notes=? WHERE id=?`).run(t.notes.replace(AUTO_LINE, "").trim() || null, taskId);
    }
    store.db.prepare(`DELETE FROM done_log WHERE kind='task' AND task_id=? AND at >= ?`).run(taskId, new Date(now.getTime() - 7 * 86400_000).toISOString());
    // The commitments trigger closed them with the task; bring them back too.
    const hasCommitments = store.db.prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name='commitments'`).get();
    if (hasCommitments) {
      store.db
        .prepare(`UPDATE commitments SET status='open', updated_at=? WHERE task_id=? AND status='done'`)
        .run(now.toISOString(), taskId);
    }
  })();
  return true;
}

export function undoEvidence(store: Store, id: number, now: Date): boolean {
  const ev = getEvidence(store, id);
  if (!ev?.task_id) return false;
  return undoTaskClose(store, ev.task_id, now);
}

export interface CompletionView {
  id: number;
  task_id: number | null;
  title: string;
  state: EvidenceRow["state"];
  source: string;
  kind: string;
  quote: string | null;
  url: string | null;
  confidence: number;
  at: string;
}

/** What got finished (with the proof) and what's waiting for a yes/no, newest first. */
export function listCompletions(store: Store, sinceIso: string): { done: CompletionView[]; check: CompletionView[] } {
  ensureCompletionSchema(store.db);
  const rows = store.db
    .prepare(
      `SELECT e.*, COALESCE(t.title, '') AS title FROM completion_evidence e LEFT JOIN tasks t ON t.id=e.task_id
       WHERE e.at >= ? AND e.state IN ('closed','yes','asked') ORDER BY e.at DESC LIMIT 200`,
    )
    .all(sinceIso) as Array<EvidenceRow & { title: string }>;
  const view = (r: EvidenceRow & { title: string }): CompletionView => ({
    id: r.id,
    task_id: r.task_id,
    title: r.title,
    state: r.state,
    source: r.source,
    kind: r.kind,
    quote: r.quote,
    url: r.url,
    confidence: r.confidence,
    at: r.at,
  });
  // A question about a task that's since been closed some other way is no longer a question.
  const check = rows
    .filter((r) => r.state === "asked")
    .filter((r) => r.task_id && store.getTask(r.task_id)?.status === "open")
    .map(view);
  return { done: rows.filter((r) => r.state !== "asked").map(view), check };
}

/** Proof for one task, for the "because" line wherever the task is shown. */
export function evidenceFor(store: Store, taskId: number): EvidenceRow | null {
  ensureCompletionSchema(store.db);
  return (
    (store.db
      .prepare(`SELECT * FROM completion_evidence WHERE task_id=? AND state IN ('closed','yes') ORDER BY id DESC LIMIT 1`)
      .get(taskId) as EvidenceRow | undefined) ?? null
  );
}
