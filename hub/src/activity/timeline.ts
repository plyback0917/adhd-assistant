import { friendlyTime } from "../agent/plan.js";
import { minutesIn } from "../tz.js";
import { type Category, type CategoryRule, DISTRACTION, FOCUS, categorise } from "./categories.js";
import type { Session, SessionKind } from "./store.js";

export interface TimelineEntry {
  kind: SessionKind | "untracked";
  device: string;
  app: string | null;
  title: string | null;
  domain: string | null;
  url: string | null;
  category: Category | null;
  started_at: string;
  ended_at: string;
  seconds: number;
}

const ms = (s: string) => Date.parse(s);
const iso = (n: number) => new Date(n).toISOString();
/** Idle in front of a video still counts as watching, for up to 3 hours. */
const WATCHING_CAP_S = 3 * 3600;
const UNTRACKED_MIN_MS = 60_000;

/**
 * The day as one ordered list: Mac sessions clipped to [from, to), pauses, and holes marked
 * "untracked" (app off, Mac shut down, hub stopped). Runs of the same app and site with tiny gaps
 * are joined, because window titles change constantly.
 */
export function buildTimeline(
  sessions: Session[],
  fromIso: string,
  toIso: string,
  rules: CategoryRule[] = [],
  universityDomains: string[] = [],
  untilIso: string = toIso,
): TimelineEntry[] {
  const from = ms(fromIso);
  const to = Math.min(ms(toIso), ms(untilIso));
  const rows = sessions
    .filter((s) => s.device === "mac" || (s.device === "all" && s.kind === "paused"))
    .map((s) => ({ ...s, start: Math.max(from, ms(s.started_at)), end: Math.min(to, ms(s.ended_at)) }))
    .filter((s) => s.end > s.start)
    .sort((a, b) => a.start - b.start);

  const out: TimelineEntry[] = [];
  let cursor = from;
  const push = (e: Omit<TimelineEntry, "seconds">) => {
    const prev = out.at(-1);
    const start = ms(e.started_at);
    const end = ms(e.ended_at);
    if (end <= start) return;
    if (
      prev &&
      prev.kind === e.kind &&
      prev.app === e.app &&
      prev.domain === e.domain &&
      prev.category === e.category &&
      start - ms(prev.ended_at) < 15_000
    ) {
      prev.ended_at = iso(Math.max(end, ms(prev.ended_at)));
      prev.seconds = Math.round((ms(prev.ended_at) - ms(prev.started_at)) / 1000);
      // Keep the most recent title.
      if (e.title) prev.title = e.title;
      return;
    }
    out.push({ ...e, seconds: Math.round((end - start) / 1000) });
  };
  const gap = (end: number) => {
    if (end - cursor >= UNTRACKED_MIN_MS) {
      out.push({
        kind: "untracked",
        device: "mac",
        app: null,
        title: null,
        domain: null,
        url: null,
        category: null,
        started_at: iso(cursor),
        ended_at: iso(end),
        seconds: Math.round((end - cursor) / 1000),
      });
    }
  };
  for (const s of rows) {
    const start = Math.max(s.start, cursor);
    if (s.end <= start) continue;
    gap(start);
    const category =
      s.kind === "active" || s.kind === "idle"
        ? categorise({ app: s.app, domain: s.domain, url: s.url, title: s.title }, rules, universityDomains)
        : null;
    push({
      kind: s.kind,
      device: s.device,
      app: s.app,
      title: s.title,
      domain: s.domain,
      url: s.url,
      category,
      started_at: iso(start),
      ended_at: iso(s.end),
    });
    cursor = Math.max(cursor, s.end);
  }
  gap(to);
  return out;
}

export interface DaySummary {
  date: string;
  timezone: string;
  active_s: number;
  focus_s: number;
  distraction_s: number;
  neutral_s: number;
  idle_s: number;
  away_s: number;
  asleep_s: number;
  private_s: number;
  paused_s: number;
  untracked_s: number;
  by_category: Array<{ category: string; seconds: number }>;
  by_app: Array<{ app: string; seconds: number }>;
  by_domain: Array<{ domain: string; seconds: number }>;
  context_switches: number;
  longest_focus: { started_at: string; ended_at: string; minutes: number; app: string | null; title: string | null } | null;
  first_active: string | null;
  last_active: string | null;
  late_night_s: number;
  places: string[];
  speech_lines: number;
}

/** Seconds that count as using the laptop: active, plus idle while watching a video. */
export function activeSeconds(e: TimelineEntry): number {
  if (e.kind === "active") return e.seconds;
  if (e.kind === "idle" && e.category === "video") return Math.min(e.seconds, WATCHING_CAP_S);
  return 0;
}

const top = <K extends string>(m: Map<string, number>, key: K, n = 8) =>
  [...m.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, n)
    .map(([k, seconds]) => ({ [key]: k, seconds }) as { [P in K]: string } & { seconds: number });

export function summarise(
  entries: TimelineEntry[],
  date: string,
  timezone: string,
  extra: { places?: string[]; speechLines?: number } = {},
): DaySummary {
  const byCat = new Map<string, number>();
  const byApp = new Map<string, number>();
  const byDomain = new Map<string, number>();
  const s: DaySummary = {
    date,
    timezone,
    active_s: 0,
    focus_s: 0,
    distraction_s: 0,
    neutral_s: 0,
    idle_s: 0,
    away_s: 0,
    asleep_s: 0,
    private_s: 0,
    paused_s: 0,
    untracked_s: 0,
    by_category: [],
    by_app: [],
    by_domain: [],
    context_switches: 0,
    longest_focus: null,
    first_active: null,
    last_active: null,
    late_night_s: 0,
    places: extra.places ?? [],
    speech_lines: extra.speechLines ?? 0,
  };
  const add = (m: Map<string, number>, k: string | null, v: number) => k && m.set(k, (m.get(k) ?? 0) + v);

  let lastKey: string | null = null;
  // Longest focus run, allowing interruptions of up to 2 minutes.
  let run: { start: string; end: string; secs: number; app: string | null; title: string | null; appSecs: Map<string, number> } | null =
    null;
  let interruption = 0;
  const closeRun = () => {
    // Measured start to end, so a one-minute reply to a message doesn't shorten the block.
    const mins = run ? Math.round((Date.parse(run.end) - Date.parse(run.start)) / 60_000) : 0;
    if (run && (!s.longest_focus || mins > s.longest_focus.minutes)) {
      s.longest_focus = { started_at: run.start, ended_at: run.end, minutes: mins, app: run.app, title: run.title };
    }
    run = null;
    interruption = 0;
  };

  for (const e of entries) {
    const act = activeSeconds(e);
    switch (e.kind) {
      case "idle":
        s.idle_s += e.seconds - act;
        break;
      case "locked":
        s.away_s += e.seconds;
        break;
      case "asleep":
        s.asleep_s += e.seconds;
        break;
      case "private":
        s.private_s += e.seconds;
        break;
      case "paused":
        s.paused_s += e.seconds;
        break;
      case "untracked":
        s.untracked_s += e.seconds;
        break;
    }
    if (e.kind === "private") s.active_s += e.seconds;
    if (act > 0) {
      s.active_s += act;
      const cat = e.category ?? "other";
      add(byCat, cat, act);
      add(byApp, e.app, act);
      add(byDomain, e.domain, act);
      if (FOCUS.has(cat as Category)) s.focus_s += act;
      else if (DISTRACTION.has(cat as Category)) s.distraction_s += act;
      else s.neutral_s += act;
      s.first_active ??= e.started_at;
      s.last_active = e.ended_at;
      // Late night: active between 00:30 and 05:00 local.
      for (let t = Date.parse(e.started_at); t < Date.parse(e.started_at) + act * 1000; t += 60_000) {
        const m = minutesIn(new Date(t), timezone);
        if (m >= 30 && m < 300) s.late_night_s += Math.min(60, (Date.parse(e.started_at) + act * 1000 - t) / 1000);
      }
      if (act >= 15) {
        const key = `${e.app ?? ""}|${e.domain ?? ""}`;
        if (lastKey !== null && key !== lastKey) s.context_switches++;
        lastKey = key;
      }
    }
    // Focus runs.
    const isFocus = act > 0 && FOCUS.has((e.category ?? "other") as Category);
    if (isFocus) {
      if (!run) run = { start: e.started_at, end: e.ended_at, secs: 0, app: e.app, title: e.title, appSecs: new Map() };
      run.secs += act;
      run.end = e.ended_at;
      add(run.appSecs, e.app, act);
      const best = [...run.appSecs.entries()].sort((a, b) => b[1] - a[1])[0];
      if (best && best[0] !== run.app) run.app = best[0];
      if (e.app === run.app && e.title) run.title = e.title;
      interruption = 0;
    } else if (run) {
      interruption += e.seconds;
      if (interruption > 120) closeRun();
    }
  }
  closeRun();
  s.late_night_s = Math.round(s.late_night_s);
  s.by_category = top(byCat, "category", 10);
  s.by_app = top(byApp, "app");
  s.by_domain = top(byDomain, "domain");
  return s;
}

export function duration(seconds: number): string {
  const m = Math.round(seconds / 60);
  if (m < 60) return `${m}m`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`;
}

/** Short lines for the plan prompt and the evening summary, all in local time. */
export function summaryLines(s: DaySummary): string[] {
  if (s.active_s < 60) return [];
  const lines = [
    `Screen ${duration(s.active_s)}: ` +
      s.by_category
        .slice(0, 4)
        .map((c) => `${c.category} ${duration(c.seconds)}`)
        .join(", "),
    `Focused ${duration(s.focus_s)}, distracted ${duration(s.distraction_s)}, ${s.context_switches} switches between apps`,
  ];
  if (s.longest_focus && s.longest_focus.minutes >= 10) {
    const t = (x: string) => friendlyTime(x, s.timezone).split(", ")[1];
    lines.push(
      `Longest focus ${s.longest_focus.minutes} min in ${s.longest_focus.app ?? "?"}` +
        `${s.longest_focus.title ? ` (${s.longest_focus.title.slice(0, 60)})` : ""}, ${t(s.longest_focus.started_at)} to ${t(s.longest_focus.ended_at)}`,
    );
  }
  const distracting = s.by_domain.find((d) => d.seconds >= 600);
  if (distracting && s.distraction_s >= 600) lines.push(`Most time on a site: ${distracting.domain} ${duration(distracting.seconds)}`);
  if (s.late_night_s >= 600 && s.last_active) lines.push(`Up until ${friendlyTime(s.last_active, s.timezone).split(", ")[1]}`);
  if (s.places.length) lines.push(`Places: ${s.places.join(", ")}`);
  return lines;
}

/** The evening summary, written without the model so it costs nothing. */
export function dailyText(s: DaySummary): { title: string; body: string } {
  const title = `Today: ${duration(s.active_s)} on screen, ${duration(s.focus_s)} focused`;
  const body = summaryLines(s).slice(1).join(". ");
  return { title, body };
}
