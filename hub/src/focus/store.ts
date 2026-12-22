import type Database from "better-sqlite3";

export const FOCUS_SCHEMA = `
CREATE TABLE IF NOT EXISTS work_sessions (
  id INTEGER PRIMARY KEY,
  kind TEXT NOT NULL,              -- with_me (body doubling, check-ins) or focus (a quiet block)
  goal TEXT NOT NULL,
  task_id INTEGER,
  started_at TEXT NOT NULL,
  planned_end_at TEXT NOT NULL,
  ended_at TEXT,
  checkin_minutes INTEGER NOT NULL DEFAULT 0,
  done_note TEXT
);
CREATE TABLE IF NOT EXISTS work_checkins (
  id INTEGER PRIMARY KEY,
  session_id INTEGER NOT NULL REFERENCES work_sessions(id),
  at TEXT NOT NULL,
  answer TEXT NOT NULL,            -- on_it, drifted, break, done
  note TEXT
);
CREATE TABLE IF NOT EXISTS done_log (
  id INTEGER PRIMARY KEY,
  at TEXT NOT NULL,
  kind TEXT NOT NULL,              -- task, note
  task_id INTEGER,
  title TEXT NOT NULL,
  session_id INTEGER
);
CREATE INDEX IF NOT EXISTS done_log_at ON done_log(at);
`;

export type SessionKind = "with_me" | "focus";
export type CheckinAnswer = "on_it" | "drifted" | "break" | "done";

export interface WorkSession {
  id: number;
  kind: SessionKind;
  goal: string;
  task_id: number | null;
  started_at: string;
  planned_end_at: string;
  ended_at: string | null;
  checkin_minutes: number;
  done_note: string | null;
}

export interface Checkin {
  id: number;
  session_id: number;
  at: string;
  answer: CheckinAnswer;
  note: string | null;
}

export interface DoneEntry {
  id: number | null;
  at: string;
  kind: "task" | "step" | "note";
  task_id: number | null;
  title: string;
  session_id: number | null;
}

/** A finished session whose planned end is this long gone is closed at its planned end. */
const STALE_MS = 60 * 60_000;
/** A "break" answer lets notifications through for this long. */
export const BREAK_MS = 10 * 60_000;
export const MAX_MINUTES = 120;

export class FocusStore {
  constructor(readonly db: Database.Database) {
    db.exec(FOCUS_SCHEMA);
  }

  start(input: { kind: SessionKind; goal: string; task_id?: number | null; minutes: number; checkin_minutes: number }, now: Date): WorkSession {
    const active = this.current(now);
    if (active) this.end(active.id, now, null);
    const end = new Date(now.getTime() + Math.min(input.minutes, MAX_MINUTES) * 60_000);
    const r = this.db
      .prepare(
        `INSERT INTO work_sessions (kind, goal, task_id, started_at, planned_end_at, checkin_minutes) VALUES (?,?,?,?,?,?)`,
      )
      .run(input.kind, input.goal, input.task_id ?? null, now.toISOString(), end.toISOString(), input.checkin_minutes);
    return this.get(Number(r.lastInsertRowid))!;
  }

  get(id: number): WorkSession | null {
    return (this.db.prepare(`SELECT * FROM work_sessions WHERE id=?`).get(id) as WorkSession | undefined) ?? null;
  }

  /** The running session, if any. One left open long past its planned end is closed quietly. */
  current(now: Date): WorkSession | null {
    const s = this.db.prepare(`SELECT * FROM work_sessions WHERE ended_at IS NULL ORDER BY id DESC LIMIT 1`).get() as WorkSession | undefined;
    if (!s) return null;
    if (now.getTime() - Date.parse(s.planned_end_at) > STALE_MS) {
      this.db.prepare(`UPDATE work_sessions SET ended_at=? WHERE id=?`).run(s.planned_end_at, s.id);
      return null;
    }
    return s;
  }

  between(fromIso: string, toIso: string): WorkSession[] {
    return this.db
      .prepare(`SELECT * FROM work_sessions WHERE started_at < ? AND COALESCE(ended_at, planned_end_at) >= ? ORDER BY started_at`)
      .all(toIso, fromIso) as WorkSession[];
  }

  extend(id: number, minutes: number): WorkSession | null {
    const s = this.get(id);
    if (!s || s.ended_at) return null;
    const cap = Date.parse(s.started_at) + MAX_MINUTES * 60_000;
    const end = Math.min(cap, Date.parse(s.planned_end_at) + minutes * 60_000);
    this.db.prepare(`UPDATE work_sessions SET planned_end_at=? WHERE id=?`).run(new Date(end).toISOString(), id);
    return this.get(id);
  }

  end(id: number, now: Date, note: string | null): WorkSession | null {
    const s = this.get(id);
    if (!s) return null;
    if (!s.ended_at) this.db.prepare(`UPDATE work_sessions SET ended_at=?, done_note=? WHERE id=?`).run(now.toISOString(), note, id);
    if (note) this.log({ at: now.toISOString(), kind: "note", task_id: s.task_id, title: note, session_id: id });
    return this.get(id);
  }

  /** Undo for "End": reopens a session ended in the last ten minutes. */
  resume(id: number, now: Date): WorkSession | null {
    const s = this.get(id);
    if (!s || !s.ended_at || now.getTime() - Date.parse(s.ended_at) > 10 * 60_000) return null;
    this.db.prepare(`UPDATE work_sessions SET ended_at=NULL, done_note=NULL WHERE id=?`).run(id);
    this.db.prepare(`DELETE FROM done_log WHERE session_id=? AND kind='note' AND at >= ?`).run(id, s.ended_at);
    return this.get(id);
  }

  checkin(sessionId: number, answer: CheckinAnswer, note: string | null, now: Date): Checkin {
    const r = this.db
      .prepare(`INSERT INTO work_checkins (session_id, at, answer, note) VALUES (?,?,?,?)`)
      .run(sessionId, now.toISOString(), answer, note);
    return this.db.prepare(`SELECT * FROM work_checkins WHERE id=?`).get(Number(r.lastInsertRowid)) as Checkin;
  }

  checkins(sessionId: number): Checkin[] {
    return this.db.prepare(`SELECT * FROM work_checkins WHERE session_id=? ORDER BY at`).all(sessionId) as Checkin[];
  }

  /** When the next check-in is due, or null when this session has none left. */
  checkinDueAt(s: WorkSession): Date | null {
    if (s.kind !== "with_me" || !s.checkin_minutes || s.ended_at) return null;
    const last = this.checkins(s.id).at(-1);
    const from = Date.parse(last?.at ?? s.started_at);
    const due = from + s.checkin_minutes * 60_000;
    return due < Date.parse(s.planned_end_at) ? new Date(due) : null;
  }

  onBreak(s: WorkSession, now: Date): boolean {
    const last = this.checkins(s.id).at(-1);
    return Boolean(last && last.answer === "break" && now.getTime() - Date.parse(last.at) < BREAK_MS);
  }

  log(e: Omit<DoneEntry, "id">): number {
    const r = this.db
      .prepare(`INSERT INTO done_log (at, kind, task_id, title, session_id) VALUES (?,?,?,?,?)`)
      .run(e.at, e.kind, e.task_id, e.title, e.session_id);
    return Number(r.lastInsertRowid);
  }

  /** Undo of a task "done": drops today's entry for it. */
  unlogTask(taskId: number, sinceIso: string) {
    this.db.prepare(`DELETE FROM done_log WHERE kind='task' AND task_id=? AND at >= ?`).run(taskId, sinceIso);
  }

  logged(fromIso: string, toIso: string): DoneEntry[] {
    return this.db.prepare(`SELECT * FROM done_log WHERE at >= ? AND at < ? ORDER BY at`).all(fromIso, toIso) as DoneEntry[];
  }

  /** Steps ticked off in the step lists between the two times (read from the breakdown table). */
  stepsDone(fromIso: string, toIso: string): DoneEntry[] {
    let rows: Array<{ task_id: number; steps: string; title: string }> = [];
    try {
      rows = this.db
        .prepare(
          `SELECT b.task_id, b.steps, t.title FROM task_breakdowns b JOIN tasks t ON t.id=b.task_id`,
        )
        .all() as typeof rows;
    } catch {
      return []; // no breakdown table (older database or tests)
    }
    const out: DoneEntry[] = [];
    for (const r of rows) {
      let steps: Array<{ text: string; done_at?: string | null }> = [];
      try {
        steps = JSON.parse(r.steps);
      } catch {
        continue;
      }
      for (const s of steps) {
        if (s.done_at && s.done_at >= fromIso && s.done_at < toIso) {
          out.push({ id: null, at: s.done_at, kind: "step", task_id: r.task_id, title: s.text, session_id: null });
        }
      }
    }
    return out;
  }

  /** Everything finished between the two times: tasks, steps and session notes, oldest first. */
  done(fromIso: string, toIso: string): DoneEntry[] {
    return [...this.logged(fromIso, toIso), ...this.stepsDone(fromIso, toIso)].sort((a, b) => a.at.localeCompare(b.at));
  }
}
