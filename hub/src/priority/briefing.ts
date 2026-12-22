import { hourIn } from "../tz.js";
import { type Ranked, whenText } from "./index.js";

export interface BriefingInput {
  now: Date;
  tz: string;
  name?: string | null;
  nowOn: { title: string; ends_at: string | null } | null;
  next: { title: string; starts_at: string; location?: string | null } | null;
  transition: { title: string; leave_by: string; online: boolean; travel_minutes: number } | null;
  ranked: Ranked[];
  /** Something was cleared out automatically in the last day. */
  tidied: boolean;
}

const VERB = /^(prepare|write|submit|finish|complete|review|send|reply|call|pay|book|check|verify|apply|confirm|clarify|read|start|make|fix|upload|download|contact|create|log|finish|ask|tell|email|text|pick|collect|go)\b/i;
/** "Prepare the report" reads as "prepare the report" mid-sentence; names and codes keep their case. */
const lower = (s: string) => (VERB.test(s) ? s.charAt(0).toLowerCase() + s.slice(1) : s);
const isTask = (s: string) => VERB.test(s);

/** "the EMS515U Python-based report. It's worth 40% and was due 11 Dec, but a late hand-in may still count." */
function topLine(r: Ranked): string {
  const name = isTask(r.title_short) ? lower(r.title_short) : `the ${r.context && !r.title_short.includes(r.context) ? `${r.context} ` : ""}${r.title_short}`;
  const facts: string[] = [];
  if (r.weight !== null) facts.push(`worth ${r.weight}%`);
  if (r.time) facts.push(r.time.text.charAt(0).toLowerCase() + r.time.text.slice(1));
  let s = `First priority: ${name}.`;
  // "It's worth 40% and due tomorrow", "It was due 11 Dec", "It closes Fri".
  if (facts.length) s += ` It${/^(was|closed|closes)/.test(facts[0]) ? "" : "'s"} ${facts.join(" and ").replace(/ and was due/, " and was due")}`;
  if (r.flags.overdue && r.kind === "coursework" && !r.flags.check) s += facts.length ? ", but a late hand-in may still count." : " A late hand-in may still count.";
  else if (facts.length) s += ".";
  const asked = r.why.split(" · ").find((p) => / asked /.test(p));
  if (asked) s += ` ${asked}.`;
  return s;
}
const hhmm = (iso: string, tz: string) =>
  new Intl.DateTimeFormat("en-GB", { timeZone: tz, hour: "2-digit", minute: "2-digit", hour12: false }).format(new Date(iso));

/**
 * A short spoken-style summary for the top of Now: what's on, the one thing that matters and why,
 * and what comes after. Names and times only, never a count of things left undone.
 */
export function buildBriefing(b: BriefingInput): { greeting: string; lines: string[] } {
  const h = hourIn(b.now, b.tz);
  const part = h < 5 ? "Late night" : h < 12 ? "Good morning" : h < 18 ? "Good afternoon" : "Good evening";
  const greeting = b.name ? `${part}, ${b.name}.` : `${part}.`;
  const lines: string[] = [];

  // 1. The calendar.
  if (b.nowOn) lines.push(`You're in ${b.nowOn.title}${b.nowOn.ends_at ? ` until ${hhmm(b.nowOn.ends_at, b.tz)}` : ""}.`);
  else if (b.next) {
    const at = whenText(new Date(b.next.starts_at), b.now, b.tz);
    const leave = b.transition && !b.transition.online && b.transition.travel_minutes > 0 && b.transition.title === b.next.title ? `, leave by ${hhmm(b.transition.leave_by, b.tz)}` : "";
    lines.push(`${b.next.title} ${at.startsWith("today") ? `at ${hhmm(b.next.starts_at, b.tz)}` : at}${leave}.`);
  } else lines.push("Nothing on your calendar for the rest of today.");

  // 2. The one thing.
  const top = b.ranked.find((r) => r.tier === "now");
  if (top) {
    lines.push(topLine(top));
  } else lines.push("Nothing is pressing. A good moment to get ahead.");

  // 3. What follows, by name, and reassurance.
  const after = b.ranked.find((r) => r.tier === "today" && r.id !== top?.id) ?? b.ranked.find((r) => r.tier === "week");
  if (after && top) lines.push(`After that, ${isTask(after.title_short) ? lower(after.title_short) : `the ${after.title_short}`}. Everything else can wait.`);
  else if (b.tidied) lines.push("I cleared out old messages and things that had already closed. They're under Tidied away if you want one back.");
  return { greeting, lines: lines.slice(0, 3) };
}
