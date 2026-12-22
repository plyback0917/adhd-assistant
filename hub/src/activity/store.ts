import type Database from "better-sqlite3";
import type { Category, CategoryRule } from "./categories.js";
import { domainOf, isExcluded, type PrivacyLists, privacyLists, stripUrl } from "./privacy.js";

export const ACTIVITY_SCHEMA = `
-- What was on screen and for how long. The Mac sends spans; runs of the same thing merge into one row.
CREATE TABLE IF NOT EXISTS activity_sessions (
  id INTEGER PRIMARY KEY,
  device TEXT NOT NULL,        -- mac, iphone, all (pause rows)
  kind TEXT NOT NULL,          -- active, idle, locked, asleep, private, paused
  app TEXT, bundle_id TEXT, title TEXT,
  url TEXT, domain TEXT,       -- url without query string or fragment
  started_at TEXT NOT NULL,    -- UTC ISO
  ended_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS activity_time ON activity_sessions(started_at, ended_at);
CREATE INDEX IF NOT EXISTS activity_device ON activity_sessions(device, ended_at);

CREATE TABLE IF NOT EXISTS page_visits (
  id INTEGER PRIMARY KEY,
  browser TEXT NOT NULL,
  url TEXT NOT NULL, domain TEXT NOT NULL, title TEXT,
  visited_at TEXT NOT NULL, duration_s INTEGER,
  UNIQUE(browser, visited_at, url)
);
CREATE INDEX IF NOT EXISTS visits_time ON page_visits(visited_at);

-- Small facts from the phone and the Mac: app opened, focus mode, charger, battery.
CREATE TABLE IF NOT EXISTS signals (
  id INTEGER PRIMARY KEY,
  device TEXT NOT NULL,
  type TEXT NOT NULL, value TEXT,
  occurred_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS signals_time ON signals(occurred_at);

-- Named places (home, library, uni) and where Scott was.
CREATE TABLE IF NOT EXISTS places (
  id INTEGER PRIMARY KEY,
  label TEXT NOT NULL UNIQUE,
  lat REAL NOT NULL, lon REAL NOT NULL,
  radius_m INTEGER NOT NULL DEFAULT 150
);
CREATE TABLE IF NOT EXISTS location_fixes (
  id INTEGER PRIMARY KEY,
  device TEXT NOT NULL,
  lat REAL, lon REAL, accuracy_m REAL,
  place TEXT,
  occurred_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS location_time ON location_fixes(occurred_at);

-- What Scott said out loud (his own voice only, transcribed on the Mac).
CREATE TABLE IF NOT EXISTS speech (
  id INTEGER PRIMARY KEY,
  device TEXT NOT NULL,
  speaker TEXT,
  text TEXT NOT NULL,
  occurred_at TEXT NOT NULL,
  ext_id TEXT UNIQUE
);
CREATE INDEX IF NOT EXISTS speech_time ON speech(occurred_at);

-- The assistant's best guess at what Scott is doing, with how sure it is and his answer if asked.
CREATE TABLE IF NOT EXISTS guesses (
  id INTEGER PRIMARY KEY,
  at TEXT NOT NULL,
  activity TEXT NOT NULL,
  intent TEXT,
  category TEXT,
  task_id INTEGER,
  confidence REAL NOT NULL,
  evidence TEXT NOT NULL DEFAULT '[]',
  question TEXT,
  source TEXT NOT NULL,        -- rules, model
  fingerprint TEXT,
  answer TEXT,                 -- yes, no, or Scott's own words
  answered_at TEXT
);
CREATE INDEX IF NOT EXISTS guesses_time ON guesses(at);

CREATE TABLE IF NOT EXISTS category_rules (
  id INTEGER PRIMARY KEY,
  match TEXT NOT NULL,
  pattern TEXT NOT NULL,
  category TEXT NOT NULL,
  UNIQUE(match, pattern)
);
`;

export type SessionKind = "active" | "idle" | "locked" | "asleep" | "private" | "paused";

export interface SpanInput {
  kind: SessionKind;
  app?: string | null;
  bundle_id?: string | null;
  title?: string | null;
  url?: string | null;
  started_at: string;
  ended_at: string;
}

export interface Session {
  id: number;
  device: string;
  kind: SessionKind;
  app: string | null;
  bundle_id: string | null;
  title: string | null;
  url: string | null;
  domain: string | null;
  started_at: string;
  ended_at: string;
}

export interface Guess {
  id: number;
  at: string;
  activity: string;
  intent: string | null;
  category: string | null;
  task_id: number | null;
  confidence: number;
  evidence: string[];
  question: string | null;
  source: "rules" | "model";
  fingerprint: string | null;
  answer: string | null;
  answered_at: string | null;
}

const iso = (s: string | number | Date) => new Date(s).toISOString();
const MERGE_GAP_MS = 15_000;

/** Haversine distance in metres. */
export function metresBetween(a: { lat: number; lon: number }, b: { lat: number; lon: number }): number {
  const r = 6371e3;
  const rad = (d: number) => (d * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat);
  const dLon = rad(b.lon - a.lon);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * r * Math.asin(Math.sqrt(h));
}

export class ActivityStore {
  constructor(
    readonly db: Database.Database,
    private readonly lists: () => PrivacyLists = privacyLists,
  ) {}

  // ---------- pause ----------

  /** The end of the pause covering `now`, or null when recording. */
  pausedUntil(now: Date): string | null {
    const row = this.db
      .prepare(
        `SELECT MAX(ended_at) AS until FROM activity_sessions
         WHERE device='all' AND kind='paused' AND started_at <= ? AND ended_at > ?`,
      )
      .get(iso(now), iso(now)) as { until: string | null };
    return row.until;
  }

  pause(now: Date, until: Date) {
    // A new pause replaces any running one.
    this.resume(now);
    this.db
      .prepare(`INSERT INTO activity_sessions (device, kind, started_at, ended_at) VALUES ('all','paused',?,?)`)
      .run(iso(now), iso(until));
  }

  resume(now: Date) {
    this.db
      .prepare(`UPDATE activity_sessions SET ended_at=? WHERE device='all' AND kind='paused' AND ended_at > ?`)
      .run(iso(now), iso(now));
  }

  /** True when the instant falls inside any pause, past or present. */
  wasPaused(at: string): boolean {
    return Boolean(
      this.db
        .prepare(`SELECT 1 FROM activity_sessions WHERE device='all' AND kind='paused' AND started_at <= ? AND ended_at > ? LIMIT 1`)
        .get(iso(at), iso(at)),
    );
  }

  private pauseOverlapping(startIso: string, endIso: string): { started_at: string; ended_at: string } | null {
    return (
      (this.db
        .prepare(
          `SELECT started_at, ended_at FROM activity_sessions WHERE device='all' AND kind='paused'
           AND started_at < ? AND ended_at > ? ORDER BY started_at LIMIT 1`,
        )
        .get(endIso, startIso) as { started_at: string; ended_at: string } | undefined) ?? null
    );
  }

  // ---------- sessions ----------

  lastSession(device: string): Session | null {
    return (
      (this.db
        .prepare(`SELECT * FROM activity_sessions WHERE device=? ORDER BY ended_at DESC, id DESC LIMIT 1`)
        .get(device) as Session | undefined) ?? null
    );
  }

  /** Stores spans from a device, merging runs of the same thing. Returns how many spans were kept. */
  addSpans(device: string, spans: SpanInput[], now: Date): number {
    const lists = this.lists();
    let kept = 0;
    const sorted = [...spans].sort((a, b) => Date.parse(a.started_at) - Date.parse(b.started_at));
    const tx = this.db.transaction(() => {
      for (const raw of sorted) {
        const start = Date.parse(raw.started_at);
        let end = Date.parse(raw.ended_at);
        if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) continue;
        if (end - start > 24 * 3600_000 || start > now.getTime() + 5 * 60_000) continue;
        if (end > now.getTime() + 60_000) end = now.getTime();
        let span = { ...raw, url: stripUrl(raw.url), domain: domainOf(raw.url) };
        if (span.kind !== "paused" && isExcluded(span, lists)) {
          span = { ...span, kind: "private", app: null, bundle_id: null, title: null, url: null, domain: null };
        }
        if (span.kind === "paused") continue; // pauses only come from /capture/pause
        let startIso = iso(new Date(start));
        let endIso = iso(new Date(end));
        const pause = this.pauseOverlapping(startIso, endIso);
        if (pause) {
          if (pause.started_at <= startIso) continue;
          endIso = pause.started_at;
        }
        const last = this.lastSession(device);
        if (
          last &&
          last.kind === span.kind &&
          (last.app ?? null) === (span.app ?? null) &&
          (last.title ?? null) === (span.title ?? null) &&
          (last.domain ?? null) === (span.domain ?? null) &&
          Date.parse(startIso) <= Date.parse(last.ended_at) + MERGE_GAP_MS &&
          Date.parse(startIso) >= Date.parse(last.started_at)
        ) {
          if (endIso > last.ended_at) {
            this.db.prepare(`UPDATE activity_sessions SET ended_at=? WHERE id=?`).run(endIso, last.id);
          }
          kept++;
          continue;
        }
        if (last && startIso < last.ended_at) {
          if (endIso <= last.ended_at) continue; // already covered
          startIso = last.ended_at;
        }
        this.db
          .prepare(
            `INSERT INTO activity_sessions (device, kind, app, bundle_id, title, url, domain, started_at, ended_at)
             VALUES (@device, @kind, @app, @bundle_id, @title, @url, @domain, @started_at, @ended_at)`,
          )
          .run({
            device,
            kind: span.kind,
            app: span.app ?? null,
            bundle_id: span.bundle_id ?? null,
            title: span.title ?? null,
            url: span.url,
            domain: span.domain,
            started_at: startIso,
            ended_at: endIso,
          });
        kept++;
      }
    });
    tx();
    return kept;
  }

  /** Sessions overlapping [from, to), oldest first. Pause rows included. */
  sessionsBetween(fromIso: string, toIso: string): Session[] {
    return this.db
      .prepare(`SELECT * FROM activity_sessions WHERE started_at < ? AND ended_at > ? ORDER BY started_at, id`)
      .all(toIso, fromIso) as Session[];
  }

  // ---------- browser history ----------

  addVisits(browser: string, visits: Array<{ url: string; title?: string | null; visited_at: string; duration_s?: number | null }>): number {
    const lists = this.lists();
    let stored = 0;
    const insert = this.db.prepare(
      `INSERT INTO page_visits (browser, url, domain, title, visited_at, duration_s)
       VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
    );
    const tx = this.db.transaction(() => {
      for (const v of visits) {
        const url = stripUrl(v.url);
        const domain = domainOf(v.url);
        if (!url || !domain) continue;
        const at = iso(v.visited_at);
        if (this.wasPaused(at) || isExcluded({ url, domain, title: v.title }, lists)) continue;
        stored += insert.run(browser, url, domain, v.title ?? null, at, v.duration_s ?? null).changes;
        // Fill in the website on a browser session that only knew the window title.
        if (v.title) {
          this.db
            .prepare(
              `UPDATE activity_sessions SET url=?, domain=? WHERE device='mac' AND domain IS NULL AND kind IN ('active','idle')
               AND title IS NOT NULL AND instr(lower(title), lower(?)) = 1 AND started_at <= ? AND ended_at >= ?`,
            )
            .run(url, domain, v.title.slice(0, 60), iso(Date.parse(at) + 60_000), iso(Date.parse(at) - 60_000));
        }
      }
    });
    tx();
    return stored;
  }

  visitsBetween(fromIso: string, toIso: string, limit = 500) {
    return this.db
      .prepare(`SELECT * FROM page_visits WHERE visited_at >= ? AND visited_at < ? ORDER BY visited_at LIMIT ?`)
      .all(fromIso, toIso, limit) as Array<{ url: string; domain: string; title: string | null; visited_at: string }>;
  }

  // ---------- signals (phone and Mac state) ----------

  addSignal(device: string, type: string, value: string | null, at: string) {
    this.db.prepare(`INSERT INTO signals (device, type, value, occurred_at) VALUES (?,?,?,?)`).run(device, type, value, iso(at));
  }

  signalsBetween(fromIso: string, toIso: string) {
    return this.db
      .prepare(`SELECT * FROM signals WHERE occurred_at >= ? AND occurred_at < ? ORDER BY occurred_at`)
      .all(fromIso, toIso) as Array<{ device: string; type: string; value: string | null; occurred_at: string }>;
  }

  latestSignal(type: string, device?: string) {
    return (
      (this.db
        .prepare(
          `SELECT * FROM signals WHERE type=? ${device ? "AND device=?" : ""} ORDER BY occurred_at DESC, id DESC LIMIT 1`,
        )
        .get(...(device ? [type, device] : [type])) as
        | { device: string; type: string; value: string | null; occurred_at: string }
        | undefined) ?? null
    );
  }

  // ---------- places ----------

  setPlace(label: string, lat: number, lon: number, radius_m = 150) {
    this.db
      .prepare(
        `INSERT INTO places (label, lat, lon, radius_m) VALUES (?,?,?,?)
         ON CONFLICT(label) DO UPDATE SET lat=excluded.lat, lon=excluded.lon, radius_m=excluded.radius_m`,
      )
      .run(label, lat, lon, radius_m);
  }

  deletePlace(label: string) {
    this.db.prepare(`DELETE FROM places WHERE label=?`).run(label);
  }

  places() {
    return this.db.prepare(`SELECT label, lat, lon, radius_m FROM places ORDER BY label`).all() as Array<{
      label: string;
      lat: number;
      lon: number;
      radius_m: number;
    }>;
  }

  /** Nearest named place that contains the point, or null. */
  placeFor(lat: number, lon: number): string | null {
    let best: { label: string; d: number } | null = null;
    for (const p of this.places()) {
      const d = metresBetween({ lat, lon }, p);
      if (d <= p.radius_m && (!best || d < best.d)) best = { label: p.label, d };
    }
    return best?.label ?? null;
  }

  addLocation(device: string, fix: { lat?: number | null; lon?: number | null; accuracy_m?: number | null; place?: string | null }, at: string) {
    const place =
      fix.place ?? (fix.lat != null && fix.lon != null ? this.placeFor(fix.lat, fix.lon) : null);
    // Coordinates are rounded to about 100 m; the place name is what the assistant uses.
    const round = (n: number | null | undefined) => (n == null ? null : Math.round(n * 1000) / 1000);
    this.db
      .prepare(`INSERT INTO location_fixes (device, lat, lon, accuracy_m, place, occurred_at) VALUES (?,?,?,?,?,?)`)
      .run(device, round(fix.lat), round(fix.lon), fix.accuracy_m ?? null, place, iso(at));
    return place;
  }

  latestLocation(sinceIso: string) {
    return (
      (this.db
        .prepare(`SELECT * FROM location_fixes WHERE occurred_at >= ? ORDER BY occurred_at DESC, id DESC LIMIT 1`)
        .get(sinceIso) as { place: string | null; lat: number | null; lon: number | null; occurred_at: string } | undefined) ??
      null
    );
  }

  locationsBetween(fromIso: string, toIso: string) {
    return this.db
      .prepare(`SELECT * FROM location_fixes WHERE occurred_at >= ? AND occurred_at < ? ORDER BY occurred_at`)
      .all(fromIso, toIso) as Array<{ place: string | null; occurred_at: string }>;
  }

  // ---------- speech ----------

  addSpeech(device: string, s: { text: string; speaker?: string | null; occurred_at: string; ext_id?: string | null }): boolean {
    const at = iso(s.occurred_at);
    if (this.wasPaused(at)) return false;
    const r = this.db
      .prepare(`INSERT INTO speech (device, speaker, text, occurred_at, ext_id) VALUES (?,?,?,?,?) ON CONFLICT DO NOTHING`)
      .run(device, s.speaker ?? null, s.text, at, s.ext_id ?? null);
    return r.changes > 0;
  }

  speechBetween(fromIso: string, toIso: string, limit = 200) {
    return this.db
      .prepare(`SELECT * FROM speech WHERE occurred_at >= ? AND occurred_at < ? ORDER BY occurred_at LIMIT ?`)
      .all(fromIso, toIso, limit) as Array<{ id: number; text: string; speaker: string | null; occurred_at: string }>;
  }

  // ---------- guesses ----------

  addGuess(g: Omit<Guess, "id" | "answer" | "answered_at">): number {
    const r = this.db
      .prepare(
        `INSERT INTO guesses (at, activity, intent, category, task_id, confidence, evidence, question, source, fingerprint)
         VALUES (@at, @activity, @intent, @category, @task_id, @confidence, @evidence, @question, @source, @fingerprint)`,
      )
      .run({ ...g, evidence: JSON.stringify(g.evidence) });
    return Number(r.lastInsertRowid);
  }

  private parseGuess(row: (Omit<Guess, "evidence"> & { evidence: string }) | undefined): Guess | null {
    return row ? { ...row, evidence: JSON.parse(row.evidence) } : null;
  }

  latestGuess(): Guess | null {
    return this.parseGuess(this.db.prepare(`SELECT * FROM guesses ORDER BY at DESC, id DESC LIMIT 1`).get() as never);
  }

  getGuess(id: number): Guess | null {
    return this.parseGuess(this.db.prepare(`SELECT * FROM guesses WHERE id=?`).get(id) as never);
  }

  guessesBetween(fromIso: string, toIso: string): Guess[] {
    return (this.db.prepare(`SELECT * FROM guesses WHERE at >= ? AND at < ? ORDER BY at`).all(fromIso, toIso) as never[]).map(
      (r) => this.parseGuess(r)!,
    );
  }

  answerGuess(id: number, answer: string, at: Date) {
    this.db.prepare(`UPDATE guesses SET answer=?, answered_at=? WHERE id=?`).run(answer, iso(at), id);
  }

  unanswerGuess(id: number) {
    this.db.prepare(`UPDATE guesses SET answer=NULL, answered_at=NULL WHERE id=?`).run(id);
  }

  /** Scott's recent answers, used as examples so the guesses get better over time. */
  answeredGuesses(limit = 6): Guess[] {
    return (
      this.db.prepare(`SELECT * FROM guesses WHERE answer IS NOT NULL ORDER BY answered_at DESC LIMIT ?`).all(limit) as never[]
    ).map((r) => this.parseGuess(r)!);
  }

  // ---------- categories ----------

  categoryRules(): CategoryRule[] {
    return this.db.prepare(`SELECT match, pattern, category FROM category_rules ORDER BY id`).all() as CategoryRule[];
  }

  setCategoryRule(match: CategoryRule["match"], pattern: string, category: Category) {
    this.db
      .prepare(
        `INSERT INTO category_rules (match, pattern, category) VALUES (?,?,?)
         ON CONFLICT(match, pattern) DO UPDATE SET category=excluded.category`,
      )
      .run(match, pattern, category);
  }

  deleteCategoryRule(match: string, pattern: string) {
    this.db.prepare(`DELETE FROM category_rules WHERE match=? AND pattern=?`).run(match, pattern);
  }

  // ---------- deleting ----------

  /** Wipes everything captured in [from, to). A pause still running is kept. */
  deleteRange(fromIso: string, toIso: string, now: Date) {
    const nowIso = iso(now);
    const run = (sql: string, ...args: unknown[]) => this.db.prepare(sql).run(...args).changes;
    const deleted = this.db.transaction(() => ({
      sessions: run(
        `DELETE FROM activity_sessions WHERE started_at < ? AND ended_at > ? AND NOT (device='all' AND kind='paused' AND ended_at > ?)`,
        toIso,
        fromIso,
        nowIso,
      ),
      visits: run(`DELETE FROM page_visits WHERE visited_at >= ? AND visited_at < ?`, fromIso, toIso),
      signals: run(`DELETE FROM signals WHERE occurred_at >= ? AND occurred_at < ?`, fromIso, toIso),
      locations: run(`DELETE FROM location_fixes WHERE occurred_at >= ? AND occurred_at < ?`, fromIso, toIso),
      speech: run(`DELETE FROM speech WHERE occurred_at >= ? AND occurred_at < ?`, fromIso, toIso),
      guesses: run(`DELETE FROM guesses WHERE at >= ? AND at < ?`, fromIso, toIso),
      events: run(`DELETE FROM events WHERE occurred_at >= ? AND occurred_at < ?`, fromIso, toIso),
      alerts: run(
        `DELETE FROM alerts WHERE (kind LIKE 'nudge%' OR kind IN ('daily','guess')) AND created_at >= ? AND created_at < ?`,
        fromIso,
        toIso,
      ),
    }))();
    this.db.pragma("wal_checkpoint(TRUNCATE)");
    return deleted;
  }

  /** Deletes raw screen text and speech older than rawHours, and the timeline older than days. */
  prune(now: Date, rawHours: number, days: number) {
    const raw = iso(new Date(now.getTime() - rawHours * 3600_000));
    const old = iso(new Date(now.getTime() - days * 86400_000));
    const run = (sql: string, arg: string) => this.db.prepare(sql).run(arg).changes;
    return this.db.transaction(() => ({
      events: run(`DELETE FROM events WHERE created_at < ?`, raw),
      speech: run(`DELETE FROM speech WHERE occurred_at < ?`, raw),
      sessions: run(`DELETE FROM activity_sessions WHERE ended_at < ?`, old),
      visits: run(`DELETE FROM page_visits WHERE visited_at < ?`, old),
      signals: run(`DELETE FROM signals WHERE occurred_at < ?`, old),
      locations: run(`DELETE FROM location_fixes WHERE occurred_at < ?`, old),
      guesses: run(`DELETE FROM guesses WHERE at < ? AND answer IS NULL`, old),
    }))();
  }
}
