import { createRequire } from "node:module";
import type { NotifyMeta, Notifier } from "../sync/alerts.js";
import type { PhoneStore, PushSubscriptionRow } from "./store.js";

/** What a push says on the Lock Screen. Encrypted end to end; Apple only sees that one was sent. */
export interface PushPayload {
  title: string;
  body: string;
  tag: string;
  url: string;
}

/** Sends one push. Resolves to the push service's status code; tests inject a fake. */
export type PushSender = (sub: PushSubscriptionRow, payload: PushPayload) => Promise<number>;

export interface VapidConfig {
  publicKey: string;
  privateKey: string;
  subject: string;
}

interface WebPushModule {
  sendNotification(
    sub: { endpoint: string; keys: { p256dh: string; auth: string } },
    payload: string,
    opts: { vapidDetails: VapidConfig; TTL: number; urgency?: string },
  ): Promise<{ statusCode: number }>;
  generateVAPIDKeys(): { publicKey: string; privateKey: string };
}

const require = createRequire(import.meta.url);
const webPush = () => require("web-push") as WebPushModule;

export function generateVapidKeys() {
  return webPush().generateVAPIDKeys();
}

/** Real sender using the web-push library and the VAPID keys from hub/.env. */
export function webPushSender(vapid: VapidConfig): PushSender {
  return async (sub, payload) => {
    try {
      const r = await webPush().sendNotification(
        { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
        JSON.stringify(payload),
        // Kept for a day if the phone is off; reminders and urgent alerts jump the queue.
        { vapidDetails: vapid, TTL: 24 * 3600, urgency: "high" },
      );
      return r.statusCode;
    } catch (err) {
      const code = (err as { statusCode?: number }).statusCode;
      if (typeof code === "number") return code;
      throw err;
    }
  };
}

export interface PushOptions {
  /** Alert kinds that go to the phone. Nudges and guesses are about the Mac, so they stay there. */
  kinds: string[];
  /** "full" shows the alert text on the Lock Screen; "title" hides the body; "generic" hides both. */
  detail: "full" | "title" | "generic";
  now?: () => Date;
  log?: (msg: string, extra?: unknown) => void;
}

export const DEFAULT_PUSH_KINDS = [
  "travel",
  "leave",
  "checkin",
  "security",
  "money",
  "expiry",
  "deadline",
  "calendar",
  "due",
  "auth",
  "daily",
  "reminder",
  "summary",
  "test",
];

export function buildPayload(title: string, body: string, meta: NotifyMeta | undefined, detail: PushOptions["detail"]): PushPayload {
  const tag = meta?.dedupe_key ?? `n:${Date.now()}`;
  const url = meta?.kind === "reminder" ? "/app/#capture" : "/app/";
  if (detail === "generic") return { title: "Assistant", body: "Something needs you. Open to see it.", tag, url };
  const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
  return { title: clip(title, 80), body: detail === "title" ? "" : clip(body, 120), tag, url };
}

/** Sends a notification to every subscribed phone. Gone subscriptions (404/410) are deleted. */
export async function sendToAll(phone: PhoneStore, sender: PushSender, payload: PushPayload, now: Date, log?: PushOptions["log"]) {
  let sent = 0;
  for (const sub of phone.subscriptions()) {
    try {
      const code = await sender(sub, payload);
      if (code >= 200 && code < 300) {
        phone.pushOk(sub.id, now);
        sent++;
      } else if (code === 404 || code === 410) {
        phone.deleteSubscription(sub.endpoint);
        log?.("push subscription gone, removed", { id: sub.id });
      } else {
        phone.pushFailed(sub.id);
        log?.("push failed", { id: sub.id, code });
      }
    } catch (err) {
      phone.pushFailed(sub.id);
      log?.("push error", { id: sub.id, err: String(err) });
    }
  }
  return sent;
}

/** A Notifier that sends chosen alert kinds to the phone, sharing the Mac's rate limit and quiet hours. */
export function pushNotifier(phone: PhoneStore, source: PushSender | null | { current: () => PushSender | null }, opts: PushOptions): Notifier {
  // { current } lets the keys appear later (made when the iPhone is connected) without a restart.
  return async (title, body, meta) => {
    const sender = source && typeof source === "object" ? source.current() : source;
    if (!sender) return;
    if (meta?.kind && !opts.kinds.includes(meta.kind)) return;
    await sendToAll(phone, sender, buildPayload(title, body, meta, opts.detail), (opts.now ?? (() => new Date()))(), opts.log);
  };
}

/** Runs several notifiers for each alert, so the Mac and the phone both hear about it. */
export function allNotifiers(...ns: Notifier[]): Notifier {
  return async (title, body, meta) => {
    await Promise.all(ns.map((n) => n(title, body, meta).catch(() => {})));
  };
}
