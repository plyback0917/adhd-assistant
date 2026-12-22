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

const lower = (s: string) => (/^[A-Z][a-z]/.test(s) ? s.charAt(0).toLowerCase() + s.slice(1) : s);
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
    const why = top.why.replace(/ · still relevant\?$/, "");
    lines.push(`The one that matters most is ${lower(top.title_short)}: ${lower(why)}.`);
  } else lines.push("Nothing is pressing. A good moment to get ahead.");

  // 3. What follows, by name, and reassurance.
  const after = b.ranked.find((r) => r.tier === "today" && r.id !== top?.id) ?? b.ranked.find((r) => r.tier === "week");
  if (after && top) lines.push(`After that, ${lower(after.title_short)}. The rest can wait.`);
  else if (b.tidied) lines.push("I cleared out old messages and things that had already closed. They're under Tidied away if you want one back.");
  return { greeting, lines: lines.slice(0, 3) };
}
