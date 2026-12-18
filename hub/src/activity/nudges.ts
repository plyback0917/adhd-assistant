import type { Store } from "../db.js";
import type { Alerts } from "../sync/alerts.js";
import { dayBounds, dayIn, minutesIn } from "../tz.js";
import { type Category, DISTRACTION, FOCUS } from "./categories.js";
import { activeSeconds, buildTimeline, dailyText, summarise, type TimelineEntry } from "./timeline.js";

const minutes = (n: number) => n * 60_000;

/** Timeline of the last `mins` minutes, Mac only. */
function recentTimeline(store: Store, now: Date, mins: number, universityDomains: string[]): TimelineEntry[] {
  const from = new Date(now.getTime() - minutes(mins)).toISOString();
  const to = now.toISOString();
  return buildTimeline(store.activity.sessionsBetween(from, to), from, to, store.activity.categoryRules(), universityDomains);
}

/**
 * Gentle nudges, from rules only (no model):
 * - 25 of the last 30 minutes on one distracting site or app, 09:00-22:00, while a class is on
 *   or something is due within 48 hours.
 * - 90 minutes of continuous screen time without a 5 minute break.
 * - Still on the laptop after 00:30.
 */
export function checkNudges(store: Store, alerts: Alerts, now: Date, timezone: string, universityDomains: string[] = []) {
  if (store.activity.pausedUntil(now)) return;
  const tl = recentTimeline(store, now, 120, universityDomains);
  const current = tl.at(-1);
  if (!current || current.kind === "private" || current.kind === "untracked") return;
  const localMin = minutesIn(now, timezone);
  const day = dayIn(now, timezone);

  // Distraction.
  if (localMin >= 9 * 60 && localMin < 22 * 60) {
    const since = now.getTime() - minutes(30);
    const per = new Map<string, number>();
    for (const e of tl) {
      if (!e.category || !DISTRACTION.has(e.category as Category)) continue;
      const overlap = Math.min(Date.parse(e.ended_at), now.getTime()) - Math.max(Date.parse(e.started_at), since);
      if (overlap <= 0) continue;
      const key = e.domain ?? e.app ?? "?";
      per.set(key, (per.get(key) ?? 0) + Math.min(overlap / 1000, activeSeconds(e)));
    }
    const [top, secs] = [...per.entries()].sort((a, b) => b[1] - a[1])[0] ?? [null, 0];
    if (top && secs >= 25 * 60) {
      const nowIso = now.toISOString();
      const inClass = store.eventsBetween(nowIso, nowIso).some((e) => !e.all_day);
      const due = store
        .openTasks()
        .find((t) => t.due_at && Date.parse(t.due_at) < now.getTime() + 48 * 3600_000);
      const today = store.db
        .prepare(`SELECT COUNT(*) AS n FROM alerts WHERE kind='nudge' AND dedupe_key LIKE ?`)
        .get(`nudge:distraction:%:${day}:%`) as { n: number };
      if ((inClass || due) && today.n < 4) {
        const resume = due ? store.latestResumePoint(due.id) : null;
        alerts.raise({
          kind: "nudge",
          severity: "normal",
          title: `${Math.round(secs / 60)} min on ${top}`,
          body: due
            ? `${due.title} is due soon.${resume?.location ? ` You left off at ${resume.location}.` : ""} Want to switch back?`
            : "Your class is on now.",
          dedupe_key: `nudge:distraction:${top}:${day}:${Math.floor(localMin / 60)}`,
        });
      }
    }
  }

  // Hyperfocus: continuous use with no break of 5+ minutes.
  let blockStart: number | null = null;
  let lastEnd = 0;
  for (const e of tl) {
    const using = activeSeconds(e) > 0 || e.kind === "private";
    const start = Date.parse(e.started_at);
    if (using) {
      if (blockStart === null || start - lastEnd >= minutes(5)) blockStart = start;
      lastEnd = Date.parse(e.ended_at);
    } else if (Date.parse(e.ended_at) - start >= minutes(5)) {
      blockStart = null;
    }
  }
  if (blockStart !== null && now.getTime() - lastEnd < minutes(2) && lastEnd - blockStart >= minutes(90)) {
    const focus = current.category && FOCUS.has(current.category as Category);
    alerts.raise({
      kind: "nudge",
      severity: "normal",
      title: `${Math.round((lastEnd - blockStart) / 60_000)} min without a break`,
      body: focus ? "Good run. Stand up, water, 5 minutes, then carry on." : "Time for a 5 minute break away from the screen.",
      dedupe_key: `nudge:break:${new Date(blockStart).toISOString()}`,
    });
  }

  // Late night.
  if (localMin >= 30 && localMin < 5 * 60) {
    const since = now.getTime() - minutes(15);
    const used = tl.reduce((sum, e) => {
      const overlap = Math.min(Date.parse(e.ended_at), now.getTime()) - Math.max(Date.parse(e.started_at), since);
      return overlap > 0 && (activeSeconds(e) > 0 || e.kind === "private") ? sum + overlap : sum;
    }, 0);
    if (used >= minutes(10)) {
      const next = store
        .eventsBetween(now.toISOString(), new Date(now.getTime() + 12 * 3600_000).toISOString(), 1)
        .find((e) => !e.all_day);
      alerts.raise({
        kind: "nudge-late",
        severity: "normal",
        title: "It's late",
        body: next ? `First thing tomorrow: ${next.title}. Wrap up and sleep?` : "Wrap up what you're on and head to bed?",
        dedupe_key: `nudge:late:${day}`,
      });
    }
  }
}

/** Raises the evening summary once a day after DAILY_SUMMARY_HOUR, if there was at least 30 min on screen. */
export function checkDailySummary(store: Store, alerts: Alerts, now: Date, timezone: string, hour: number, universityDomains: string[] = []) {
  if (minutesIn(now, timezone) < hour * 60) return;
  const day = dayIn(now, timezone);
  const summary = daySummary(store, day, timezone, now, universityDomains);
  if (summary.active_s < 30 * 60) return;
  const { title, body } = dailyText(summary);
  alerts.raise({ kind: "daily", severity: "normal", title, body, dedupe_key: `daily:${day}` });
}

export function daySummary(store: Store, day: string, timezone: string, now: Date, universityDomains: string[] = []) {
  const [from, to] = dayBounds(day, timezone);
  const a = store.activity;
  const timeline = buildTimeline(a.sessionsBetween(from, to), from, to, a.categoryRules(), universityDomains, now.toISOString());
  const places = [...new Set(a.locationsBetween(from, to).map((l) => l.place).filter((p): p is string => Boolean(p)))];
  return summarise(timeline, day, timezone, { places, speechLines: a.speechBetween(from, to, 10_000).length });
}
