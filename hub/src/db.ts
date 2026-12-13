import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";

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
`;

export function openDb(file: string) {
  if (file !== ":memory:") fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new Database(file);
  db.pragma("journal_mode = WAL");
  db.exec(SCHEMA);
  return new Store(db);
}

export class Store {
  constructor(readonly db: Database.Database) {}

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
  }): number {
    if (t.source_ref) {
      const existing = this.db.prepare(`SELECT id FROM tasks WHERE source_ref = ?`).get(t.source_ref) as
        | { id: number }
        | undefined;
      if (existing) {
        this.db
          .prepare(
            `UPDATE tasks SET title=@title, due_at=@due_at, notes=@notes, url=@url,
             updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=@id`,
          )
          .run({ notes: null, url: null, ...t, id: existing.id });
        return existing.id;
      }
    }
    const r = this.db
      .prepare(
        `INSERT INTO tasks (title, due_at, source, source_ref, notes, url)
         VALUES (@title, @due_at, @source, @source_ref, @notes, @url)`,
      )
      .run({ notes: null, url: null, ...t });
    return Number(r.lastInsertRowid);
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

  latestResumePoint(taskId: number): ResumePoint | null {
    const row = this.db
      .prepare(`SELECT * FROM resume_points WHERE task_id=? ORDER BY captured_at DESC LIMIT 1`)
      .get(taskId) as (Omit<ResumePoint, "context"> & { context: string }) | undefined;
    return row ? { ...row, context: JSON.parse(row.context) } : null;
  }
}
