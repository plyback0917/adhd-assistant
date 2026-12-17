import ical, { type VEvent } from "node-ical";
import type { Store } from "../db.js";
import type { Connector } from "./types.js";
import { similarTitle } from "../sites/moodle/reader.js";

export interface Deadline {
  uid: string;
  title: string;
  course: string | null;
  due_at: string; // ISO 8601, UTC
  description: string | null;
  url: string | null;
}

/**
 * Parse a Moodle (QMplus) calendar export. Moodle puts the course short name in
 * CATEGORIES and the activity name in SUMMARY, e.g. "ECS essay is due".
 */
export function parseMoodleIcal(text: string): Deadline[] {
  const parsed = ical.sync.parseICS(text);
  const out: Deadline[] = [];
  for (const item of Object.values(parsed)) {
    if (!item || item.type !== "VEVENT") continue;
    const ev = item as VEvent;
    const when = ev.end ?? ev.start;
    if (!when) continue;
    const categories = (ev as unknown as { categories?: string[] }).categories;
    const description = typeof ev.description === "string" ? ev.description.trim() || null : null;
    const urlField = (ev as unknown as { url?: unknown }).url;
    out.push({
      uid: String(ev.uid),
      title: cleanTitle(String(ev.summary ?? "Untitled")),
      course: categories?.[0] ?? null,
      due_at: new Date(when as Date).toISOString(),
      description,
      url: typeof urlField === "string" ? urlField : null,
    });
  }
  return out.sort((a, b) => a.due_at.localeCompare(b.due_at));
}

function cleanTitle(s: string) {
  return s.replace(/\s+is due$/i, "").replace(/\s+should be completed$/i, "").trim();
}

/** Fetch the private iCal link and upsert every deadline as a task. Returns how many were synced. */
export async function syncMoodle(store: Store, icalUrl: string, fetchImpl: typeof fetch = fetch) {
  const res = await fetchImpl(icalUrl);
  if (!res.ok) throw new Error(`Moodle calendar fetch failed: HTTP ${res.status}`);
  const deadlines = parseMoodleIcal(await res.text());
  for (const d of deadlines) {
    // Already read in full through the QMplus API (see sites/moodle): that task is the one to keep.
    const eventId = /^(\d+)@/.exec(d.uid)?.[1];
    if (eventId && store.getState(`moodle:event:${eventId}`)) continue;
    // Or the API task for the same work exists under another event id: same due time, same name.
    const api = store.db
      .prepare(`SELECT title FROM tasks WHERE source='moodle' AND source_ref NOT LIKE '%@%' AND due_at=?`)
      .all(d.due_at) as Array<{ title: string }>;
    if (api.some((t) => similarTitle(t.title, d.title))) continue;
    store.upsertTask({
      title: d.course ? `${d.course}: ${d.title}` : d.title,
      due_at: d.due_at,
      source: "moodle",
      source_ref: `moodle:${d.uid}`,
      notes: d.description,
      url: d.url,
    });
  }
  return deadlines.length;
}

/** The calendar feed on the shared scheduler. The link comes from MOODLE_ICAL_URL or is made by the QMplus API connection. */
export function moodleIcalConnector(opts: { url: () => string | null; intervalMs: number; fetchImpl?: typeof fetch }): Connector {
  return {
    id: "moodle.ical",
    intervalMs: opts.intervalMs,
    enabled: () => Boolean(opts.url()),
    async poll(ctx) {
      const n = await syncMoodle(ctx.store, opts.url()!, opts.fetchImpl);
      return `synced ${n} deadlines`;
    },
  };
}
