import type Database from "better-sqlite3";
import type { SiteRule } from "./guard.js";
import { hostOf, neverRead } from "./guard.js";

export const BROWSER_SCHEMA = `
CREATE TABLE IF NOT EXISTS browser_sites (
  id TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  origin TEXT NOT NULL,
  hosts TEXT NOT NULL,                       -- JSON array
  login_hosts TEXT NOT NULL DEFAULT '[]',    -- JSON array
  state TEXT NOT NULL,                       -- suggested, needs_signin, connected, reconnect, off
  signed_in_at TEXT, last_ok_at TEXT, last_error TEXT
);
CREATE TABLE IF NOT EXISTS browse_pages (
  id INTEGER PRIMARY KEY,
  url TEXT NOT NULL UNIQUE,
  site_id TEXT NOT NULL,
  task_id INTEGER,                           -- not the primary key, so task merges move it
  purpose TEXT NOT NULL,                     -- details, evidence, watch
  state TEXT NOT NULL,                       -- queued, ok, blocked, login, error, refused
  next_at TEXT, last_at TEXT, hash TEXT, title TEXT,
  attempts INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS browse_pages_next ON browse_pages(state, next_at);
CREATE TABLE IF NOT EXISTS browse_log (
  at TEXT NOT NULL, url TEXT NOT NULL, state TEXT NOT NULL
);
`;

export interface BrowserSite extends SiteRule {
  label: string;
  origin: string;
  state: "suggested" | "needs_signin" | "connected" | "reconnect" | "off";
  signed_in_at: string | null;
  last_ok_at: string | null;
  last_error: string | null;
}

export interface BrowsePage {
  id: number;
  url: string;
  site_id: string;
  task_id: number | null;
  purpose: "details" | "evidence" | "watch";
  state: string;
  next_at: string | null;
  last_at: string | null;
  hash: string | null;
  title: string | null;
  attempts: number;
}

interface SiteRow {
  id: string;
  label: string;
  origin: string;
  hosts: string;
  login_hosts: string;
  state: BrowserSite["state"];
  signed_in_at: string | null;
  last_ok_at: string | null;
  last_error: string | null;
}

const toSite = (r: SiteRow): BrowserSite => ({
  ...r,
  hosts: JSON.parse(r.hosts) as string[],
  loginHosts: JSON.parse(r.login_hosts) as string[],
});

/** The registrable part of a host, roughly: qmplus.qmul.ac.uk -> qmul.ac.uk, www.ucas.com -> ucas.com. */
export function baseDomain(host: string): string {
  const parts = host.split(".");
  const twoPartTld = /^(ac|co|org|gov|nhs|net|sch|ltd|plc|me)\.(uk|kr|jp|nz|za|au)$/.test(parts.slice(-2).join("."));
  return parts.slice(twoPartTld ? -3 : -2).join(".");
}

export class BrowserStore {
  constructor(private readonly db: Database.Database) {
    db.exec(BROWSER_SCHEMA);
  }

  sites(): BrowserSite[] {
    return (this.db.prepare(`SELECT * FROM browser_sites ORDER BY id`).all() as SiteRow[]).map(toSite);
  }

  site(id: string): BrowserSite | null {
    const r = this.db.prepare(`SELECT * FROM browser_sites WHERE id=?`).get(id) as SiteRow | undefined;
    return r ? toSite(r) : null;
  }

  /** The connected site a URL belongs to, if any. */
  siteFor(url: string, states: BrowserSite["state"][] = ["connected"]): BrowserSite | null {
    const host = hostOf(url);
    if (!host) return null;
    return this.sites().find((s) => states.includes(s.state) && s.hosts.some((h) => host === h || host.endsWith(`.${h}`))) ?? null;
  }

  /** Adds a site the assistant could read (once Scott signs in). Never overwrites one he set up. */
  suggest(origin: string, label?: string, loginHosts: string[] = []): BrowserSite | null {
    const host = hostOf(origin);
    if (!host || neverRead(host)) return null;
    const id = baseDomain(host);
    this.db
      .prepare(
        `INSERT INTO browser_sites (id, label, origin, hosts, login_hosts, state) VALUES (?,?,?,?,?, 'suggested')
         ON CONFLICT(id) DO NOTHING`,
      )
      .run(id, label ?? host.replace(/^www\./, ""), new URL(origin).origin, JSON.stringify([id]), JSON.stringify(loginHosts));
    return this.site(id);
  }

  /** Forgets suggestions he never signed into that nothing points at any more. */
  dropStaleSuggestions(keep: Set<string>) {
    for (const s of this.sites()) {
      if (s.state === "suggested" && !keep.has(s.id)) {
        this.db.prepare(`DELETE FROM browser_sites WHERE id=? AND state='suggested'`).run(s.id);
        this.db.prepare(`DELETE FROM browse_pages WHERE site_id=?`).run(s.id);
      }
    }
  }

  setState(id: string, state: BrowserSite["state"], now: Date, err: string | null = null) {
    const t = now.toISOString();
    this.db
      .prepare(
        `UPDATE browser_sites SET state=?,
           signed_in_at=CASE WHEN ?='connected' AND state!='connected' THEN ? ELSE signed_in_at END,
           last_error=? WHERE id=?`,
      )
      .run(state, state, t, err, id);
  }

  markOk(id: string, now: Date) {
    this.db.prepare(`UPDATE browser_sites SET last_ok_at=?, last_error=NULL, state='connected' WHERE id=?`).run(now.toISOString(), id);
  }

  /** Queues a page (or re-queues one that's due). Same URL is one row. */
  enqueue(p: { url: string; site_id: string; task_id?: number | null; purpose: BrowsePage["purpose"]; at: Date }) {
    this.db
      .prepare(
        `INSERT INTO browse_pages (url, site_id, task_id, purpose, state, next_at) VALUES (?,?,?,?, 'queued', ?)
         ON CONFLICT(url) DO UPDATE SET task_id=COALESCE(excluded.task_id, task_id),
           purpose=CASE WHEN purpose='watch' THEN 'watch' ELSE excluded.purpose END`,
      )
      .run(p.url, p.site_id, p.task_id ?? null, p.purpose, p.at.toISOString());
  }

  page(url: string): BrowsePage | null {
    return (this.db.prepare(`SELECT * FROM browse_pages WHERE url=?`).get(url) as BrowsePage | undefined) ?? null;
  }

  due(now: Date, limit: number): BrowsePage[] {
    return this.db
      .prepare(
        `SELECT p.* FROM browse_pages p JOIN browser_sites s ON s.id=p.site_id
         WHERE s.state='connected' AND p.state NOT IN ('refused') AND (p.next_at IS NULL OR p.next_at <= ?)
         ORDER BY p.purpose='watch', p.next_at LIMIT ?`,
      )
      .all(now.toISOString(), limit) as BrowsePage[];
  }

  done(id: number, r: { state: string; hash?: string | null; title?: string | null; next_at: Date | null; now: Date }) {
    this.db
      .prepare(
        `UPDATE browse_pages SET state=?, hash=COALESCE(?, hash), title=COALESCE(?, title), next_at=?, last_at=?,
           attempts=CASE WHEN ? IN ('ok') THEN 0 ELSE attempts+1 END WHERE id=?`,
      )
      .run(r.state, r.hash ?? null, r.title ?? null, r.next_at?.toISOString() ?? null, r.now.toISOString(), r.state, id);
    this.db.prepare(`INSERT INTO browse_log (at, url, state) SELECT ?, url, ? FROM browse_pages WHERE id=?`).run(r.now.toISOString(), r.state, id);
  }

  readsSince(iso: string): number {
    return (this.db.prepare(`SELECT COUNT(*) AS n FROM browse_log WHERE at >= ?`).get(iso) as { n: number }).n;
  }

  pages(limit = 50): BrowsePage[] {
    return this.db.prepare(`SELECT * FROM browse_pages ORDER BY COALESCE(last_at, next_at) DESC LIMIT ?`).all(limit) as BrowsePage[];
  }

  prune(beforeIso: string) {
    this.db.prepare(`DELETE FROM browse_log WHERE at < ?`).run(beforeIso);
  }
}
