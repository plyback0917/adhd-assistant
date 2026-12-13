import type { Store } from "../db.js";
import type { Alerts } from "../sync/alerts.js";

/** Everything a connector needs for one poll. */
export interface SyncContext {
  store: Store;
  alerts: Alerts;
  now: () => Date;
  log: { info: (msg: string) => void; warn: (obj: unknown, msg?: string) => void };
}

/**
 * One account source polled in the background (Gmail, Google Calendar, Drive; Microsoft 365
 * later). Each poll is read-only and idempotent: re-running it never duplicates items or tasks.
 */
export interface Connector {
  id: string; // "google.gmail"
  intervalMs: number;
  enabled(): boolean;
  poll(ctx: SyncContext): Promise<string>; // short summary for logs and /sync/status
}
