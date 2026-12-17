import type { Store } from "../db.js";
import type { Alerts } from "../sync/alerts.js";
import { minutesIn } from "../tz.js";

const ONLINE = /(https?:\/\/|zoom|teams|meet\.google|webex|online|virtual)/i;
export const DEFAULT_TRAVEL_MIN = 15;
const SETTLE_MIN = 5;
const WARN_AHEAD_MIN = 10;

export interface Transition {
  title: string;
  starts_at: string;
  location: string | null;
  online: boolean;
  travel_minutes: number;
  leave_by: string;
  minutes_to_leave: number;
  stage: "later" | "wrap_up" | "go" | "late";
}

/** When to leave for an event: start minus travel (none online or with no place) minus five minutes to settle. */
export function leaveBy(e: { starts_at: string; location: string | null }): { at: Date; travel: number; online: boolean } {
  const online = !e.location || ONLINE.test(e.location);
  const travel = online ? 0 : DEFAULT_TRAVEL_MIN;
  return { at: new Date(Date.parse(e.starts_at) - (travel + SETTLE_MIN) * 60_000), travel, online };
}

/** The next timed event in the coming three hours, with its leave-by time and how close it is. */
export function nextTransition(store: Store, now: Date): Transition | null {
  const events = store
    .eventsBetween(now.toISOString(), new Date(now.getTime() + 3 * 3600_000).toISOString(), 10)
    .filter((e) => !e.all_day && e.starts_at && Date.parse(e.starts_at) > now.getTime());
  const e = events[0];
  if (!e) return null;
  const lb = leaveBy({ starts_at: e.starts_at!, location: e.location });
  const mins = Math.round((lb.at.getTime() - now.getTime()) / 60_000);
  const stage = mins < 0 ? "late" : mins === 0 ? "go" : mins <= WARN_AHEAD_MIN ? "wrap_up" : "later";
  return {
    title: e.title,
    starts_at: e.starts_at!,
    location: e.location,
    online: lb.online,
    travel_minutes: lb.travel,
    leave_by: lb.at.toISOString(),
    minutes_to_leave: mins,
    stage,
  };
}

/**
 * Two warnings per event, run every minute: "wrap up" ten minutes before leave-by, then
 * "time to go" at leave-by. Each is keyed per event and stage, so it goes off once.
 */
export function checkTransitions(store: Store, alerts: Alerts, now: Date, tz: string) {
  const t = nextTransition(store, now);
  if (!t) return;
  const at = new Date(t.starts_at);
  const hhmm = (() => {
    const m = minutesIn(at, tz);
    return `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
  })();
  const what = t.online ? "join" : "leave";
  const key = `leave:${t.starts_at}:${t.title.slice(0, 60)}`;
  if (t.stage === "wrap_up") {
    alerts.raise({
      kind: "leave",
      severity: "normal",
      title: `Wrap up: ${t.title} at ${hhmm}`.slice(0, 160),
      body: `Time to ${what} in ${t.minutes_to_leave} min. Note where you are so you can pick it up later.`,
      dedupe_key: `${key}:wrap`,
    });
  } else if (t.stage === "go" || (t.stage === "late" && t.minutes_to_leave > -5)) {
    alerts.raise({
      kind: "leave",
      severity: "high",
      title: `Time to ${what}: ${t.title} at ${hhmm}`.slice(0, 160),
      body: t.location && !t.online ? t.location.slice(0, 160) : null,
      dedupe_key: `${key}:go`,
    });
  }
}
