import { dayIn, localToUtc, minutesIn } from "../tz.js";

/** Adds whole days to a YYYY-MM-DD day. */
function addDays(day: string, n: number) {
  const [y, m, d] = day.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

const WORD_NUM: Record<string, number> = { a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, ten: 10, twenty: 20, thirty: 30 };

/**
 * Finds when a spoken "remind me" should go off, in local time. Understands "in 20 minutes",
 * "in an hour", "in half an hour", "at 5", "at 5:30pm", "at 17:30", "tonight", "this evening",
 * "this afternoon", "tomorrow", "tomorrow morning" and "tomorrow at 9". Returns null if the
 * text says no time. "at 5" means the next 5 o'clock, morning or afternoon, that is still ahead.
 */
export function parseWhen(text: string, now: Date, tz: string): Date | null {
  const t = text.toLowerCase();

  const rel = t.match(/\bin\s+(half an hour|(\d+|an?|one|two|three|four|five|ten|twenty|thirty)\s*(min(?:ute)?s?|h(?:ou)?rs?|hours?))\b/);
  if (rel) {
    if (rel[1] === "half an hour") return new Date(now.getTime() + 30 * 60_000);
    const n = /\d/.test(rel[2]) ? Number(rel[2]) : WORD_NUM[rel[2]] ?? 1;
    const minutes = rel[3].startsWith("h") ? n * 60 : n;
    return new Date(now.getTime() + minutes * 60_000);
  }

  const today = dayIn(now, tz);
  const nowMin = minutesIn(now, tz);
  const tomorrow = /\btomorrow\b/.test(t);
  const day = tomorrow ? addDays(today, 1) : today;

  const at = t.match(/\bat\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm|a\.m\.|p\.m\.)?/);
  if (at) {
    let h = Number(at[1]);
    const m = Number(at[2] ?? 0);
    const ampm = at[3]?.[0];
    if (h > 23 || m > 59) return null;
    if (ampm === "p" && h < 12) h += 12;
    if (ampm === "a" && h === 12) h = 0;
    if (!ampm && h <= 12 && !tomorrow) {
      // "at 5" with no am/pm: the next 5 o'clock that is still ahead today, else tomorrow morning.
      const morning = (h % 12) * 60 + m;
      const evening = morning + 12 * 60;
      if (morning > nowMin) return localToUtc(today, Math.floor(morning / 60), m, tz);
      if (evening > nowMin && evening < 24 * 60) return localToUtc(today, Math.floor(evening / 60), m, tz);
      return localToUtc(addDays(today, 1), h % 12, m, tz);
    }
    if (!ampm && tomorrow && h < 7) h += 12; // "tomorrow at 3" is the afternoon
    const target = localToUtc(day, h, m, tz);
    return target > now || tomorrow ? target : localToUtc(addDays(today, 1), h, m, tz);
  }

  const slot = (h: number) => {
    const target = localToUtc(day, h, 0, tz);
    return target > now ? target : null;
  };
  if (/\bmorning\b/.test(t)) return tomorrow ? slot(9) : slot(9) ?? localToUtc(addDays(today, 1), 9, 0, tz);
  if (/\b(tonight|this evening)\b/.test(t)) return slot(20) ?? new Date(now.getTime() + 60 * 60_000);
  if (/\bthis afternoon\b/.test(t)) return slot(15) ?? new Date(now.getTime() + 60 * 60_000);
  if (/\b(lunch|lunchtime)\b/.test(t)) return slot(12) ?? localToUtc(addDays(today, 1), 12, 0, tz);
  if (tomorrow) return localToUtc(day, 9, 0, tz);
  return null;
}

/** "Remind me to call Mum at 5" -> "Call Mum". Keeps the text if nothing to strip. */
export function reminderText(text: string): string {
  let s = text
    .replace(/^\s*(hey\s+)?(please\s+)?remind me\s+(to\s+|that\s+|about\s+)?/i, "")
    .replace(/\b(in\s+(half an hour|(\d+|an?|one|two|three|four|five|ten|twenty|thirty)\s*(min(?:ute)?s?|h(?:ou)?rs?|hours?)))\b/i, "")
    .replace(/\b(tomorrow\s+)?at\s+\d{1,2}(:\d{2})?\s*(am|pm|a\.m\.|p\.m\.)?/i, "")
    .replace(/\b(tomorrow( morning)?|tonight|this (evening|afternoon|morning))\b/i, "")
    .replace(/\s{2,}/g, " ")
    .replace(/[\s,.;:-]+$/, "")
    .trim()
    .replace(/^(to|that|about)\s+/i, "");
  if (!s) s = text.trim();
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/** True when a note reads like a request for a reminder. */
export const asksForReminder = (text: string) => /^\s*(hey\s+)?(please\s+)?remind me\b/i.test(text);
