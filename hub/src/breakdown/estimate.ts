import { friendlyTime } from "../agent/plan.js";
import { dayIn, hourIn, localToUtc } from "../tz.js";
import type { Breakdown, Estimate, Slot, StartBy, Step, TaskType } from "./types.js";

const ceil5 = (n: number) => Math.ceil(n / 5) * 5;
const DAY = 86400_000;

export interface EstimateConfig {
  dayStart: number; // local hour the working day starts
  dayEnd: number;
  dailyMinutes: number; // most minutes of task work to plan in one day
  highFocus: [number, number]; // local hours when focus is usually best
}

/**
 * Planning-fallacy buffer. People underestimate how long tasks take, and adults with ADHD
 * misjudge time more than most, so every estimate is padded: 1.5x, more for vague or big tasks.
 */
export function multiplier(b: Pick<Breakdown, "type" | "vague">, briefLength: number, rawTotal: number): number {
  let m = 1.5;
  if (briefLength < 80) m += 0.25;
  if (b.type === "generic" || b.vague) m += 0.25;
  if (rawTotal >= 240) m += 0.25;
  return Math.min(2.25, m);
}

export function totals(b: Pick<Breakdown, "type" | "vague" | "steps">, briefLength: number): Estimate {
  const raw_total = b.steps.reduce((n, s) => n + s.minutes, 0);
  const raw_left = b.steps.filter((s) => !s.done_at).reduce((n, s) => n + s.minutes, 0);
  const m = multiplier(b, briefLength, raw_total);
  return { raw_left, buffered_left: ceil5(raw_left * m), raw_total, multiplier: m };
}

export interface CalEvent {
  title: string;
  starts_at: string | null;
  ends_at: string | null;
  all_day?: number | boolean | null;
}
export interface Gap {
  starts_at: number;
  ends_at: number;
  before: string | null; // the event that ends the gap
  after: string | null; // the event that starts it
}

const nextDay = (day: string) => {
  const [y, m, d] = day.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10);
};

/** Free time on one local day inside the working window, minus timed events padded 10 minutes each side. */
export function freeGaps(events: CalEvent[], day: string, from: number, until: number, tz: string, cfg: EstimateConfig): Gap[] {
  let start = Math.max(from, localToUtc(day, cfg.dayStart, 0, tz).getTime());
  const end = Math.min(until, localToUtc(day, cfg.dayEnd, 0, tz).getTime());
  if (end <= start) return [];
  const busy = events
    .filter((e) => !e.all_day && e.starts_at)
    .map((e) => {
      const s = Date.parse(e.starts_at!);
      const en = e.ends_at ? Date.parse(e.ends_at) : s + 3600_000;
      return { s: s - 10 * 60_000, e: en + 10 * 60_000, title: e.title };
    })
    .filter((b) => b.e > start && b.s < end)
    .sort((a, b) => a.s - b.s);
  const gaps: Gap[] = [];
  let after: string | null = null;
  for (const b of busy) {
    if (b.s > start) gaps.push({ starts_at: start, ends_at: b.s, before: b.title, after });
    if (b.e > start) {
      start = b.e;
      after = b.title;
    }
  }
  if (end > start) gaps.push({ starts_at: start, ends_at: end, before: null, after });
  return gaps.filter((g) => g.ends_at - g.starts_at >= 20 * 60_000);
}

const gapMinutes = (gs: Gap[]) => gs.reduce((n, g) => n + (g.ends_at - g.starts_at) / 60_000, 0);

/** How much task work fits in a day: at most dailyMinutes, and never more than 60% of the free time. */
export function capacity(gs: Gap[], cfg: EstimateConfig): number {
  return Math.min(cfg.dailyMinutes, Math.floor(0.6 * gapMinutes(gs)));
}

export function finishBy(due: number, now: number, type: TaskType): number {
  if (type === "admin") return due - 3600_000;
  return due - (due - now > 72 * 3600_000 ? 24 : 3) * 3600_000;
}

/**
 * The last day to start so the buffered work still fits in the free time before the deadline,
 * walking back from the finish day. Wording stays neutral: no guilt, no red.
 */
export function startBy(dueAt: string | null, bufferedLeft: number, type: TaskType, events: CalEvent[], now: Date, tz: string, cfg: EstimateConfig): StartBy {
  if (!dueAt) return { status: "none", day: null, finish_by: null, per_day_minutes: null, label: "" };
  const t = now.getTime();
  const fin = finishBy(Date.parse(dueAt), t, type);
  if (fin <= t) return { status: "past", day: null, finish_by: new Date(fin).toISOString(), per_day_minutes: null, label: "" };
  if (bufferedLeft <= 0) return { status: "ok", day: dayIn(now, tz), finish_by: new Date(fin).toISOString(), per_day_minutes: null, label: "" };
  const today = dayIn(now, tz);
  const days: string[] = [];
  for (let d = today; days.length < 120; d = nextDay(d)) {
    days.push(d);
    if (d === dayIn(new Date(fin), tz)) break;
  }
  const horizon = t + 14 * DAY;
  let acc = 0;
  for (let i = days.length - 1; i >= 0; i--) {
    const d = days[i];
    const dayStartMs = localToUtc(d, 0, 0, tz).getTime();
    const cap =
      dayStartMs > horizon
        ? cfg.dailyMinutes
        : capacity(freeGaps(events, d, i === 0 ? t : 0, fin, tz, cfg), cfg);
    acc += cap;
    if (acc >= bufferedLeft) {
      if (d === today) return { status: "today", day: d, finish_by: new Date(fin).toISOString(), per_day_minutes: null, label: "Good day to start" };
      const label = `Start by ${friendlyTime(localToUtc(d, 12, 0, tz).toISOString(), tz).split(",")[0]}`;
      return { status: "ok", day: d, finish_by: new Date(fin).toISOString(), per_day_minutes: null, label };
    }
  }
  const per = ceil5(bufferedLeft / days.length);
  const finDay = friendlyTime(new Date(fin).toISOString(), tz).split(" ")[0];
  return {
    status: "tight",
    day: today,
    finish_by: new Date(fin).toISOString(),
    per_day_minutes: per,
    label: days.length === 1 ? `About ${per} min today` : `About ${per} min a day until ${finDay}`,
  };
}

const hm = (ms: number, tz: string) => friendlyTime(new Date(ms).toISOString(), tz).split(", ")[1];

/** Where the next step fits today: right now if the free gap allows, else the best later gap. */
export function suggestSlot(step: Step, events: CalEvent[], now: Date, tz: string, cfg: EstimateConfig): Slot | null {
  const t = now.getTime();
  const day = dayIn(now, tz);
  const gaps = freeGaps(events, day, t, Infinity, tz, cfg);
  const need = (step.minutes + 5) * 60_000;
  const fits = gaps.filter((g) => g.ends_at - Math.max(g.starts_at, t) >= need);
  if (!fits.length) return null;
  const mins = (g: Gap) => Math.round((g.ends_at - Math.max(g.starts_at, t)) / 60_000);
  const nowGap = fits.find((g) => g.starts_at <= t + 60_000);
  if (nowGap) {
    const label = nowGap.before ? `You have ${mins(nowGap)} min before ${nowGap.before}. This fits.` : `You have time now. This fits.`;
    return { now: true, starts_at: new Date(t).toISOString(), ends_at: new Date(nowGap.ends_at).toISOString(), minutes: mins(nowGap), label };
  }
  const [hi0, hi1] = cfg.highFocus;
  const inHigh = (g: Gap) => {
    const h = hourIn(new Date(g.starts_at), tz);
    return h >= hi0 && h < hi1;
  };
  const pick =
    step.energy === "high"
      ? (fits.find(inHigh) ?? fits[0])
      : (fits.find((g) => !inHigh(g) || mins(g) < 40) ?? fits[0]);
  const label = `Fits at ${hm(pick.starts_at, tz)}${pick.after ? `, after ${pick.after}` : ""}`;
  return { now: false, starts_at: new Date(pick.starts_at).toISOString(), ends_at: new Date(pick.ends_at).toISOString(), minutes: mins(pick), label };
}
