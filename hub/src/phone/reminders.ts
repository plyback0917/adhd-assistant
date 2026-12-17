import type { Alerts } from "../sync/alerts.js";
import type { PhoneStore } from "./store.js";

const LATE_MS = 2 * 3600_000;
const STALE_MS = 12 * 3600_000;

/**
 * Raises an alert for each reminder whose time has come. Reminders go off even in quiet hours
 * (he asked for them). If the Mac was asleep, ones a little late say "Missed", and anything
 * over 12 hours old is folded into one note instead of a pile of notifications.
 */
export function checkReminders(phone: PhoneStore, alerts: Alerts, now: Date) {
  const due = phone.dueReminders(now);
  if (!due.length) return 0;
  const stale = due.filter((r) => now.getTime() - Date.parse(r.fire_at) > STALE_MS);
  for (const r of due.filter((x) => !stale.includes(x))) {
    const late = now.getTime() - Date.parse(r.fire_at) > LATE_MS;
    alerts.raise({
      kind: "reminder",
      severity: "high",
      title: late ? `Missed: ${r.text}` : r.text,
      body: late ? "This was due while the Mac was asleep." : "Reminder",
      dedupe_key: `reminder:${r.id}:${r.fire_at}`,
    });
  }
  if (stale.length) {
    alerts.raise({
      kind: "reminder",
      severity: "high",
      title: stale.length === 1 ? `Missed: ${stale[0].text}` : `${stale.length} reminders were missed`,
      body: stale.map((r) => r.text).slice(0, 4).join(" · "),
      dedupe_key: `reminder:missed:${stale.map((r) => r.id).join(",")}`,
    });
  }
  phone.markRemindersFired(
    due.map((r) => r.id),
    now,
  );
  return due.length;
}
