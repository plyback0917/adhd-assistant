import path from "node:path";
import { domainOf, isExcluded, stripUrl } from "../../../activity/privacy.js";
import { type Job, type SweepRecord, Unavailable } from "../../job.js";
import { type MacEnv, openCopy, requireMac } from "./env.js";

const CHROMIUM = [
  ["chrome", "Library/Application Support/Google/Chrome"],
  ["brave", "Library/Application Support/BraveSoftware/Brave-Browser"],
  ["edge", "Library/Application Support/Microsoft Edge"],
  ["arc", "Library/Application Support/Arc/User Data"],
] as const;

export interface HistoryFile {
  browser: string;
  file: string;
  kind: "chromium" | "safari";
}

export function historyFiles(env: MacEnv): HistoryFile[] {
  const out: HistoryFile[] = [];
  for (const [browser, rel] of CHROMIUM) {
    const base = path.join(env.home, rel);
    if (!env.exists(base)) continue;
    let names: string[] = [];
    try {
      names = env.readdir(base);
    } catch {
      continue;
    }
    for (const n of names) {
      if (n !== "Default" && !n.startsWith("Profile ")) continue;
      const f = path.join(base, n, "History");
      if (env.exists(f)) out.push({ browser: n === "Default" ? browser : `${browser}:${n}`, file: f, kind: "chromium" });
    }
  }
  const safari = path.join(env.home, "Library/Safari/History.db");
  out.push({ browser: "safari", file: safari, kind: "safari" });
  return out;
}

// Chromium: microseconds since 1601-01-01. Safari: seconds since 2001-01-01.
const CHROME_EPOCH_MS = Date.UTC(1601, 0, 1);
const SAFARI_EPOCH_MS = Date.UTC(2001, 0, 1);
export const toChrome = (ms: number) => (ms - CHROME_EPOCH_MS) * 1000;
export const fromChrome = (us: number) => CHROME_EPOCH_MS + us / 1000;
export const toSafari = (ms: number) => (ms - SAFARI_EPOCH_MS) / 1000;
export const fromSafari = (s: number) => SAFARI_EPOCH_MS + s * 1000;

interface Cursor {
  idx?: number;
  from?: number; // ms
  done?: number;
  blocked?: string[]; // files that need permission
  last?: Record<string, number>; // per file, where the previous run ended (for the refresh)
}

const DAY = 86400_000;

/**
 * Browser history for the last 90 days, a few days per step. Kept as one row per site per day
 * (visits, first and last time, a few page titles), never as individual visits, and with bank,
 * health and other excluded sites dropped.
 */
export function browserSweep(env: MacEnv, opts: { days?: number } = {}): Job<Cursor> {
  return {
    id: "browser",
    label: "Browser history (last 90 days)",
    kind: "source",
    async step(ctx, c, mode) {
      requireMac(env);
      const files = historyFiles(env);
      const cur: Cursor = { idx: 0, done: 0, blocked: [], last: {}, ...c };
      const now = ctx.now().getTime();
      const f = files[cur.idx ?? 0];
      if (!f) {
        const anyRead = files.length > (cur.blocked?.length ?? 0);
        if (!anyRead) throw new Unavailable("No browser history found");
        return {
          cursor: { last: cur.last },
          done: cur.done ?? 0,
          total: cur.done ?? 0,
          finished: true,
          note: cur.blocked?.length ? `Safari needs Full Disk Access` : null,
        };
      }
      const start = cur.from ?? cur.last?.[f.file] ?? now - (opts.days ?? 90) * DAY;
      const end = Math.min(now, start + (mode === "full" ? 7 : 2) * DAY);
      let opened: ReturnType<typeof openCopy>;
      try {
        opened = openCopy(env, f.file);
      } catch (err) {
        if (err instanceof Unavailable) {
          if (f.kind === "safari" && /Full Disk/.test(err.reason)) cur.blocked = [...(cur.blocked ?? []), f.file];
          return { cursor: { ...cur, idx: (cur.idx ?? 0) + 1, from: undefined }, done: cur.done ?? 0, finished: false };
        }
        throw err;
      }
      try {
        const rows = (
          f.kind === "chromium"
            ? opened.db
                .prepare(
                  `SELECT u.url, u.title, v.visit_time t FROM visits v JOIN urls u ON u.id = v.url
                   WHERE v.visit_time >= ? AND v.visit_time < ? ORDER BY v.visit_time`,
                )
                .all(toChrome(start), toChrome(end))
                .map((r) => {
                  const x = r as { url: string; title: string | null; t: number };
                  return { url: x.url, title: x.title, at: fromChrome(x.t) };
                })
            : opened.db
                .prepare(
                  `SELECT i.url, v.title, v.visit_time t FROM history_visits v JOIN history_items i ON i.id = v.history_item
                   WHERE v.visit_time >= ? AND v.visit_time < ? ORDER BY v.visit_time`,
                )
                .all(toSafari(start), toSafari(end))
                .map((r) => {
                  const x = r as { url: string; title: string | null; t: number };
                  return { url: x.url, title: x.title, at: fromSafari(x.t) };
                })
        ) as Array<{ url: string; title: string | null; at: number }>;
        const days = new Map<string, { domain: string; day: string; n: number; first: number; last: number; titles: Set<string>; paths: Set<string> }>();
        for (const r of rows) {
          const domain = domainOf(r.url);
          if (!domain || isExcluded({ url: r.url, title: r.title, domain })) continue;
          const day = new Date(r.at).toISOString().slice(0, 10);
          const k = `${day}|${domain}`;
          const d = days.get(k) ?? { domain, day, n: 0, first: r.at, last: r.at, titles: new Set(), paths: new Set() };
          d.n++;
          d.first = Math.min(d.first, r.at);
          d.last = Math.max(d.last, r.at);
          if (r.title && d.titles.size < 3) d.titles.add(r.title.slice(0, 120));
          const p = stripUrl(r.url);
          if (p && d.paths.size < 3) d.paths.add(p);
          days.set(k, d);
        }
        const records: SweepRecord[] = [...days.values()].map((d) => ({
          source: "browser",
          kind: "visit_day",
          ref: `${f.browser}:${d.day}:${d.domain}`,
          at: new Date(d.first).toISOString(),
          who: d.domain,
          title: [...d.titles][0] ?? d.domain,
          meta: { visits: d.n, last: new Date(d.last).toISOString(), titles: [...d.titles], paths: [...d.paths], browser: f.browser },
        }));
        ctx.stage(records);
        cur.done = (cur.done ?? 0) + rows.length;
        if (end >= now) {
          cur.last = { ...cur.last, [f.file]: now };
          return { cursor: { ...cur, idx: (cur.idx ?? 0) + 1, from: undefined }, done: cur.done, finished: false, note: f.browser };
        }
        return { cursor: { ...cur, from: end }, done: cur.done, finished: false, note: `${f.browser}, ${new Date(end).toISOString().slice(0, 10)}` };
      } catch (err) {
        if (/no such table/i.test(String((err as Error).message))) {
          return { cursor: { ...cur, idx: (cur.idx ?? 0) + 1, from: undefined }, done: cur.done ?? 0, finished: false };
        }
        throw err;
      } finally {
        opened.close();
      }
    },
  };
}
