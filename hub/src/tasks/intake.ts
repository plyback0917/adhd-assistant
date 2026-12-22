import { isProtected } from "./match.js";
import { isCredentialTask, noiseKind, scamScore } from "./noise.js";

/**
 * The gate every automatic task passes before it is made: is the thing it came from recent,
 * real (not a scam), and actually asking something of him? Pure rules, no model.
 */

/** How old the message/capture behind a task may be, per source. */
export const MAX_SOURCE_AGE_H: Record<string, number> = {
  whatsapp: 72,
  imessage: 72,
  gmail: 14 * 24,
  "mac.screen": 48,
  "mac.speech": 48,
  web: 48,
  bootstrap: 30 * 24,
};

export type RejectReason = "old_source" | "scam" | "transactional" | "credential" | "passed";

export interface Incoming {
  title: string;
  notes?: string | null;
  due_at: string | null;
  source: string;
  /** When the message or capture behind it happened. */
  said_at?: string | null;
  sender?: string | null;
}

export type Admit = { ok: true; due_at: string | null } | { ok: false; reason: RejectReason; detail: string };

/** An absolute date written out ("18 Dec", "December 18th", "2026-12-18", "18/12"). */
const ABS_DATE = /\b(\d{4}-\d{2}-\d{2}|\d{1,2}(st|nd|rd|th)?\s+(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\w*|(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\w*\s+\d{1,2}(st|nd|rd|th)?|\d{1,2}[/.]\d{1,2}[/.]\d{2,4})\b/i;

const H = 3600_000;

export function admit(inc: Incoming, now: Date): Admit {
  const text = `${inc.title}\n${inc.notes ?? ""}`;
  if (isProtected(inc.source)) return { ok: true, due_at: inc.due_at };

  if (isCredentialTask(inc.title)) return { ok: false, reason: "credential", detail: "a one-time code or PIN, not a task" };
  if (scamScore(text, inc.sender) >= 3) return { ok: false, reason: "scam", detail: "looks like a scam message" };
  if (inc.source === "gmail" || inc.source === "bootstrap") {
    const k = noiseKind(text);
    if (k) return { ok: false, reason: "transactional", detail: `a ${k} message, nothing to do` };
  }

  let due = inc.due_at;
  const limit = MAX_SOURCE_AGE_H[inc.source];
  const said = inc.said_at ? Date.parse(inc.said_at) : NaN;
  if (limit && Number.isFinite(said)) {
    const age = now.getTime() - said;
    const dueAhead = due ? Date.parse(due) > now.getTime() : false;
    // Old messages only count when they name an actual date that is still ahead.
    if (age > limit * H && !(dueAhead && ABS_DATE.test(inc.notes ?? ""))) {
      return { ok: false, reason: "old_source", detail: `from ${new Date(said).toISOString().slice(0, 10)}, too old to act on` };
    }
    // A relative time ("at 4ish", "tomorrow") belongs to the day it was said, not to today.
    if (due && !ABS_DATE.test(inc.notes ?? "") && Date.parse(due) - said > 8 * 24 * H) due = null;
  }
  if (due && isOneOff(text) && Date.parse(due) < now.getTime() - 6 * H) {
    return { ok: false, reason: "passed", detail: "its time has already passed" };
  }
  return { ok: true, due_at: due };
}

/** Things that only make sense at one moment: a call, a pickup, a game, a code, a meeting. */
export function isOneOff(text: string): boolean {
  return /\b(call|pick ?up|collect|meet(ing)?|play|go to|tonight|lunch|dinner|flight|board|sign[- ]?in|log ?in|link expires?|code)\b|수령|픽업/i.test(text);
}
