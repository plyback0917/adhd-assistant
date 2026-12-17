import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";
import { ACTIVITY_SCHEMA, ActivityStore } from "./activity/store.js";
import { MEMORY_SCHEMA } from "./memory/schema.js";
import { MemoryStore } from "./memory/store.js";
import { BOOTSTRAP_SCHEMA } from "./bootstrap/schema.js";
import { PHONE_SCHEMA, PhoneStore } from "./phone/store.js";

export type TaskStatus = "open" | "done" | "dropped";

export interface Task {
  id: number;
  title: string;
  due_at: string | null;
  source: string;
  source_ref: string | null;
  status: TaskStatus;
  notes: string | null;
  url: string | null;
  /** The brief, rules and marking criteria a site reader found (plain text, about 6 KB max). */
  details?: string | null;
  created_at: string;
  updated_at: string;
}

export interface CaptureEvent {
  source: string; // "mac.screen", "mac.messages", "gmail", ...
  occurred_at: string; // ISO 8601
  app?: string | null;
  window?: string | null;
  url?: string | null;
  text: string;
}

export interface ResumePoint {
  task_id: number;
  captured_at: string;
  app: string | null;
  document: string | null;
  location: string | null; // e.g. "Section 3: Methodology, after the sampling paragraph"
  progress: string | null; // e.g. "1,240 / 2,000 words"
  context: string[]; // open tabs, files
  summary: string;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY,
  source TEXT NOT NULL,
  occurred_at TEXT NOT NULL,
  app TEXT, window TEXT, url TEXT,
  text TEXT NOT NULL,
  triage TEXT,            -- JSON from the triage step
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS events_time ON events(occurred_at);

CREATE TABLE IF NOT EXISTS tasks (
  id INTEGER PRIMARY KEY,
  title TEXT NOT NULL,
  due_at TEXT,
  source TEXT NOT NULL,
  source_ref TEXT UNIQUE,  -- e.g. "moodle:<uid>" so re-syncs update instead of duplicating
  status TEXT NOT NULL DEFAULT 'open',
  notes TEXT, url TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS resume_points (
  id INTEGER PRIMARY KEY,
  task_id INTEGER NOT NULL REFERENCES tasks(id),
  captured_at TEXT NOT NULL,
  app TEXT, document TEXT, location TEXT, progress TEXT,
  context TEXT NOT NULL DEFAULT '[]',
  summary TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS resume_task ON resume_points(task_id, captured_at);

-- Cursors and small state for background sync (e.g. Gmail historyId).
CREATE TABLE IF NOT EXISTS sync_state (key TEXT PRIMARY KEY, value TEXT NOT NULL);

-- Things pulled from connected accounts: mail, calendar events, files.
CREATE TABLE IF NOT EXISTS items (
  id INTEGER PRIMARY KEY,
  provider TEXT NOT NULL,   -- google, microsoft
  kind TEXT NOT NULL,       -- mail, event, file
  ext_id TEXT NOT NULL,
  thread_id TEXT,
  title TEXT NOT NULL,
  sender TEXT, snippet TEXT, body TEXT, url TEXT,
  occurred_at TEXT NOT NULL,
  starts_at TEXT, ends_at TEXT, all_day INTEGER, location TEXT, status TEXT,
  fingerprint TEXT,
  labels TEXT,
  verdict TEXT,             -- skip, triage, urgent
  rule TEXT,
  triage TEXT, triaged_at TEXT,
  meta TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE(provider, kind, ext_id)
);
CREATE INDEX IF NOT EXISTS items_event ON items(kind, starts_at);
CREATE INDEX IF NOT EXISTS items_pending ON items(kind, verdict, triaged_at, occurred_at);

CREATE TABLE IF NOT EXISTS alerts (
  id INTEGER PRIMARY KEY,
  kind TEXT NOT NULL,       -- travel, security, money, expiry, deadline, calendar, triage, due, auth
  severity TEXT NOT NULL,   -- high, normal
  title TEXT NOT NULL,
  body TEXT, url TEXT,
  item_id INTEGER,
  dedupe_key TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  notified_at TEXT,
  seen_at TEXT
);
`;

export type ItemKind = "mail" | "event" | "file";

export interface ItemInput {
  provider: string;
  kind: ItemKind;
  ext_id: string;
  thread_id?: string | null;
  title: string;
  sender?: string | null;
  snippet?: string | null;
  body?: string | null;
  url?: string | null;
  occurred_at: string;
  starts_at?: string | null;
  ends_at?: string | null;
  all_day?: boolean | null;
  location?: string | null;
  status?: string | null;
  fingerprint?: string | null;
  labels?: string[] | null;
  verdict?: string | null;
  rule?: string | null;
  meta?: unknown;
}

export interface Item {
  id: number;
  provider: string;
  kind: ItemKind;
  ext_id: string;
  thread_id: string | null;
  title: string;
  sender: string | null;
  snippet: string | null;
  body: string | null;
  url: string | null;
  occurred_at: string;
  starts_at: string | null;
  ends_at: string | null;
  all_day: number | null;
  location: string | null;
  status: string | null;
  fingerprint: string | null;
  labels: string | null;
  verdict: string | null;
  rule: string | null;
  triage: string | null;
  triaged_at: string | null;
  meta: string | null;
}

export interface AlertInput {
  kind: string;
  severity: "high" | "normal";
  title: string;
  body?: string | null;
  url?: string | null;
  item_id?: number | null;
  dedupe_key: string;
  /** Store without ever notifying (e.g. old mail found during the first sync). */
  silent?: boolean;
}

export interface Alert {
  id: number;
  kind: string;
  severity: "high" | "normal";
  title: string;
  body: string | null;
  url: string | null;
  item_id: number | null;
  dedupe_key: string;
  created_at: string;
  notified_at: string | null;
  seen_at: string | null;
}

export function openDb(file: string) {
  if (file !== ":memory:") fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const db = new Database(file);
  db.pragma("journal_mode = WAL");
  // Deleted rows are overwritten on disk, so "delete today" really deletes it.
  db.pragma("secure_delete = ON");
  db.exec(SCHEMA);
  db.exec(ACTIVITY_SCHEMA);
  db.exec(MEMORY_SCHEMA);
  db.exec(BOOTSTRAP_SCHEMA);
  db.exec(PHONE_SCHEMA);
  // Added later; other branches add the same column, so it is guarded.
  ensureColumn(db, "tasks", "details", "TEXT");
  return new Store(db);
}

/** Adds a column only if it is missing, so the migration is safe to run on every start. */
export function ensureColumn(db: Database.Database, table: string, column: string, decl: string): void {
  const cols = db.pragma(`table_info(${table})`) as Array<{ name: string }>;
  if (!cols.some((c) => c.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${decl}`);
}

export class Store {
  readonly activity: ActivityStore;
  readonly memory: MemoryStore;
  readonly phone: PhoneStore;
  constructor(readonly db: Database.Database) {
    this.activity = new ActivityStore(db);
    this.memory = new MemoryStore(db);
    this.phone = new PhoneStore(db);
  }

  addEvent(e: CaptureEvent): number {
    const r = this.db
      .prepare(
        `INSERT INTO events (source, occurred_at, app, window, url, text)
         VALUES (@source, @occurred_at, @app, @window, @url, @text)`,
      )
      .run({ app: null, window: null, url: null, ...e });
    return Number(r.lastInsertRowid);
  }

  setTriage(eventId: number, triage: unknown) {
    this.db.prepare(`UPDATE events SET triage = ? WHERE id = ?`).run(JSON.stringify(triage), eventId);
  }

  recentEvents(sinceIso: string, limit = 200) {
    return this.db
      .prepare(`SELECT * FROM events WHERE occurred_at >= ? ORDER BY occurred_at DESC LIMIT ?`)
      .all(sinceIso, limit) as Array<CaptureEvent & { id: number; triage: string | null }>;
  }

  /** Insert or update a task identified by source_ref; returns its id. */
  upsertTask(t: {
    title: string;
    due_at: string | null;
    source: string;
    source_ref: string | null;
    notes?: string | null;
    url?: string | null;
    /** Left unchanged when not given. */
    details?: string | null;
  }): number {
    const details = t.details == null ? null : t.details.slice(0, 6000);
    if (t.source_ref) {
      const existing = this.db.prepare(`SELECT id FROM tasks WHERE source_ref = ?`).get(t.source_ref) as
        | { id: number }
        | undefined;
      if (existing) {
        this.db
          .prepare(
            `UPDATE tasks SET title=@title, due_at=@due_at, notes=@notes, url=@url, details=COALESCE(@details, details),
             updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=@id`,
          )
          .run({ notes: null, url: null, ...t, details, id: existing.id });
        return existing.id;
      }
    }
    const r = this.db
      .prepare(
        `INSERT INTO tasks (title, due_at, source, source_ref, notes, url, details)
         VALUES (@title, @due_at, @source, @source_ref, @notes, @url, @details)`,
      )
      .run({ notes: null, url: null, ...t, details });
    return Number(r.lastInsertRowid);
  }

  taskByRef(ref: string): Task | null {
    return (this.db.prepare(`SELECT * FROM tasks WHERE source_ref=?`).get(ref) as Task | undefined) ?? null;
  }

  /**
   * Gives a task a new source_ref (e.g. an iCal deadline later found through the API), keeping
   * its id, status and resume points. If both exist, the older task wins and the newer is merged in.
   */
  rekeyTask(oldRef: string, newRef: string) {
    const old = this.taskByRef(oldRef);
    if (!old) return;
    const cur = this.taskByRef(newRef);
    this.db.transaction(() => {
      if (!cur) {
        this.db.prepare(`UPDATE tasks SET source_ref=? WHERE id=?`).run(newRef, old.id);
        return;
      }
      const [keep, drop] = old.id < cur.id ? [old, cur] : [cur, old];
      this.db.prepare(`UPDATE resume_points SET task_id=? WHERE task_id=?`).run(keep.id, drop.id);
      // Other tables that point at tasks (added by other features) must move too, or the delete fails.
      const hasBreakdowns = this.db.prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name='task_breakdowns'`).get();
      if (hasBreakdowns) {
        const keepHas = this.db.prepare(`SELECT 1 FROM task_breakdowns WHERE task_id=?`).get(keep.id);
        if (keepHas) this.db.prepare(`DELETE FROM task_breakdowns WHERE task_id=?`).run(drop.id);
        else this.db.prepare(`UPDATE task_breakdowns SET task_id=? WHERE task_id=?`).run(keep.id, drop.id);
      }
      // Keep the richer text: the API copy usually has the brief the feed copy lacks.
      this.db
        .prepare(`UPDATE tasks SET details=COALESCE(details,(SELECT details FROM tasks WHERE id=?)), url=COALESCE(url,(SELECT url FROM tasks WHERE id=?)) WHERE id=?`)
        .run(drop.id, drop.id, keep.id);
      this.db.prepare(`DELETE FROM tasks WHERE id=?`).run(drop.id);
      this.db.prepare(`UPDATE tasks SET source_ref=? WHERE id=?`).run(newRef, keep.id);
      if (drop.status !== "open" && keep.status === "open") this.setTaskStatus(keep.id, drop.status);
    })();
  }

  setTaskStatus(id: number, status: TaskStatus) {
    this.db
      .prepare(`UPDATE tasks SET status=?, updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=?`)
      .run(status, id);
  }

  openTasks(): Task[] {
    return this.db
      .prepare(`SELECT * FROM tasks WHERE status='open' ORDER BY due_at IS NULL, due_at`)
      .all() as Task[];
  }

  addResumePoint(p: ResumePoint): number {
    const r = this.db
      .prepare(
        `INSERT INTO resume_points (task_id, captured_at, app, document, location, progress, context, summary)
         VALUES (@task_id, @captured_at, @app, @document, @location, @progress, @context, @summary)`,
      )
      .run({ ...p, context: JSON.stringify(p.context) });
    return Number(r.lastInsertRowid);
  }

  deleteResumePoint(id: number) {
    this.db.prepare(`DELETE FROM resume_points WHERE id=?`).run(id);
  }

  getState(key: string): string | null {
    const row = this.db.prepare(`SELECT value FROM sync_state WHERE key=?`).get(key) as { value: string } | undefined;
    return row?.value ?? null;
  }

  setState(key: string, value: string) {
    this.db
      .prepare(`INSERT INTO sync_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`)
      .run(key, value);
  }

  deleteState(key: string) {
    this.db.prepare(`DELETE FROM sync_state WHERE key=?`).run(key);
  }

  getItem(provider: string, kind: ItemKind, extId: string): Item | null {
    return (
      (this.db
        .prepare(`SELECT * FROM items WHERE provider=? AND kind=? AND ext_id=?`)
        .get(provider, kind, extId) as Item | undefined) ?? null
    );
  }

  /**
   * Insert or refresh an item. Triage results, verdicts and rules already stored are kept
   * unless the new input sets them. Returns the row before and after.
   */
  upsertItem(i: ItemInput): { item: Item; previous: Item | null } {
    const previous = this.getItem(i.provider, i.kind, i.ext_id);
    const row = {
      thread_id: null,
      sender: null,
      snippet: null,
      body: null,
      url: null,
      starts_at: null,
      ends_at: null,
      location: null,
      status: null,
      fingerprint: null,
      verdict: null,
      rule: null,
      ...i,
      all_day: i.all_day == null ? null : i.all_day ? 1 : 0,
      labels: i.labels ? JSON.stringify(i.labels) : null,
      meta: i.meta === undefined ? null : JSON.stringify(i.meta),
    };
    if (previous) {
      this.db
        .prepare(
          `UPDATE items SET thread_id=@thread_id, title=@title, sender=@sender, snippet=@snippet,
             body=COALESCE(@body, body), url=@url, occurred_at=@occurred_at, starts_at=@starts_at,
             ends_at=@ends_at, all_day=@all_day, location=@location, status=@status,
             fingerprint=@fingerprint, labels=@labels, verdict=COALESCE(@verdict, verdict),
             rule=COALESCE(@rule, rule), meta=@meta
           WHERE id=@id`,
        )
        .run({ ...row, id: previous.id });
    } else {
      this.db
        .prepare(
          `INSERT INTO items (provider, kind, ext_id, thread_id, title, sender, snippet, body, url,
             occurred_at, starts_at, ends_at, all_day, location, status, fingerprint, labels, verdict, rule, meta)
           VALUES (@provider, @kind, @ext_id, @thread_id, @title, @sender, @snippet, @body, @url,
             @occurred_at, @starts_at, @ends_at, @all_day, @location, @status, @fingerprint, @labels,
             @verdict, @rule, @meta)`,
        )
        .run(row);
    }
    return { item: this.getItem(i.provider, i.kind, i.ext_id)!, previous };
  }

  /** Mail waiting for the model: urgent first, then newest. */
  itemsPendingTriage(limit: number): Item[] {
    return this.db
      .prepare(
        `SELECT * FROM items WHERE kind='mail' AND verdict IN ('urgent','triage') AND triaged_at IS NULL
         ORDER BY verdict='urgent' DESC, occurred_at DESC LIMIT ?`,
      )
      .all(limit) as Item[];
  }

  setItemTriage(id: number, triage: unknown) {
    this.db
      .prepare(`UPDATE items SET triage=?, triaged_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=?`)
      .run(JSON.stringify(triage), id);
  }

  /** Calendar events overlapping [fromIso, toIso), cancelled ones left out. */
  eventsBetween(fromIso: string, toIso: string, limit = 50): Item[] {
    return this.db
      .prepare(
        `SELECT * FROM items WHERE kind='event' AND COALESCE(status,'') != 'cancelled'
         AND starts_at < ? AND COALESCE(ends_at, starts_at) >= ? ORDER BY starts_at LIMIT ?`,
      )
      .all(toIso, fromIso, limit) as Item[];
  }

  recentFiles(limit = 5): Item[] {
    return this.db
      .prepare(`SELECT * FROM items WHERE kind='file' ORDER BY occurred_at DESC LIMIT ?`)
      .all(limit) as Item[];
  }

  /** Adds an alert unless one with the same dedupe key exists. Returns the new id, or null. */
  addAlert(a: AlertInput): number | null {
    const r = this.db
      .prepare(
        `INSERT INTO alerts (kind, severity, title, body, url, item_id, dedupe_key, notified_at, seen_at)
         VALUES (@kind, @severity, @title, @body, @url, @item_id, @dedupe_key, @notified_at, NULL)
         ON CONFLICT(dedupe_key) DO NOTHING`,
      )
      .run({
        body: null,
        url: null,
        item_id: null,
        ...a,
        // Silent alerts count as already notified so they never pop up.
        notified_at: a.silent ? "silent" : null,
      });
    return r.changes ? Number(r.lastInsertRowid) : null;
  }

  listAlerts(unseenOnly: boolean, limit = 50): Alert[] {
    return this.db
      .prepare(
        `SELECT * FROM alerts ${unseenOnly ? "WHERE seen_at IS NULL" : ""}
         ORDER BY severity='high' DESC, created_at DESC LIMIT ?`,
      )
      .all(limit) as Alert[];
  }

  alertsToNotify(): Alert[] {
    return this.db
      .prepare(`SELECT * FROM alerts WHERE notified_at IS NULL AND seen_at IS NULL ORDER BY severity='high' DESC, id`)
      .all() as Alert[];
  }

  markAlertsNotified(ids: number[], atIso: string) {
    const stmt = this.db.prepare(`UPDATE alerts SET notified_at=? WHERE id=?`);
    for (const id of ids) stmt.run(atIso, id);
  }

  notifiedSince(sinceIso: string): number {
    const row = this.db
      .prepare(`SELECT COUNT(*) AS n FROM alerts WHERE notified_at >= ? AND notified_at != 'silent'`)
      .get(sinceIso) as { n: number };
    return row.n;
  }

  markAlertSeen(id: number) {
    this.db.prepare(`UPDATE alerts SET seen_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=?`).run(id);
  }

  markAlertUnseen(id: number) {
    this.db.prepare(`UPDATE alerts SET seen_at=NULL WHERE id=?`).run(id);
  }

  markAllAlertsSeen() {
    this.db.prepare(`UPDATE alerts SET seen_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE seen_at IS NULL`).run();
  }

  resolveAlert(dedupeKey: string) {
    this.db
      .prepare(`UPDATE alerts SET seen_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE dedupe_key=? AND seen_at IS NULL`)
      .run(dedupeKey);
  }

  /** Marks nudges and questions seen once they are stale, so a held-back one never pops up late. */
  expireAlerts(kinds: string[], beforeIso: string) {
    const stmt = this.db.prepare(
      `UPDATE alerts SET seen_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE kind=? AND seen_at IS NULL AND created_at < ?`,
    );
    for (const k of kinds) stmt.run(k, beforeIso);
  }

  getTask(id: number): Task | null {
    return (this.db.prepare(`SELECT * FROM tasks WHERE id=?`).get(id) as Task | undefined) ?? null;
  }

  latestResumePoint(taskId: number): ResumePoint | null {
    const row = this.db
      .prepare(`SELECT * FROM resume_points WHERE task_id=? ORDER BY captured_at DESC LIMIT 1`)
      .get(taskId) as (Omit<ResumePoint, "context"> & { context: string }) | undefined;
    return row ? { ...row, context: JSON.parse(row.context) } : null;
  }
}
