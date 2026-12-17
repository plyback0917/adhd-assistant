import type { Alerts } from "../sync/alerts.js";
import type { FocusStore } from "./store.js";

/**
 * The quiet "how's it going?" of Work with me, as a notification too, so it reaches him when the
 * window is behind something else. Once per due time; the app shows the same question on screen.
 */
export function checkCheckins(focus: FocusStore, alerts: Alerts, now: Date) {
  const s = focus.current(now);
  if (!s) return;
  const due = focus.checkinDueAt(s);
  if (!due || due.getTime() > now.getTime()) return;
  const mins = Math.round((now.getTime() - Date.parse(s.started_at)) / 60_000);
  alerts.raise({
    kind: "checkin",
    severity: "normal",
    title: `${mins} min in. Still on it?`,
    body: s.goal.slice(0, 160),
    url: "/app/#now",
    dedupe_key: `checkin:${s.id}:${due.toISOString()}`,
  });
}
