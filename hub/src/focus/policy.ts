import type { Alert } from "../db.js";
import type { FocusStore } from "./store.js";

/** Kinds that always get through a focus block: his own reminders, leave-now warnings, the session's own check-ins, and anything urgent about travel or security. */
export function exempt(a: Pick<Alert, "kind" | "severity">): boolean {
  if (a.kind === "reminder" || a.kind === "leave" || a.kind === "checkin") return true;
  return a.severity === "high" && (a.kind === "travel" || a.kind === "security");
}

export interface FocusPolicy {
  /** The session id while notifications should wait, else null. */
  protectedSession(now: Date): number | null;
}

/** Notifications wait while a session runs, except during a break he asked for. */
export function focusPolicy(focus: FocusStore): FocusPolicy {
  return {
    protectedSession(now) {
      const s = focus.current(now);
      if (!s || focus.onBreak(s, now)) return null;
      return s.id;
    },
  };
}
