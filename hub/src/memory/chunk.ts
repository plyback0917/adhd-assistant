import { DISTRACTION, FOCUS } from "../activity/categories.js";
import type { TimelineEntry } from "../activity/timeline.js";

/** One stretch of the day, cut by rules alone (no model). */
export interface Chunk {
  started_at: string;
  ended_at: string;
  place: string | null;
  calendar: string | null;
  category: string | null;
  title: string;
  summary: string;
  stats: {
    active_s: number;
    apps: Array<[string, number]>;
    domains: Array<[string, number]>;
    titles: string[];
    speech_lines: number;
  };
  importance: number;
}

export interface ChunkInputs {
  timeline: TimelineEntry[];
  speech: Array<{ occurred_at: string }>;
  locations: Array<{ place: string | null; occurred_at: string }>;
  calendar: Array<{ title: string; starts_at: string | null; ends_at: string | null; all_day: number | null }>;
  /** Place known just before `from` (so the first chunk has one). */
  placeBefore?: string | null;
}

const GAP_MS = 10 * 60_000;
const MAX_MS = 60 * 60_000;
const MIN_MS = 5 * 60_000;
const SETTLE_MS = 10 * 60_000;

type Atom = {
  start: number;
  end: number;
  kind: "screen" | "speech" | "calendar" | "arrive";
  entry?: TimelineEntry;
  label?: string;
};

const ms = Date.parse;
const iso = (n: number) => new Date(n).toISOString();
const klass = (c: string | null) => (c && FOCUS.has(c as never) ? "focus" : c && DISTRACTION.has(c as never) ? "distraction" : "other");

/**
 * Cuts [from, to) into episodes. Cuts at a 10+ minute gap, a change of place, the start or end of
 * a calendar event, a switch between focus and distraction that lasts 10+ minutes, and every 60
 * minutes. Anything still in progress near `to` is left for the next run; `watermark` says where
 * the next run should start.
 */
export function chunkEpisodes(inp: ChunkInputs, fromIso: string, toIso: string): { chunks: Chunk[]; watermark: string } {
  const from = ms(fromIso);
  const to = ms(toIso);
  const atoms: Atom[] = [];
  const boundaries: number[] = [];
  const calendar = inp.calendar.filter((c) => !c.all_day && c.starts_at);
  for (const c of calendar) {
    const s = ms(c.starts_at!);
    const e = c.ends_at ? ms(c.ends_at) : s + 30 * 60_000;
    boundaries.push(s, e);
    const cs = Math.max(from, s);
    const ce = Math.min(to, e);
    if (ce > cs) atoms.push({ start: cs, end: ce, kind: "calendar", label: c.title });
  }
  for (const e of inp.timeline) {
    if (e.kind !== "active" && e.kind !== "idle") continue;
    // Idle in front of something that is not a video is not really activity.
    if (e.kind === "idle" && e.category !== "video") continue;
    let s = Math.max(from, ms(e.started_at));
    const end = Math.min(to, ms(e.ended_at));
    // Pieces of at most an hour, also cut where a calendar event starts or ends.
    while (s < end) {
      const nextBoundary = Math.min(...boundaries.filter((b) => b > s), Infinity);
      const piece = Math.min(end, s + MAX_MS, nextBoundary);
      atoms.push({ start: s, end: piece, kind: "screen", entry: e });
      s = piece;
    }
  }
  for (const sp of inp.speech) {
    const t = ms(sp.occurred_at);
    if (t >= from && t < to) atoms.push({ start: t, end: t + 5_000, kind: "speech" });
  }
  const locs = inp.locations.map((l) => ({ t: ms(l.occurred_at), place: l.place })).sort((a, b) => a.t - b.t);
  for (const l of locs) if (l.place && l.t >= from && l.t < to) atoms.push({ start: l.t, end: l.t + 1000, kind: "arrive", label: l.place });
  atoms.sort((a, b) => a.start - b.start || a.end - b.end);

  const placeAt = (t: number) => {
    let p = inp.placeBefore ?? null;
    for (const l of locs) {
      if (l.t > t) break;
      p = l.place;
    }
    return p;
  };
  const calendarAt = (t: number) =>
    calendar.find((c) => ms(c.starts_at!) <= t && t < (c.ends_at ? ms(c.ends_at) : ms(c.starts_at!) + 30 * 60_000))?.title ?? null;

  type Open = { start: number; end: number; atoms: Atom[]; place: string | null; cls: string | null };
  const raw: Open[] = [];
  let cur: Open | null = null;
  for (const a of atoms) {
    const cls = a.kind === "screen" ? klass(a.entry!.category) : null;
    if (cur) {
      const gap = a.start - cur.end >= GAP_MS;
      const placeChanged = placeAt(a.start) !== cur.place;
      const crossesCalendar = boundaries.some((b) => b > cur!.start && b <= a.start);
      const tooLong = Math.max(a.end, cur.end) - cur.start > MAX_MS;
      const flip =
        cls !== null && cur.cls !== null && cls !== cur.cls && cls !== "other" && a.end - a.start >= SETTLE_MS;
      if (gap || placeChanged || crossesCalendar || tooLong || flip) {
        raw.push(cur);
        cur = null;
      }
    }
    if (!cur) cur = { start: a.start, end: a.end, atoms: [], place: placeAt(a.start), cls: null };
    cur.atoms.push(a);
    cur.end = Math.max(cur.end, a.end);
    if (cls && cls !== "other" && cur.cls === null) cur.cls = cls;
  }
  if (cur) raw.push(cur);

  // Merge crumbs (under 5 minutes, little said) into the previous chunk when it is close by.
  const merged: Open[] = [];
  for (const c of raw) {
    const prev = merged.at(-1);
    const speech = c.atoms.filter((a) => a.kind === "speech").length;
    const small = c.end - c.start < MIN_MS && speech < 3 && !c.atoms.some((a) => a.kind === "calendar" || a.kind === "arrive");
    if (prev && small && c.start - prev.end < GAP_MS && prev.place === c.place && c.end - prev.start <= MAX_MS) {
      prev.atoms.push(...c.atoms);
      prev.end = Math.max(prev.end, c.end);
      continue;
    }
    merged.push(c);
  }

  // Only chunks that have settled; the rest wait for the next run.
  const settledBefore = to - SETTLE_MS;
  const chunks: Chunk[] = [];
  let watermark = settledBefore;
  for (const c of merged) {
    if (c.end > settledBefore) {
      watermark = Math.min(watermark, c.start);
      break;
    }
    const built = describe(c.atoms, c.start, c.end, c.place, calendarAt(c.start) ?? c.atoms.find((a) => a.kind === "calendar")?.label ?? null);
    const keep = built.stats.active_s >= 5 * 60 || built.stats.speech_lines >= 2 || c.atoms.some((a) => a.kind === "arrive" || a.kind === "calendar");
    if (keep) chunks.push(built);
  }
  return { chunks, watermark: iso(Math.max(from, watermark)) };
}

function top(map: Map<string, number>, n: number): Array<[string, number]> {
  return [...map.entries()].sort((a, b) => b[1] - a[1]).slice(0, n).map(([k, v]) => [k, Math.round(v)]);
}

const minutes = (s: number) => (s < 90 ? `${Math.max(1, Math.round(s / 60))} min` : `${Math.round(s / 60)} min`);

function describe(atoms: Atom[], start: number, end: number, place: string | null, calendar: string | null): Chunk {
  const apps = new Map<string, number>();
  const domains = new Map<string, number>();
  const cats = new Map<string, number>();
  const titles = new Map<string, number>();
  let active = 0;
  let speech = 0;
  for (const a of atoms) {
    if (a.kind === "speech") speech++;
    if (a.kind !== "screen") continue;
    const e = a.entry!;
    const s = (a.end - a.start) / 1000;
    active += s;
    if (e.app) apps.set(e.app, (apps.get(e.app) ?? 0) + s);
    if (e.domain) domains.set(e.domain, (domains.get(e.domain) ?? 0) + s);
    if (e.category) cats.set(e.category, (cats.get(e.category) ?? 0) + s);
    if (e.title) titles.set(e.title, (titles.get(e.title) ?? 0) + s);
  }
  const topApps = top(apps, 5);
  const topDomains = top(domains, 5);
  const topTitles = top(titles, 5).map(([t]) => t.slice(0, 120));
  const category = top(cats, 1)[0]?.[0] ?? null;

  const lead = topDomains[0] && topApps[0] && /chrome|safari|arc|firefox|edge|brave/i.test(topApps[0][0]) ? topDomains[0][0] : topApps[0]?.[0];
  const what = calendar ?? (lead ? `${lead}${topTitles[0] && !topTitles[0].includes(lead) ? `: ${topTitles[0]}` : ""}` : speech ? "Talking" : place ? "Out" : "Away");
  const title = `${what}${place ? ` at ${place}` : ""}`.slice(0, 120);

  const bits: string[] = [];
  if (calendar) bits.push(`During "${calendar}".`);
  if (active > 0) {
    const main = topApps.slice(0, 3).map(([a, s]) => `${a} ${minutes(s)}`).join(", ");
    bits.push(`${minutes(active)} on the Mac${category ? ` (mostly ${category})` : ""}: ${main}.`);
  }
  if (topDomains.length) bits.push(`Sites: ${topDomains.slice(0, 3).map(([d]) => d).join(", ")}.`);
  if (topTitles.length > 1) bits.push(`Windows: ${topTitles.slice(0, 3).join("; ")}.`);
  if (speech) bits.push(`Said ${speech} thing${speech === 1 ? "" : "s"} out loud.`);
  if (place) bits.push(`At ${place}.`);

  let importance = 0.3;
  if (category && FOCUS.has(category as never)) importance = 0.45;
  if (category && DISTRACTION.has(category as never)) importance = 0.2;
  if (speech >= 3 || calendar) importance = Math.max(importance, 0.5);

  return {
    started_at: iso(start),
    ended_at: iso(end),
    place,
    calendar,
    category,
    title,
    summary: bits.join(" "),
    stats: { active_s: Math.round(active), apps: topApps, domains: topDomains, titles: topTitles, speech_lines: speech },
    importance,
  };
}
