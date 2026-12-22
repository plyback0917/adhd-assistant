import { normaliseTitle } from "../agent/apply-triage.js";
import type Database from "better-sqlite3";
import type { Store, Task } from "../db.js";
import type { Alerts } from "../sync/alerts.js";
import { closeWithEvidence, isVetoed } from "../completion/store.js";
import { admit } from "./intake.js";
import { redactCodes } from "./noise.js";
import {
  type Comparison,
  compare,
  detectSubmission,
  submittedFileStem,
  features,
  isCoursework,
  isEphemeral,
  isFormField,
  isNoise,
  isProtected,
  pickDue,
  sanitizeDue,
  sourceRank,
  stripProgress,
  type TaskLike,
} from "./match.js";

/**
 * Keeps the task list clean with no manual work:
 * - new tasks from screen, speech and mail are folded into the task they duplicate (QMplus wins),
 * - existing duplicates are merged (reversibly, see task_merges),
 * - tasks close themselves when the screen or mail shows they were submitted,
 * - one-off things (flights, codes, sign-ins) drop off once they are past or not seen for a while.
 *
 * Side tables only, created lazily, so the tasks table and openDb stay untouched.
 */
export const HYGIENE_SCHEMA = `
CREATE TABLE IF NOT EXISTS task_merges (
  id INTEGER PRIMARY KEY,
  from_id INTEGER NOT NULL, into_id INTEGER NOT NULL,
  reason TEXT NOT NULL,
  at TEXT NOT NULL,
  from_status TEXT NOT NULL,
  into_before TEXT NOT NULL,
  moved TEXT NOT NULL DEFAULT '{}',
  undone_at TEXT
);
CREATE INDEX IF NOT EXISTS task_merges_from ON task_merges(from_id, undone_at);
CREATE TABLE IF NOT EXISTS task_aliases (
  source_ref TEXT PRIMARY KEY, task_id INTEGER NOT NULL, title TEXT NOT NULL, at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS task_meta (
  task_id INTEGER PRIMARY KEY,
  first_seen_at TEXT NOT NULL, last_seen_at TEXT NOT NULL, seen_count INTEGER NOT NULL DEFAULT 1,
  due_source TEXT,
  auto TEXT, auto_reason TEXT, auto_at TEXT,
  overdue_at TEXT
);
`;

const FOLLOW_UP_WORDS = /\b(review|check)?\s*(submission\s+)?(penalt\w*|late submission|extension|appeal|feedback|grades?|marks?|resubmi\w*|mitigating|self-certif\w*)\b/gi;

const ready = new WeakSet<Database.Database>();
export function ensureSchema(db: Database.Database) {
  if (ready.has(db)) return;
  db.exec(HYGIENE_SCHEMA);
  ready.add(db);
}

const OWN_TABLES = new Set([
  "tasks",
  "task_merges",
  "task_meta",
  "task_aliases",
]);
const DAY = 86400_000;

interface Meta {
  task_id: number;
  first_seen_at: string;
  last_seen_at: string;
  seen_count: number;
  due_source: string | null;
  auto: string | null;
  auto_reason: string | null;
  auto_at: string | null;
  overdue_at: string | null;
}

function meta(store: Store, id: number): Meta | null {
  return (
    (store.db.prepare(`SELECT * FROM task_meta WHERE task_id=?`).get(id) as
      | Meta
      | undefined) ?? null
  );
}

function touch(store: Store, id: number, now: Date) {
  const t = now.toISOString();
  store.db
    .prepare(
      `INSERT INTO task_meta (task_id, first_seen_at, last_seen_at) VALUES (?, ?, ?)
       ON CONFLICT(task_id) DO UPDATE SET last_seen_at=excluded.last_seen_at, seen_count=seen_count+1`,
    )
    .run(id, t, t);
}

function setAuto(
  store: Store,
  id: number,
  auto: string | null,
  reason: string | null,
  now: Date,
) {
  const t = now.toISOString();
  store.db
    .prepare(
      `INSERT INTO task_meta (task_id, first_seen_at, last_seen_at, auto, auto_reason, auto_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(task_id) DO UPDATE SET auto=excluded.auto, auto_reason=excluded.auto_reason, auto_at=excluded.auto_at`,
    )
    .run(id, t, t, auto, reason, t);
}

/** Tasks Scott (or an undo) put back by hand: never merged away, dropped as noise or expired again. */
export function isKept(store: Store, id: number): boolean {
  return meta(store, id)?.auto === "kept";
}

/** Keeps a task: reopens it if it was dropped and shields it from automatic clean-up. */
export function keepTask(store: Store, id: number, now: Date): boolean {
  ensureSchema(store.db);
  const t = store.getTask(id);
  if (!t) return false;
  if (t.status === "dropped") store.setTaskStatus(id, "open");
  setAuto(store, id, "kept", "kept by hand", now);
  // It stands on its own again, so its merges no longer apply (and can't be "undone" later).
  store.db.prepare(`UPDATE task_merges SET undone_at=? WHERE from_id=? AND undone_at IS NULL`).run(now.toISOString(), id);
  return true;
}

/** "Not important" from the app: dropped, with the reason kept so it shows under Tidied away. */
export function dropByHand(store: Store, id: number, now: Date): boolean {
  ensureSchema(store.db);
  if (!store.getTask(id)) return false;
  store.setTaskStatus(id, "dropped");
  setAuto(store, id, "user", "you said it's not important", now);
  return true;
}

/** Follows merges to the task a row was folded into. */
export function canonicalId(store: Store, id: number): number {
  ensureSchema(store.db);
  let cur = id;
  for (let i = 0; i < 5; i++) {
    const row = store.db
      .prepare(
        `SELECT into_id FROM task_merges WHERE from_id=? AND undone_at IS NULL ORDER BY id DESC LIMIT 1`,
      )
      .get(cur) as { into_id: number } | undefined;
    if (!row || !store.getTask(row.into_id)) break; // a merge target deleted elsewhere is skipped
    cur = row.into_id;
  }
  return cur;
}

/** Tasks worth comparing against: open, or changed in the last 14 days; merged-away rows left out. */
function candidates(store: Store, now: Date): Task[] {
  return store.db
    .prepare(
      `SELECT * FROM tasks WHERE (status='open' OR updated_at >= ?)
       AND id NOT IN (SELECT from_id FROM task_merges WHERE undone_at IS NULL) ORDER BY id`,
    )
    .all(new Date(now.getTime() - 14 * DAY).toISOString()) as Task[];
}

function hasColumn(db: Database.Database, table: string, col: string) {
  return (
    db.prepare(`PRAGMA table_info("${table}")`).all() as Array<{ name: string }>
  ).some((c) => c.name === col);
}

/** Tables (from any feature) that point at a task through a task_id column. */
function referenceTables(
  db: Database.Database,
): Array<{ name: string; pk: boolean }> {
  const tables = db
    .prepare(
      `SELECT name, sql FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'`,
    )
    .all() as Array<{ name: string; sql: string | null }>;
  const out: Array<{ name: string; pk: boolean }> = [];
  for (const t of tables) {
    if (OWN_TABLES.has(t.name) || /VIRTUAL TABLE/i.test(t.sql ?? "")) continue;
    try {
      const cols = db.prepare(`PRAGMA table_info("${t.name}")`).all() as Array<{
        name: string;
        pk: number;
      }>;
      const col = cols.find((c) => c.name === "task_id");
      if (col) out.push({ name: t.name, pk: col.pk > 0 });
    } catch {
      // Shadow tables of full-text indexes and the like.
    }
  }
  return out;
}

/** Folds one task into another, moving everything that pointed at it. Reversible with undoMerge. */
function moveRefs(
  db: Database.Database,
  fromId: number,
  intoId: number,
): Record<string, number[]> {
  const moved: Record<string, number[]> = {};
  for (const t of referenceTables(db)) {
    try {
      if (t.pk) {
        const has = db
          .prepare(`SELECT 1 FROM "${t.name}" WHERE task_id=?`)
          .get(intoId);
        if (has) continue;
      }
      const ids = (
        db
          .prepare(`SELECT rowid AS r FROM "${t.name}" WHERE task_id=?`)
          .all(fromId) as Array<{ r: number }>
      ).map((x) => x.r);
      if (!ids.length) continue;
      db.prepare(
        `UPDATE OR IGNORE "${t.name}" SET task_id=? WHERE task_id=?`,
      ).run(intoId, fromId);
      moved[t.name] = ids;
    } catch {
      // A table we can't update is left as it is.
    }
  }
  return moved;
}

/**
 * For other features that delete or rekey a task (e.g. the QMplus reader's rekeyTask):
 * moves every task_id row, alias, merge record and meta row from one task to another,
 * so nothing is left pointing at a deleted task.
 */
export function moveTaskReferences(
  store: Store,
  fromId: number,
  intoId: number,
): void {
  if (fromId === intoId) return;
  ensureSchema(store.db);
  const db = store.db;
  db.transaction(() => {
    moveRefs(db, fromId, intoId);
    db.prepare(`UPDATE task_aliases SET task_id=? WHERE task_id=?`).run(
      intoId,
      fromId,
    );
    db.prepare(`UPDATE task_merges SET into_id=? WHERE into_id=?`).run(
      intoId,
      fromId,
    );
    db.prepare(`DELETE FROM task_merges WHERE from_id=into_id`).run();
    db.prepare(`DELETE FROM task_meta WHERE task_id=?`).run(fromId);
  })();
}

export function mergeTasks(
  store: Store,
  fromId: number,
  intoId: number,
  reason: string,
  now: Date,
): boolean {
  ensureSchema(store.db);
  if (fromId === intoId) return false;
  const from = store.getTask(fromId);
  const into = store.getTask(intoId);
  if (!from || !into) return false;
  const db = store.db;
  db.transaction(() => {
    const moved = moveRefs(db, fromId, intoId);
    db.prepare(`UPDATE task_aliases SET task_id=? WHERE task_id=?`).run(
      intoId,
      fromId,
    );
    const intoMeta = meta(store, intoId);
    const due = pickDue(
      into.due_at,
      intoMeta?.due_source ?? into.source,
      from.due_at,
      from.source,
      now,
    );
    const details = hasColumn(db, "tasks", "details")
      ? `, details=COALESCE(details, (SELECT details FROM tasks WHERE id=@from))`
      : "";
    db.prepare(
      `UPDATE tasks SET due_at=@due, url=COALESCE(url, @url), notes=COALESCE(notes, @notes)${details} WHERE id=@into`,
    ).run({
      due,
      url: from.url,
      notes: from.notes,
      into: intoId,
      from: fromId,
    });
    if (from.status === "done" && into.status === "open") {
      store.setTaskStatus(intoId, "done");
      setAuto(
        store,
        intoId,
        "submitted",
        `merged with done task #${fromId}`,
        now,
      );
    }
    const fm = meta(store, fromId);
    if (fm) {
      db.prepare(
        `INSERT INTO task_meta (task_id, first_seen_at, last_seen_at, seen_count) VALUES (?, ?, ?, ?)
         ON CONFLICT(task_id) DO UPDATE SET first_seen_at=MIN(first_seen_at, excluded.first_seen_at),
           last_seen_at=MAX(last_seen_at, excluded.last_seen_at), seen_count=seen_count+excluded.seen_count`,
      ).run(intoId, fm.first_seen_at, fm.last_seen_at, fm.seen_count);
    }
    if (from.status !== "dropped") store.setTaskStatus(fromId, "dropped");
    db.prepare(
      `INSERT INTO task_merges (from_id, into_id, reason, at, from_status, into_before, moved) VALUES (?,?,?,?,?,?,?)`,
    ).run(
      fromId,
      intoId,
      reason,
      now.toISOString(),
      from.status,
      JSON.stringify({
        status: into.status,
        due_at: into.due_at,
        title: into.title,
      }),
      JSON.stringify(moved),
    );
  })();
  return true;
}

export function undoMerge(store: Store, mergeId: number, now: Date): boolean {
  ensureSchema(store.db);
  const m = store.db
    .prepare(`SELECT * FROM task_merges WHERE id=? AND undone_at IS NULL`)
    .get(mergeId) as
    | {
        from_id: number;
        into_id: number;
        from_status: string;
        into_before: string;
        moved: string;
      }
    | undefined;
  if (!m) return false;
  const before = JSON.parse(m.into_before) as {
    status: Task["status"];
    due_at: string | null;
  };
  const moved = JSON.parse(m.moved) as Record<string, number[]>;
  store.db.transaction(() => {
    for (const [table, rows] of Object.entries(moved)) {
      const stmt = store.db.prepare(
        `UPDATE OR IGNORE "${table}" SET task_id=? WHERE rowid=?`,
      );
      for (const r of rows) stmt.run(m.from_id, r);
    }
    store.db
      .prepare(`UPDATE tasks SET due_at=? WHERE id=?`)
      .run(before.due_at, m.into_id);
    const into = store.getTask(m.into_id);
    if (into && into.status !== before.status)
      store.setTaskStatus(m.into_id, before.status);
    store.setTaskStatus(m.from_id, m.from_status as Task["status"]);
    setAuto(store, m.from_id, "kept", `merge #${mergeId} undone`, now);
    store.db
      .prepare(`UPDATE task_merges SET undone_at=? WHERE id=?`)
      .run(now.toISOString(), mergeId);
  })();
  return true;
}

function closeAsSubmitted(
  store: Store,
  id: number,
  snippet: string,
  now: Date,
  source = "screen",
) {
  const t = store.getTask(id);
  if (!t || t.status !== "open") return false;
  // Scott undid an automatic close of this task (or said "not yet"): the same words never close it again.
  if (isVetoed(store, id)) return false;
  const closed = closeWithEvidence(
    store,
    { task_id: id, source, kind: "submitted", quote: snippet.slice(0, 240), ref: `${source}:${snippet.slice(0, 80)}`, confidence: 0.95 },
    now,
  );
  if (!closed) return false;
  setAuto(store, id, "submitted", snippet.slice(0, 200), now);
  if (!isProtected(t.source)) {
    const line = `[auto] Done ${now.toISOString().slice(0, 10)}: saw "${snippet.slice(0, 160)}"`;
    store.db
      .prepare(
        `UPDATE tasks SET notes=COALESCE(notes || char(10), '') || ? WHERE id=?`,
      )
      .run(line, id);
  }
  return true;
}

function better(a: Comparison, b: Comparison | null) {
  if (!b) return true;
  if (a.strength !== b.strength) return a.strength === "strong";
  return a.score > b.score;
}

/** The best existing task this one duplicates, or null (also null when two are equally good). */
export function findDuplicate(
  store: Store,
  incoming: TaskLike,
  now: Date,
): { task: Task; cmp: Comparison } | null {
  const fi = features(incoming);
  let best: { task: Task; cmp: Comparison } | null = null;
  let tie = false;
  for (const t of candidates(store, now)) {
    const c = compare(incoming, t, fi, features(t));
    if (!c.match) continue;
    if (isProtected(t.source) && c.strength !== "strong" && c.score < 0.8)
      continue;
    if (better(c, best?.cmp ?? null)) {
      tie = false;
      best = { task: t, cmp: c };
    } else if (
      best &&
      c.strength === best.cmp.strength &&
      c.score === best.cmp.score &&
      canonicalId(store, t.id) !== canonicalId(store, best.task.id)
    ) {
      tie = true;
    }
  }
  return tie ? null : best;
}

export interface IncomingTask {
  title: string;
  due_at: string | null;
  source: string;
  source_ref: string;
  notes?: string | null;
  url?: string | null;
}

/**
 * Where a task from triage goes: the task it duplicates, or a new one. Returns the task id.
 * Never rewrites an existing task's title, and only moves its due date by pickDue's rules.
 */
export function resolveTask(
  store: Store,
  inc: IncomingTask,
  now: Date,
  opts: { noise?: boolean } = {},
): number {
  ensureSchema(store.db);
  const due = sanitizeDue(inc.due_at, now, inc.notes ?? "");
  const refresh = (id: number): number => {
    const t = store.getTask(id);
    if (!t) return create();
    const m = meta(store, id);
    touch(store, id, now);
    if (t.status === "dropped" && m?.auto === "stale") {
      store.setTaskStatus(id, "open");
      setAuto(store, id, null, null, now);
    }
    if (t.status !== "open" && !(t.status === "dropped" && m?.auto === "stale"))
      return id;
    const newDue = pickDue(
      t.due_at,
      m?.due_source ?? t.source,
      due,
      inc.source,
      now,
    );
    if (newDue !== t.due_at) {
      store.db.prepare(`UPDATE tasks SET due_at=? WHERE id=?`).run(newDue, id);
      store.db
        .prepare(`UPDATE task_meta SET due_source=? WHERE task_id=?`)
        .run(inc.source, id);
    }
    store.db
      .prepare(
        `UPDATE tasks SET notes=COALESCE(notes, ?), url=COALESCE(url, ?) WHERE id=?`,
      )
      .run(inc.notes ?? null, inc.url ?? null, id);
    return id;
  };

  // Seen before under exactly this reference, or folded in under it.
  const exact = store.db
    .prepare(`SELECT id FROM tasks WHERE source_ref=?`)
    .get(inc.source_ref) as { id: number } | undefined;
  if (exact) return refresh(canonicalId(store, exact.id));
  // (refresh falls back to create() only if the task vanished under us.)
  const alias = store.db
    .prepare(`SELECT task_id FROM task_aliases WHERE source_ref=?`)
    .get(inc.source_ref) as { task_id: number } | undefined;
  if (alias && store.getTask(alias.task_id))
    return refresh(canonicalId(store, alias.task_id));

  const like: TaskLike = {
    title: inc.title,
    source: inc.source,
    due_at: due,
    notes: inc.notes,
  };
  const dup = opts.noise ? null : findDuplicate(store, like, now);
  if (dup) {
    const target = canonicalId(store, dup.task.id);
    const t = store.getTask(target)!;
    if (
      sourceRank(inc.source) > sourceRank(t.source) &&
      !isProtected(t.source) &&
      !isKept(store, target) &&
      t.status === "open"
    ) {
      // Mail beats a screen capture: the new task becomes the main one.
      const id = create();
      mergeTasks(store, target, id, `${dup.cmp.reason} (better source)`, now);
      return id;
    }
    store.db
      .prepare(
        `INSERT OR IGNORE INTO task_aliases (source_ref, task_id, title, at) VALUES (?,?,?,?)`,
      )
      .run(inc.source_ref, target, inc.title, now.toISOString());
    return refresh(target);
  }
  const id = create();
  if (opts.noise || isNoise(like)) {
    store.setTaskStatus(id, "dropped");
    setAuto(
      store,
      id,
      "noise",
      opts.noise ? "form field" : "no action in it",
      now,
    );
  }
  return id;

  function create() {
    const title = stripProgress(inc.title) || inc.title;
    const id = store.upsertTask({
      title,
      due_at: due,
      source: inc.source,
      source_ref: inc.source_ref,
      notes: inc.notes ?? null,
      url: inc.url ?? null,
    });
    touch(store, id, now);
    store.db
      .prepare(`UPDATE task_meta SET due_source=? WHERE task_id=?`)
      .run(inc.source, id);
    return id;
  }
}

/** Closes the one open task the text shows was handed in. Returns its id, or null when unsure. */
export function closeOnEvidence(
  store: Store,
  subject: string,
  text: string,
  now: Date,
  excludeId?: number,
  source = "screen",
): number | null {
  ensureSchema(store.db);
  const snippet = detectSubmission(text);
  if (!snippet) return null;
  const probe: TaskLike = {
    title: `${subject} ${snippet}`.slice(0, 400),
    source: "mac.screen",
  };
  // Evidence names the work; what kind of action the probe sounds like doesn't matter.
  const fp = { ...features(probe), action: null, followUp: false };
  const hits = new Set<number>();
  for (const t of store.openTasks()) {
    if (t.id === excludeId) continue;
    const c = compare(probe, t, fp, features(t));
    if (!c.match) continue;
    if (isProtected(t.source) && c.strength !== "strong") continue;
    hits.add(canonicalId(store, t.id));
  }
  // Leftover checklist tasks that name the handed-in file ("Verify Level 5 - Task 3 form") are done too.
  const stem = submittedFileStem(text);
  if (stem) {
    for (const t of store.openTasks()) {
      if (t.id === excludeId || isProtected(t.source) || isKept(store, t.id)) continue;
      const title = normaliseTitle(t.title).replace(/[^a-z0-9]+/g, " ");
      if (` ${title} `.includes(` ${stem} `)) closeAsSubmitted(store, t.id, snippet, now, source);
    }
  }
  if (hits.size !== 1) return null;
  const [id] = hits;
  if (store.getTask(id)?.status !== "open") return id;
  return closeAsSubmitted(store, id, snippet, now, source) ? id : null;
}

/** Reads new screen text and mail since last time and closes what they show was submitted. */
export function scanEvidence(store: Store, now: Date): number[] {
  ensureSchema(store.db);
  const closed: number[] = [];
  const evCursor = Number(store.getState("hygiene:ev:events") ?? 0);
  const events = store.db
    .prepare(
      `SELECT id, window, text FROM events WHERE id > ? AND (text LIKE '%ubmi%' OR text LIKE '%pplying%' OR text LIKE '%pplication%')
       ORDER BY id LIMIT 200`,
    )
    .all(evCursor) as Array<{
    id: number;
    window: string | null;
    text: string;
  }>;
  const lastEvent =
    (
      store.db.prepare(`SELECT MAX(id) AS m FROM events`).get() as {
        m: number | null;
      }
    ).m ?? 0;
  for (const e of events) {
    const id = closeOnEvidence(store, e.window ?? "", e.text, now);
    if (id) closed.push(id);
  }
  store.setState(
    "hygiene:ev:events",
    String(events.length === 200 ? events.at(-1)!.id : lastEvent),
  );
  const itCursor = Number(store.getState("hygiene:ev:items") ?? 0);
  const items = store.db
    .prepare(
      `SELECT id, title, COALESCE(body, snippet, '') AS text FROM items WHERE kind='mail' AND id > ? ORDER BY id LIMIT 200`,
    )
    .all(itCursor) as Array<{ id: number; title: string; text: string }>;
  for (const it of items) {
    const id = closeOnEvidence(store, it.title, `${it.title}\n${it.text}`, now, undefined, "gmail.receipt");
    if (id) closed.push(id);
  }
  if (items.length)
    store.setState("hygiene:ev:items", String(items.at(-1)!.id));
  return closed;
}

export interface ExpireResult {
  expired: number[];
  stale: number[];
  overdue: number[];
}

/** Drops one-off things that are over, and screen tasks that stopped showing up. QMplus tasks never. */
export function expire(store: Store, now: Date): ExpireResult {
  ensureSchema(store.db);
  const out: ExpireResult = { expired: [], stale: [], overdue: [] };
  const t0 = now.getTime();
  const hasCommitments = store.db
    .prepare(
      `SELECT 1 FROM sqlite_master WHERE type='table' AND name='commitments'`,
    )
    .get();
  for (const t of store.openTasks()) {
    if (isProtected(t.source) || isKept(store, t.id)) continue;
    const f = features(t);
    const m = meta(store, t.id);
    const lastSeen = Date.parse(m?.last_seen_at ?? t.updated_at);
    const due = t.due_at ? Date.parse(t.due_at) : null;
    const drop = (kind: "expired" | "stale", why: string) => {
      store.setTaskStatus(t.id, "dropped");
      setAuto(store, t.id, kind, why, now);
      out[kind].push(t.id);
    };
    const coursework = isCoursework(t, f);
    if (isEphemeral(t, f)) {
      if (due !== null && t0 - due > 6 * 3600_000)
        drop("expired", "one-off, time passed");
      else if (due === null && t0 - lastSeen > DAY)
        drop("stale", "one-off, not seen for a day");
      continue;
    }
    if (coursework) {
      if (due !== null && t0 - due > 30 * DAY)
        drop("expired", "more than 30 days overdue");
      else if (due !== null && due < t0 && !m?.overdue_at) {
        store.db
          .prepare(
            `INSERT INTO task_meta (task_id, first_seen_at, last_seen_at, overdue_at) VALUES (?, ?, ?, ?)
             ON CONFLICT(task_id) DO UPDATE SET overdue_at=excluded.overdue_at`,
          )
          .run(t.id, now.toISOString(), now.toISOString(), now.toISOString());
        out.overdue.push(t.id);
      } else if (
        due === null &&
        t.source === "mac.screen" &&
        t0 - lastSeen > 14 * DAY
      ) {
        drop("stale", "not seen for 14 days");
      }
      continue;
    }
    if (due !== null && t0 - due > 7 * DAY) {
      drop("expired", "a week past its date");
      continue;
    }
    if (due === null && t.source === "mac.screen" && t0 - lastSeen > 7 * DAY) {
      const committed = hasCommitments
        ? store.db
            .prepare(
              `SELECT 1 FROM commitments WHERE task_id=? AND status='open'`,
            )
            .get(t.id)
        : null;
      if (!committed) drop("stale", "not seen for 7 days");
    }
  }
  return out;
}

export interface CleanupResult {
  merged: number;
  closed: number;
  dropped: number;
  yearFixed: number;
  noise: number;
  clusters: Array<{
    into: number;
    title: string;
    from: number[];
    reasons: string[];
  }>;
  expired?: ExpireResult;
  relevance?: RelevanceResult;
}

/**
 * Merges existing duplicates, closes groups that were submitted, drops noise and expired one-offs.
 * Idempotent: a second run finds nothing. With dry, reports what it would do and changes nothing.
 */
export function cleanup(
  store: Store,
  now: Date,
  opts: { dry?: boolean } = {},
): CleanupResult {
  ensureSchema(store.db);
  const res: CleanupResult = {
    merged: 0,
    closed: 0,
    dropped: 0,
    yearFixed: 0,
    noise: 0,
    clusters: [],
  };
  const dry = Boolean(opts.dry);
  const run = () => {
    let tasks = candidates(store, now);
    // 1. Wrong years and impossible dates.
    for (const t of tasks) {
      if (isProtected(t.source) || !t.due_at) continue;
      const fixed = sanitizeDue(t.due_at, now, t.notes ?? "");
      if (fixed !== new Date(t.due_at).toISOString()) {
        res.yearFixed++;
        store.db
          .prepare(`UPDATE tasks SET due_at=? WHERE id=?`)
          .run(fixed, t.id);
        t.due_at = fixed;
      }
    }
    // 2. Noise: window titles with no action, and web-form questions captured in bursts.
    const dropNoise = (t: Task, why: string) => {
      if (isKept(store, t.id)) return;
      store.setTaskStatus(t.id, "dropped");
      setAuto(store, t.id, "noise", why, now);
      t.status = "dropped";
      res.noise++;
    };
    for (const t of tasks)
      if (t.status === "open" && isNoise(t)) dropNoise(t, "no action in it");
    const fields = tasks
      .filter((t) => t.status === "open" && isFormField(t))
      .sort((a, b) => a.created_at.localeCompare(b.created_at));
    let burst: Task[] = [];
    const flushBurst = () => {
      if (burst.length >= 3)
        for (const t of burst) dropNoise(t, "web form question");
      burst = [];
    };
    for (const t of fields) {
      const last = burst.at(-1);
      if (
        last &&
        Date.parse(t.created_at) - Date.parse(last.created_at) > 3 * 60_000
      )
        flushBurst();
      burst.push(t);
    }
    flushBurst();
    tasks = tasks.filter(
      (t) => !(t.status === "dropped" && meta(store, t.id)?.auto === "noise"),
    );

    // 3. Group duplicates. Best source first, then those with a date, then oldest.
    // Dropped tasks (expired, or dropped by hand) never absorb or get absorbed.
    const order = tasks
      .filter((t) => t.status !== "dropped")
      .sort(
        (a, b) =>
          sourceRank(b.source) - sourceRank(a.source) ||
          Number(Boolean(b.due_at)) - Number(Boolean(a.due_at)) ||
          a.id - b.id,
      );
    const feats = new Map(order.map((t) => [t.id, features(t)]));
    const groups: Array<{ members: Task[]; reasons: string[] }> = [];
    for (const t of order) {
      if (isKept(store, t.id)) {
        groups.push({ members: [t], reasons: [] });
        continue;
      }
      let best: { g: (typeof groups)[number]; c: Comparison } | null = null;
      for (const g of groups) {
        let hit: Comparison | null = null;
        let vetoed = false;
        for (const m of g.members) {
          const c = compare(t, m, feats.get(t.id), feats.get(m.id));
          if (c.veto) {
            vetoed = true;
            break;
          }
          if (
            c.match &&
            (isProtected(m.source)
              ? c.strength === "strong" || c.score >= 0.8
              : true) &&
            better(c, hit)
          )
            hit = c;
        }
        if (!vetoed && hit && better(hit, best?.c ?? null))
          best = { g, c: hit };
      }
      if (best) {
        best.g.members.push(t);
        best.g.reasons.push(best.c.reason);
      } else groups.push({ members: [t], reasons: [] });
    }

    // 4. Merge each group into its first member; close the group if any copy was handed in.
    for (const g of groups) {
      if (
        g.members.length < 2 &&
        !g.members.some((m) => m.status === "open" && !features(m).followUp && detectSubmission(m.notes))
      )
        continue;
      const [head, ...rest] = g.members;
      const openRest = rest;
      if (openRest.length) {
        res.clusters.push({
          into: head.id,
          title: head.title,
          from: openRest.map((m) => m.id),
          reasons: g.reasons,
        });
      }
      for (const m of openRest)
        if (
          mergeTasks(
            store,
            m.id,
            head.id,
            g.reasons[rest.indexOf(m)] ?? "duplicate",
            now,
          )
        )
          res.merged++;
      const evidence = g.members
        .filter((m) => !features(m).followUp)
        .map((m) => detectSubmission(m.notes))
        .find(Boolean);
      const anyDone = rest.some((m) => m.status === "done");
      const headNow = store.getTask(head.id);
      if (headNow?.status === "open" && (evidence || anyDone)) {
        if (
          closeAsSubmitted(
            store,
            head.id,
            evidence ?? "a copy of this task was already done",
            now,
          )
        )
          res.closed++;
      }
    }
    // 4b. A follow-up ("review the late penalty") that quotes a submission closes the work it is about.
    for (const t of store.openTasks()) {
      if (!features(t).followUp || !detectSubmission(t.notes)) continue;
      const subject = t.title.replace(FOLLOW_UP_WORDS, " ");
      if (closeOnEvidence(store, subject, t.notes ?? "", now, t.id) !== null) res.closed++;
    }
    // 5. Things that should never have been tasks (old chats, scams, codes, windows that closed).
    res.relevance = relevanceSweep(store, now);
    // 6. Expire.
    res.expired = expire(store, now);
    res.dropped = res.expired.expired.length + res.expired.stale.length;
  };
  if (dry) {
    // Run everything inside a transaction that is always rolled back.
    const sp = "hygiene_dry";
    store.db.exec(`SAVEPOINT ${sp}`);
    try {
      run();
    } finally {
      store.db.exec(`ROLLBACK TO ${sp}`);
      store.db.exec(`RELEASE ${sp}`);
    }
  } else {
    store.db.transaction(run)();
  }
  return res;
}

/** Runs the clean-up on a schedule from the hub's minute loop. */
export class TaskHygiene {
  private lastCleanup = 0;
  private lastExpire = 0;
  lastResult: CleanupResult | null = null;

  constructor(
    private readonly store: Store,
    private readonly alerts: Alerts | null,
    private readonly now: () => Date,
  ) {}

  tick(t = this.now()) {
    const ms = t.getTime();
    if (ms - this.lastCleanup >= 3600_000) {
      this.lastCleanup = ms;
      this.lastExpire = ms;
      this.lastResult = cleanup(this.store, t);
    } else if (ms - this.lastExpire >= 15 * 60_000) {
      this.lastExpire = ms;
      expire(this.store, t);
    }
    scanEvidence(this.store, t);
  }
}

export interface RelevanceResult {
  dropped: Array<{ id: number; title: string; auto: string; reason: string }>;
  redacted: number;
}

const CHAT = new Set(["whatsapp", "imessage"]);
/** A window that shuts at its date: assessments, entries, "if needed" contacts, link expiry. */
const HARD_WINDOW =
  /\b(assessment|online test|survey|challenge|enter:?|entries|closes?|if needed|link (will )?expires?|verify .{0,30}email|apply:?|application|registration|deadline)\b/i;

/**
 * Drops open tasks that should never have been made, by today's rules: a chat task whose message
 * was days old when it was read, a scam text, a receipt or delivery note, a one-time code, and a
 * hard window (an assessment, entry or "contact them if needed") that closed over two days ago.
 * QMplus and kept tasks are never touched; POST /tasks/:id/keep brings one back.
 * Also hides any PIN or code digits left in titles. Idempotent.
 */
export function relevanceSweep(store: Store, now: Date): RelevanceResult {
  ensureSchema(store.db);
  const out: RelevanceResult = { dropped: [], redacted: 0 };
  const hasCommitments = Boolean(
    store.db.prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name='commitments'`).get(),
  );
  const saidAt = (id: number): string | null =>
    hasCommitments
      ? ((store.db.prepare(`SELECT MIN(said_at) AS s FROM commitments WHERE task_id=?`).get(id) as { s: string | null } | undefined)?.s ?? null)
      : null;
  for (const t of store.openTasks()) {
    if (isProtected(t.source) || isKept(store, t.id)) continue;
    const drop = (auto: string, reason: string) => {
      store.setTaskStatus(t.id, "dropped");
      setAuto(store, t.id, auto, reason, now);
      out.dropped.push({ id: t.id, title: t.title, auto, reason });
    };
    // Judged as it would have been the moment it was made.
    const made = new Date(t.created_at);
    const said = CHAT.has(t.source) ? saidAt(t.id) : null;
    const a = admit({ title: t.title, notes: t.notes, due_at: t.due_at, source: t.source, said_at: said }, made);
    if (!a.ok) {
      drop(a.reason, a.detail);
      continue;
    }
    const f = features(t);
    if (t.due_at && !isCoursework(t, f) && HARD_WINDOW.test(t.title) && now.getTime() - Date.parse(t.due_at) > 2 * DAY) {
      drop("passed", "the window closed");
      continue;
    }
    const clean = redactCodes(t.title);
    if (clean !== t.title) {
      store.db.prepare(`UPDATE tasks SET title=? WHERE id=?`).run(clean, t.id);
      out.redacted++;
    }
  }
  return out;
}
