import { randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { applyTriage } from "../agent/apply-triage.js";
import type { Llm } from "../agent/llm.js";
import type { Store } from "../db.js";
import type { Alerts } from "../sync/alerts.js";
import { type PushSender, sendToAll } from "./push.js";
import type { Device, PhoneStore } from "./store.js";
import { asksForReminder, parseWhen, reminderText } from "./when.js";

export interface PhoneDeps {
  store: Store;
  phone: PhoneStore;
  llm: Llm;
  alerts: Alerts;
  now: () => Date;
  timezone: () => string;
  push: { sender: PushSender | null; publicKey: string };
  /** The address the phone opens, e.g. https://mac.tail1234.ts.net (shown on the pairing page). */
  publicUrl: string | (() => string);
  log: { error: (o: unknown, m: string) => void };
}

/** The paired phone that sent this request, set by the auth hook. */
export function requestDevice(req: FastifyRequest): Device | null {
  return (req as unknown as { phoneDevice?: Device }).phoneDevice ?? null;
}
export function setRequestDevice(req: FastifyRequest, d: Device) {
  (req as unknown as { phoneDevice?: Device }).phoneDevice = d;
}

const Iso = z.string().datetime({ offset: true });

export function registerPhoneRoutes(app: FastifyInstance, d: PhoneDeps) {
  const { store, phone, llm, now } = d;

  // ---------- pairing (the code page only opens on the Mac itself; see the auth hook) ----------

  app.get("/pair", async (_req, reply) => {
    const { code, expires_at } = phone.newPairingCode(now());
    const pretty = `${code.slice(0, 4)}-${code.slice(4)}`;
    const base = typeof d.publicUrl === "function" ? d.publicUrl() : d.publicUrl;
    const url = base ? `${base.replace(/\/$/, "")}/app/` : "(open Connections > iPhone on the Mac first)";
    const mins = Math.round((Date.parse(expires_at) - now().getTime()) / 60_000);
    return reply
      .type("text/html")
      .header("cache-control", "no-store")
      .send(
        `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Pair your iPhone</title>` +
          `<body style="font:17px -apple-system,system-ui,sans-serif;max-width:34em;margin:3em auto;line-height:1.5;color:#1D1D1F;background:#FAF9F6">` +
          `<h2>Pair your iPhone</h2>` +
          `<p>1. On the iPhone, with Tailscale on, open <b>${escapeHtml(url)}</b> in Safari.</p>` +
          `<p>2. Tap Share, then <b>Add to Home Screen</b>, and open the assistant from the Home Screen.</p>` +
          `<p>3. Type this code:</p>` +
          `<p style="font:600 44px ui-monospace,Menlo,monospace;letter-spacing:.08em;margin:.3em 0">${pretty}</p>` +
          `<p style="color:#5E5E63">It works once, for ${mins} minutes. Reload this page for a new one.</p></body>`,
      );
  });

  // Scanning the pairing QR opens Safari, whose storage the Home Screen app doesn't share. So
  // Safari doesn't claim the code itself: the Home Screen app it installs starts at a link that
  // carries the code (this manifest), and claims it on first open.
  app.get("/app/pair.webmanifest", async (req, reply) => {
    const code = String((req.query as { pair?: string }).pair ?? "").toUpperCase();
    const start = /^[A-Z0-9]{8}$/.test(code) ? `/app/?pair=${code}` : "/app/";
    return reply
      .type("application/manifest+json")
      .header("cache-control", "no-store")
      .send({
        name: "Assistant",
        short_name: "Assistant",
        id: "/app/",
        start_url: start,
        scope: "/app/",
        display: "standalone",
        background_color: "#FAF9F6",
        theme_color: "#FAF9F6",
        icons: [
          { src: "/app/icons/icon-192.png", sizes: "192x192", type: "image/png" },
          { src: "/app/icons/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any maskable" },
        ],
      });
  });

  const ClaimBody = z.object({ code: z.string().min(4).max(20), name: z.string().max(60).default("iPhone") });
  app.post("/pair/claim", async (req, reply) => {
    const parsed = ClaimBody.safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.issues });
    const r = phone.claimPairingCode(parsed.data.code, parsed.data.name, now());
    if (!r) return reply.code(403).send({ error: "That code didn't work. Reload the pairing page on the Mac for a new one." });
    return { token: r.token, device: r.device };
  });

  app.get("/phone/me", async (req) => {
    const dev = requestDevice(req);
    return {
      device: dev,
      push_ready: Boolean(d.push.sender && d.push.publicKey),
      subscriptions: dev ? phone.subscriptions(dev.id).length : phone.subscriptions().length,
      timezone: d.timezone(),
      server_time: now().toISOString(),
    };
  });

  app.get("/devices", async () => phone.devices());
  app.delete("/devices/:id", async (req) => {
    phone.revokeDevice(Number((req.params as { id: string }).id), now());
    return { ok: true };
  });

  // ---------- quick capture ----------

  const CaptureBody = z.object({
    client_id: z.string().min(8).max(64).optional(),
    kind: z.enum(["note", "remind"]).optional(),
    text: z.string().trim().min(1).max(4000),
    remind_at: Iso.nullish(),
    occurred_at: Iso.optional(),
  });

  /**
   * A note or a "remind me" from the phone (the app, or the Quick capture shortcut).
   * Kept even while capture is paused: he typed or said it on purpose.
   * Notes go through the same triage as everything else, so "send Sam the slides" becomes a task.
   */
  app.post("/captures", async (req, reply) => {
    const parsed = CaptureBody.safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.issues });
    const b = parsed.data;
    const clientId = b.client_id ?? randomUUID();
    const existing = phone.captureByClientId(clientId);
    if (existing) return { capture: existing, duplicate: true };

    const t = now();
    const occurred = b.occurred_at ?? t.toISOString();
    let kind = b.kind ?? (asksForReminder(b.text) ? "remind" : "note");
    let remindAt = b.remind_at ?? null;
    let text = b.text;
    let defaulted = false;
    if (kind === "remind") {
      // Times are read relative to when he said it, not when it reached the Mac.
      if (!remindAt) {
        const when = parseWhen(b.text, new Date(occurred), d.timezone());
        if (when) remindAt = when.toISOString();
        else {
          remindAt = new Date(Math.max(t.getTime(), Date.parse(occurred)) + 60 * 60_000).toISOString();
          defaulted = true;
        }
      }
      text = reminderText(b.text);
    } else if (!b.kind) {
      kind = "note";
    }
    const capture = phone.addCapture(
      { client_id: clientId, device_id: requestDevice(req)?.id ?? null, kind, text, remind_at: remindAt, occurred_at: occurred },
      t,
    );
    if (kind === "note") {
      const event = { source: "iphone.capture", occurred_at: occurred, app: "iPhone", window: null, url: null, text };
      const eventId = store.addEvent(event);
      phone.setCaptureEvent(capture.id, eventId);
      llm
        .triage(event, t.toISOString())
        .then((tr) => {
          if (!tr) return;
          store.setTriage(eventId, tr);
          applyTriage(store, tr, { source: event.source, url: null });
        })
        .catch((err) => d.log.error({ err, eventId }, "capture triage failed"));
    }
    return { capture: phone.captureByClientId(clientId), duplicate: false, remind_at_defaulted: defaulted };
  });

  app.get("/captures", async (req) => {
    const limit = Math.min(100, Math.max(1, Number((req.query as { limit?: string }).limit ?? 20)));
    return phone.recentCaptures(limit);
  });

  // ---------- reminders ----------

  app.get("/reminders", async () => phone.openReminders());
  const rid = (req: FastifyRequest) => Number((req.params as { id: string }).id);
  app.post("/reminders/:id/done", async (req) => {
    phone.setReminderDone(rid(req), true, now());
    return { ok: true };
  });
  app.post("/reminders/:id/undone", async (req) => {
    phone.setReminderDone(rid(req), false, now());
    return { ok: true };
  });
  const SnoozeBody = z.object({ minutes: z.number().int().min(1).max(7 * 24 * 60) });
  app.post("/reminders/:id/snooze", async (req, reply) => {
    const parsed = SnoozeBody.safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.issues });
    phone.snoozeReminder(rid(req), new Date(now().getTime() + parsed.data.minutes * 60_000));
    return { ok: true };
  });

  // ---------- Lock Screen notifications (Web Push) ----------

  app.get("/push/key", async (_req, reply) => {
    if (!d.push.publicKey) return reply.code(503).send({ error: "Push isn't set up on the Mac yet (VAPID keys missing)." });
    return { key: d.push.publicKey };
  });

  const SubBody = z.object({
    endpoint: z.string().url().max(1000),
    keys: z.object({ p256dh: z.string().min(10).max(200), auth: z.string().min(8).max(100) }),
  });
  app.post("/push/subscribe", async (req, reply) => {
    const parsed = SubBody.safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.issues });
    // Only real push services, so the hub never posts to an address someone slipped in.
    const host = new URL(parsed.data.endpoint).hostname;
    if (!/(^|\.)push\.apple\.com$|(^|\.)googleapis\.com$|(^|\.)mozilla\.com$|(^|\.)windows\.com$/.test(host)) {
      return reply.code(400).send({ error: "unknown push service" });
    }
    phone.saveSubscription(requestDevice(req)?.id ?? null, { endpoint: parsed.data.endpoint, ...parsed.data.keys }, now());
    return { ok: true };
  });

  app.post("/push/unsubscribe", async (req, reply) => {
    const parsed = z.object({ endpoint: z.string().max(1000) }).safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.issues });
    phone.deleteSubscription(parsed.data.endpoint);
    return { ok: true };
  });

  app.post("/push/test", async (_req, reply) => {
    if (!d.push.sender) return reply.code(503).send({ error: "Push isn't set up on the Mac yet." });
    const sent = await sendToAll(
      phone,
      d.push.sender,
      { title: "Notifications work", body: "Reminders and urgent things will show up here.", tag: "test", url: "/app/" },
      now(),
    );
    return { sent };
  });
}

function escapeHtml(s: string) {
  return s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}
