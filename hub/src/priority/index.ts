import type { Task } from "../db.js";
import { weightOf } from "../breakdown/priority.js";
import { isPastAppointment } from "../breakdown/classify.js";
import { features, isCoursework, isProtected } from "../tasks/match.js";
import { dayIn } from "../tz.js";

/**
 * Decides what matters, like a good chief of staff would: one thing now, a few for today,
 * the week behind that, and everything else out of the way. Pure rules over the task list
 * (no model), so it is instant and costs nothing on the Mac.
 */

export type Tier = "now" | "today" | "week" | "later" | "quiet";
export type Kind = "exam" | "coursework" | "job" | "travel" | "money" | "person" | "admin" | "other";

export interface Ranked {
  id: number;
  title: string;
  /** The title cut to what he'd say out loud: no course prefix, codes, weights or phone numbers. */
  title_short: string;
  /** Course code or organisation, when there is one. */
  context: string | null;
  kind: Kind;
  /** Share of the module mark, for coursework and exams. */
  weight: number | null;
  score: number;
  tier: Tier;
  time: { label: "due" | "was_due" | "closes" | "closed"; at: string; text: string } | null;
  /** One line on why it is where it is: "Due tomorrow 23:59 · 40% of EMS515U". */
  why: string;
  flags: { overdue: boolean; passed: boolean; kept: boolean; check: boolean };
  url: string | null;
  source: string;
}

export interface RankInput {
  now: Date;
  tz: string;
  /** Tasks Scott kept by hand (task_meta.auto = 'kept'). */
  kept?: ReadonlySet<number>;
  /** When a task was last seen again (task_meta.last_seen_at). */
  lastSeen?: ReadonlyMap<number, string>;
  /** Open commitments per task: who asked, or that he promised. */
  people?: ReadonlyMap<number, { who: string | null; direction: "asked" | "promised"; said_at: string; source?: string }>;
}

const H = 3600_000;
const DAY = 24 * H;

const TRAVEL = /\b(flight|e-?ticket|boarding|train|coach|ferry|check-?in for)\b|항공/i;
const JOB = /\b(internship|placement|graduate|assessment|interview|job simulation|application|apply|recruit|careers?|hirevue|arctic shores)\b/i;
const MONEY = /\b(payment|card|bank|revolut|monzo|rent|bill|invoice|tax|hmrc|refund|deposit|account (will be )?deleted|frozen|security)\b/i;
const ADMIN = /\b(survey|log ?in|sign ?in|verify|verification|create .{0,20}account|profile|password|settings|unsubscribe)\b/i;
const PERSON = /\b(reply|respond|email|message|text|call|tell|ask|confirm with|clarify with|send .{0,30}to|let .{0,20}know|meet)\b/i;
const EXAM = /\b(exam|midterm|in-?class test|viva)\b/i;
/** A window that shuts at its date, unlike coursework which can usually still go in late. */
const HARD = /\b(assessment|online test|surveys?|challenge|entries|enter:?|closes?|if needed|expires?|registration|deadline|flight|train|interview|appointment|meeting|call|exam|log in by)\b/i;

export function kindOf(t: Pick<Task, "title" | "notes" | "source">, hasPerson: boolean): Kind {
  const text = `${t.title} ${t.notes ?? ""}`;
  const f = features({ title: t.title, source: t.source, notes: t.notes });
  if (EXAM.test(t.title) && (f.courses.size || t.source === "moodle")) return "exam";
  if (isCoursework({ title: t.title, source: t.source, notes: t.notes }, f) && !JOB.test(t.title)) return "coursework";
  if (TRAVEL.test(text)) return "travel";
  if (f.application || JOB.test(t.title)) return "job";
  if (MONEY.test(t.title)) return "money";
  if (hasPerson || /^(whatsapp|imessage)$/.test(t.source) || (PERSON.test(t.title) && !ADMIN.test(t.title))) return "person";
  if (ADMIN.test(t.title)) return "admin";
  return "other";
}

function importance(kind: Kind, weight: number | null): number {
  switch (kind) {
    case "exam":
      return 85;
    case "coursework":
      return weight !== null ? Math.min(95, 40 + weight) : 50;
    case "job":
    case "travel":
      return 60;
    case "money":
      return 55;
    case "person":
      return 45;
    case "admin":
      return 20;
    default:
      return 25;
  }
}

function urgency(hoursLeft: number | null): number {
  if (hoursLeft === null) return 0.6;
  if (hoursLeft < 6) return 2.5;
  if (hoursLeft < 24) return 2.0;
  if (hoursLeft < 72) return 1.5;
  if (hoursLeft < 168) return 1.0;
  if (hoursLeft < 336) return 0.7;
  return 0.5;
}

function sourceDecay(source: string): number {
  if (isProtected(source)) return 1;
  if (source === "gmail") return 0.9;
  if (source === "whatsapp" || source === "imessage") return 0.85;
  if (source === "mac.speech") return 0.8;
  if (source === "mac.screen") return 0.7;
  return 0.85;
}

/** "EMS515U 2026/27: SEQ001 - CWK - Python-based report (40%) - Due 11 Dec" -> "Python-based report". */
export function shortTitle(title: string): string {
  let s = title
    .replace(/^apply:\s*/i, "Apply for ")
    .replace(/^(enter|clarify|submit|review|complete):\s*/i, "$1 ")
    .replace(/^[A-Z]{3}\d{3,4}[A-Z]?(\s+\d{4}\/\d{2})?\s*[:\-–]\s*/i, "")
    .replace(/^(SEQ\s*\d+\s*[-–]\s*)?(CWK\s*[-–]\s*)?/i, "")
    .replace(/\s*\(\s*\d{1,3}\s*%\s*\)/g, "")
    .replace(/\s*[-–]\s*(due|closes|deadline)\b.*$/i, "")
    .replace(/\s*\((dec|jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov)\w* \d{1,2}[^)]*deadline\)/i, "")
    .replace(/\+?\d[\d\s\u00a0\u202a\u202c]{8,}\d/g, "them")
    .replace(/\s{2,}/g, " ")
    .trim();
  // "EMS512U Instrumentation and Control – Group Coursework Report: Make a design" -> the part after the colon.
  const colon = s.match(/^[^:]{25,}:\s*(.{6,})$/);
  if (colon) s = colon[1];
  if (!s) s = title;
  s = s.charAt(0).toUpperCase() + s.slice(1);
  return s.length > 70 ? `${s.slice(0, 67).trimEnd()}…` : s;
}

function contextOf(t: Pick<Task, "title" | "notes" | "source">): string | null {
  const f = features({ title: t.title, source: t.source, notes: t.notes });
  if (f.courses.size) return [...f.courses][0];
  const org = [...f.org].find((o) => o.length > 3);
  return org ? org.charAt(0).toUpperCase() + org.slice(1) : null;
}

const fmt = (d: Date, tz: string, o: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat("en-GB", { timeZone: tz, ...o }).format(d);
const hhmm = (d: Date, tz: string) => fmt(d, tz, { hour: "2-digit", minute: "2-digit", hour12: false });

/** "today 23:59", "tomorrow 14:00", "Fri 09:00", "4 Jan". */
export function whenText(at: Date, now: Date, tz: string): string {
  const day = dayIn(at, tz);
  const today = dayIn(now, tz);
  const tomorrow = dayIn(new Date(now.getTime() + DAY), tz);
  const yesterday = dayIn(new Date(now.getTime() - DAY), tz);
  const timeMatters = hhmm(at, tz) !== "00:00";
  const t = timeMatters ? ` ${hhmm(at, tz)}` : "";
  if (day === today) return `today${t}`;
  if (day === tomorrow) return `tomorrow${t}`;
  if (day === yesterday) return `yesterday${t}`;
  const days = Math.abs(at.getTime() - now.getTime()) / DAY;
  if (days < 6 && at > now) return `${fmt(at, tz, { weekday: "short" })}${t}`;
  return fmt(at, tz, { day: "numeric", month: "short" });
}

const ago = (iso: string, now: Date) => {
  const d = Math.round((now.getTime() - Date.parse(iso)) / DAY);
  return d <= 0 ? "today" : d === 1 ? "yesterday" : `${d} days ago`;
};

const TIER_ORDER: Tier[] = ["now", "today", "week", "later", "quiet"];

export function rank(tasks: Task[], o: RankInput): Ranked[] {
  const { now, tz } = o;
  const t0 = now.getTime();
  const endOfToday = (() => {
    // The first moment of tomorrow, local time.
    let x = t0;
    const today = dayIn(now, tz);
    while (dayIn(new Date(x), tz) === today) x += H;
    return x;
  })();

  const rows = tasks
    .filter((t) => t.status === "open" && !isPastAppointment(t, now))
    .map((t) => {
      const person = o.people?.get(t.id) ?? null;
      const chatPerson = Boolean(person && (person.direction === "promised" || /^(whatsapp|imessage|speech)$/.test(person.source ?? "")));
      const kind = kindOf(t, chatPerson);
      const weight = kind === "coursework" || kind === "exam" ? weightOf(t) : null;
      const kept = o.kept?.has(t.id) ?? false;
      const due = t.due_at ? Date.parse(t.due_at) : null;
      const hoursLeft = due === null ? null : (due - t0) / H;
      const hard = kind !== "coursework" && (HARD.test(t.title) || kind === "travel" || kind === "job" || kind === "exam");
      const overdue = due !== null && due < t0;
      const passed = overdue && hard && t0 - due! > 2 * H;

      let score = importance(kind, weight);
      let quietCheck = false;
      if (overdue && !hard) {
        // Coursework late: still worth doing for a while (late hand-in often counts), fading.
        const daysLate = (t0 - due!) / DAY;
        const window = (weight ?? 0) >= 20 ? 14 : 7;
        if (daysLate > window) quietCheck = true;
        // Below anything heavy that is still ahead in the next few days.
        score *= daysLate <= 1 ? 1.3 : Math.max(0.6, 1.3 - (0.7 * (daysLate - 1)) / (window - 1));
      } else if (!overdue) {
        score *= urgency(hoursLeft);
      }
      score *= sourceDecay(t.source);
      if (due === null) {
        const seen = Date.parse(o.lastSeen?.get(t.id) ?? t.updated_at);
        const days = (t0 - seen) / DAY;
        let d = days < 2 ? 1 : days < 4 ? 0.8 : days < 7 ? 0.6 : 0.3;
        if (kept) d = Math.max(d, 0.8);
        score *= d;
      }
      score = Math.round(score * 10) / 10;

      // Why it's here, in words.
      let time: Ranked["time"] = null;
      if (due !== null) {
        const at = new Date(due);
        const label = passed ? "closed" : overdue ? "was_due" : hard && /\b(closes?|entries|survey|challenge)\b/i.test(t.title) ? "closes" : "due";
        const word = { due: "Due", was_due: "Was due", closes: "Closes", closed: "Closed" }[label];
        time = { label, at: at.toISOString(), text: `${word} ${whenText(at, now, tz)}` };
      }
      const context = contextOf(t);
      const reason: string[] = [];
      if (weight !== null) reason.push(`${weight}% of ${context ?? "the module"}`);
      else if (kind === "exam") reason.push(context ? `${context} exam` : "exam");
      else if (kind === "coursework" && context) reason.push(context);
      if (person?.direction === "asked" && person.who)
        reason.push(chatPerson ? `${cleanWho(person.who)} asked ${ago(person.said_at, now)}` : `email from ${cleanWho(person.who)}, ${ago(person.said_at, now)}`);
      if (person?.direction === "promised") reason.push(`you said you would${person.who ? ` (${cleanWho(person.who)})` : ""}`);
      if (kind === "job" && !reason.length) reason.push(context ? `${context} application` : "job application");
      if (kind === "travel" && !reason.length) reason.push(/flight/i.test(t.title) ? "your flight" : "travel");
      if (overdue && !hard && !quietCheck) reason.push("a late hand-in may still count");
      if (passed || quietCheck) reason.push("still relevant?");
      if (!time && !reason.length) reason.push(t.source === "mac.screen" ? `seen on screen ${ago(o.lastSeen?.get(t.id) ?? t.created_at, now)}` : `from ${sourceName(t.source)}`);
      const why = [time?.text, ...reason].filter(Boolean).join(" · ");

      return {
        t,
        r: {
          id: t.id,
          title: t.title,
          title_short: shortTitle(t.title),
          context,
          kind,
          weight,
          score,
          tier: "later" as Tier,
          time,
          why,
          flags: { overdue, passed, kept, check: passed || quietCheck },
          url: t.url ?? null,
          source: t.source,
        },
        due,
        hard,
      };
    })
    .sort((a, b) => b.r.score - a.r.score || (a.due ?? Infinity) - (b.due ?? Infinity) || a.r.id - b.r.id);

  // Tiers.
  let todayCount = 0;
  let nowTaken = false;
  for (const x of rows) {
    const { r, due } = x;
    if (r.flags.check) {
      r.tier = r.flags.kept ? "later" : "quiet";
      continue;
    }
    const dueToday = due !== null && due < endOfToday;
    const softLate = r.flags.overdue && due !== null && t0 - due <= 2 * DAY;
    if (!nowTaken && (r.score >= 60 || (due !== null && due - t0 < DAY))) {
      r.tier = "now";
      nowTaken = true;
      continue;
    }
    if (dueToday || softLate || (r.score >= 70 && todayCount < 3)) {
      r.tier = "today";
      todayCount++;
      continue;
    }
    const soon = due !== null && (due - t0 < 7 * DAY || (x.hard && due - t0 < 14 * DAY));
    if (soon || r.score >= 35 || r.flags.overdue) r.tier = "week";
    else r.tier = "later";
  }
  // Nothing scored high enough for "now": the top of today (or the week) still leads.
  if (!nowTaken) {
    const lead = rows.find((x) => x.r.tier === "today") ?? rows.find((x) => x.r.tier === "week");
    if (lead) lead.r.tier = "now";
  }
  return rows
    .map((x) => x.r)
    .sort((a, b) => TIER_ORDER.indexOf(a.tier) - TIER_ORDER.indexOf(b.tier) || b.score - a.score || a.id - b.id);
}

function cleanWho(who: string): string {
  const w = who.replace(/[\u202a\u202c]/g, "").replace(/\s*<.*>$/, "").trim();
  return /^\+?\d[\d\s\u00a0]{6,}$/.test(w) ? "Someone" : w.slice(0, 40);
}

function sourceName(source: string): string {
  return (
    { gmail: "your email", whatsapp: "WhatsApp", imessage: "Messages", "mac.speech": "something you said", moodle: "QMplus", manual: "you" } as Record<string, string>
  )[source] ?? source;
}

export function groupByTier(ranked: Ranked[]): Record<Tier, Ranked[]> {
  const out: Record<Tier, Ranked[]> = { now: [], today: [], week: [], later: [], quiet: [] };
  for (const r of ranked) out[r.tier].push(r);
  return out;
}
