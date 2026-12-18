import { execFile } from "node:child_process";
import type { Alert, AlertInput, Store } from "../db.js";
import { dayIn, hourIn } from "../tz.js";
import { titleRef } from "../agent/apply-triage.js";
import { type FocusPolicy, exempt } from "../focus/policy.js";

/** What a notification is about, so the phone can choose what to show and group repeats. */
export interface NotifyMeta {
  id?: number;
  kind: string;
  severity?: "high" | "normal";
  dedupe_key?: string;
}

export type Notifier = (title: string, body: string, meta?: NotifyMeta) => Promise<void>;

/** macOS notification through osascript. Arguments are passed as argv, never spliced into the script. */
export const osascriptNotifier: Notifier = (title, body) =>
  new Promise((resolve) => {
    execFile(
      "osascript",
      [
        "-e",
        "on run argv",
        "-e",
        'display notification (item 2 of argv) with title "Assistant" subtitle (item 1 of argv) sound name "Glass"',
        "-e",
        "end run",
        title,
        body,
      ],
      () => resolve(),
    );
  });

const meta = (a: Alert): NotifyMeta => ({ id: a.id, kind: a.kind, severity: a.severity, dedupe_key: a.dedupe_key });

export const noNotifier: Notifier = async () => {};

const WINDOW_MS = 10 * 60_000;
const MAX_PER_WINDOW = 3;
/** The notification budget: at most this many an hour, whatever the ten-minute window allows. */
const MAX_PER_HOUR = 4;
const QUIET_START = 23;
const QUIET_END = 7;

/**
 * Stores alerts (deduped by key) and pops up macOS notifications for new ones, at most three
 * every ten minutes. Between 23:00 and 07:00 local time only travel and security alerts pop up;
 * the rest wait in the menu until morning. Reminders Scott set himself always go off on time.
 */
export class Alerts {
  private flushing: Promise<void> | null = null;
  private again = false;
  private policy: FocusPolicy | null = null;
  /** The focus session that last held notifications back, so its end can send one summary. */
  private heldFor: number | null = null;
  /** When each budgeted notification went out (a summary counts once), for the hourly cap. */
  private sent: number[] = [];

  constructor(
    private readonly store: Store,
    private readonly notify: Notifier,
    private readonly timezone: () => string,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** While a focus or "Work with me" session runs, only exempt kinds pop up; the rest wait. */
  setPolicy(policy: FocusPolicy | null) {
    this.policy = policy;
  }

  raise(a: AlertInput): number | null {
    const id = this.store.addAlert(a);
    if (id !== null && !a.silent) void this.flush();
    return id;
  }

  /** Sends pending notifications that fit within the rate limit and quiet hours. */
  flush(): Promise<void> {
    if (this.flushing) {
      // Something arrived mid-flush: go round once more when the current pass ends.
      this.again = true;
      return this.flushing;
    }
    this.flushing = (async () => {
      do {
        this.again = false;
        await this.flushNow();
      } while (this.again);
    })().finally(() => {
      this.flushing = null;
    });
    return this.flushing;
  }

  private async flushNow() {
    const now = this.now();
    const hour = hourIn(now, this.timezone());
    const quiet = hour >= QUIET_START || hour < QUIET_END;
    // The late-night nudge is the one ordinary alert meant for quiet hours.
    const all = this.store.alertsToNotify();
    const nowIso = now.toISOString();
    // Reminders he asked for, and leave-now warnings, are never held back by quiet hours, focus or the budget.
    const always = (x: Alert) => x.kind === "reminder" || x.kind === "leave";
    for (const a of all.filter(always)) {
      await this.notify(a.title, a.body ?? "", meta(a));
      this.store.markAlertsNotified([a.id], nowIso);
    }
    let pending = all.filter((a) => !always(a) && (!quiet || a.severity === "high" || a.kind === "nudge-late"));
    const held = this.policy?.protectedSession(now) ?? null;
    if (held !== null) {
      // Protected focus: urgent travel and security only; the rest waits for the end.
      this.heldFor = held;
      pending = pending.filter(exempt);
    } else if (this.heldFor !== null) {
      this.heldFor = null;
      // Focus just ended: one calm summary instead of a burst.
      const waiting = pending.filter((a) => a.kind !== "guess");
      if (waiting.length >= 2) {
        await this.notify(`While you were focused: ${waiting.length} things`, waiting.map((a) => a.title).slice(0, 3).join(" · "), {
          kind: "summary",
          severity: waiting.some((a) => a.severity === "high") ? "high" : "normal",
          dedupe_key: `summary:focus:${nowIso}`,
        });
        this.store.markAlertsNotified(
          waiting.map((a) => a.id),
          nowIso,
        );
        return;
      }
    }
    if (!pending.length) return;
    const used = this.store.notifiedSince(new Date(now.getTime() - WINDOW_MS).toISOString());
    this.sent = this.sent.filter((x) => x > now.getTime() - 3600_000);
    const usedHour = this.sent.length;
    let room = Math.max(0, Math.min(MAX_PER_WINDOW - used, MAX_PER_HOUR - usedHour));
    if (!room) return;
    // With more waiting than room, the last slot becomes a summary of the rest.
    const direct = pending.length > room ? pending.slice(0, room - 1) : pending;
    const rest = pending.slice(direct.length);
    for (const a of direct) {
      await this.notify(a.title, a.body ?? "", meta(a));
      this.store.markAlertsNotified([a.id], nowIso);
      this.sent.push(now.getTime());
      room--;
    }
    if (rest.length && room > 0) {
      this.sent.push(now.getTime());
      await this.notify(`${rest.length} more need you`, rest.map((a) => a.title).slice(0, 3).join(" · "), {
        kind: "summary",
        severity: rest.some((a) => a.severity === "high") ? "high" : "normal",
        dedupe_key: `summary:${nowIso}`,
      });
      this.store.markAlertsNotified(
        rest.map((a) => a.id),
        nowIso,
      );
    }
  }

  /** One alert per open task that is due today (local time). Safe to call often. */
  checkDueToday() {
    const now = this.now();
    const tz = this.timezone();
    const today = dayIn(now, tz);
    for (const t of this.store.openTasks()) {
      if (!t.due_at) continue;
      const due = new Date(t.due_at);
      if (Number.isNaN(due.getTime())) continue;
      if (dayIn(due, tz) !== today || due.getTime() < now.getTime() - 3600_000) continue;
      this.raise({
        kind: "due",
        severity: "normal",
        title: `Due today: ${t.title}`.slice(0, 160),
        body: t.notes?.slice(0, 200) ?? null,
        url: t.url,
        // Keyed by title, so near-identical tasks from screen capture alert once.
        dedupe_key: `due:${titleRef("", t.title)}:${today}`,
      });
    }
  }
}
