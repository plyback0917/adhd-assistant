import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { Store } from "../db.js";
import type { GoogleAuth } from "../connectors/google/auth.js";
import type { MoodleToken } from "../sites/moodle/token.js";
import { generateVapidKeys } from "../phone/push.js";
import { PANES, type PermState, fullDiskAccess, screenpipeHealth } from "./permissions.js";
import { qrSvg } from "./qr.js";
import type { Tailscale } from "./tailscale.js";
import { readLocalSettings, writeLocalSettings } from "./local-config.js";

/**
 * One place that says what is connected and how to connect the rest, so the app can set itself
 * up with nothing but sign-ins. A cloud version of the hub can answer the same routes: the web app
 * only follows `action.kind`, and "native" steps are offered only inside the Mac app.
 *
 *   GET  /setup/status              everything, cheap (phones may read it)
 *   POST /setup/:id/start           what to do next: open_url | native | qr | done
 *   POST /setup/:id/disconnect
 *   POST /setup/permissions/report  the Mac app's own permission state (Accessibility)
 *   POST /setup/onboarded           the first-run screens are finished or skipped
 */
export type ItemState = "connected" | "needs_action" | "reconnect" | "unavailable";

export interface SetupAction {
  label: string;
  /** start: POST /setup/:id/start and follow the answer. native: ask the Mac app directly. */
  kind: "start" | "native";
  native?: "openSettings" | "requestAccessibility";
  pane?: string;
}

export interface SetupItem {
  id: string;
  group: "account" | "phone" | "permission";
  label: string;
  state: ItemState;
  detail: string;
  account?: string | null;
  expires_at?: string | null;
  /** Only on this Mac (QMplus sign-in, System Settings). */
  mac_only?: boolean;
  optional?: boolean;
  action: SetupAction | null;
}

export interface SetupDeps {
  store: Store;
  googleAuth: GoogleAuth;
  googleSignInDays: number;
  moodle: { token: MoodleToken; enabled: boolean; needsReconnect: () => boolean; label: string; site: string };
  tailscale: Tailscale;
  port: number;
  publicUrl: () => string;
  now: () => Date;
  /** Probes (tests replace them). */
  fullDisk?: () => PermState;
  /** Rows other features add (chats read on this Mac, sites read in the background). */
  extraItems?: () => SetupItem[] | Promise<SetupItem[]>;
  /** Their Connect buttons: an answer for POST /setup/:id/start, or null if the id isn't theirs. */
  extraStart?: (id: string) => Promise<Record<string, unknown> | null>;
  extraDisconnect?: (id: string) => boolean;
  screenpipe?: () => Promise<{ running: boolean; screen: PermState; mic: PermState }>;
  onTailscaleReady?: () => void;
}

const MAC_REPORT_KEY = "setup.mac.permissions";
const ONBOARDED_KEY = "setup.onboarded";

export function googleExpiry(auth: GoogleAuth, days: number): Date | null {
  const at = auth.savedAt();
  return at && days > 0 ? new Date(at.getTime() + days * 86400_000) : null;
}

export async function setupItems(d: SetupDeps): Promise<SetupItem[]> {
  const items: SetupItem[] = [];
  const now = d.now();

  // ---------- Google ----------
  const g = d.googleAuth.status();
  const expires = g === "connected" ? googleExpiry(d.googleAuth, d.googleSignInDays) : null;
  const soon = expires && expires.getTime() - now.getTime() < 24 * 3600_000;
  const missing = g === "connected" ? d.googleAuth.missingScopes() : [];
  items.push({
    id: "google",
    group: "account",
    label: "Google",
    state: g === "connected" ? (soon || missing.length ? "reconnect" : "connected") : g === "reauth" ? "reconnect" : g === "missing" ? "needs_action" : "unavailable",
    detail:
      g === "unconfigured"
        ? "This copy of the app has no Google sign-in set up yet."
        : g === "reauth"
          ? "Google signed the assistant out, so mail and calendar aren't being checked."
          : g === "missing"
            ? "Gmail, Calendar, Drive, Contacts and Tasks. Read-only."
            : missing.length
              ? "One more sign-in adds Contacts and Tasks."
              : soon
                ? "Google signs the assistant out within a day. Reconnect now to avoid a gap."
                : "Gmail, Calendar, Drive, Contacts and Tasks. Read-only.",
    expires_at: expires?.toISOString() ?? null,
    action: g === "unconfigured" ? null : { label: g === "connected" && !soon && !missing.length ? "Sign in again" : g === "missing" ? "Connect Google" : "Reconnect Google", kind: "start" },
  });

  // ---------- QMplus ----------
  if (d.moodle.enabled) {
    const has = d.moodle.token.exists();
    const broken = has && d.moodle.needsReconnect();
    items.push({
      id: "moodle",
      group: "account",
      label: d.moodle.label,
      state: broken ? "reconnect" : has ? "connected" : "needs_action",
      detail: broken
        ? `${d.moodle.label} stopped accepting the assistant's sign-in.`
        : has
          ? "Courses, assignments, briefs and announcements. Read-only, about once an hour."
          : "Courses, assignments and deadlines. Sign in with your university account.",
      mac_only: true,
      action: { label: has && !broken ? "Sign in again" : broken ? `Reconnect ${d.moodle.label}` : `Connect ${d.moodle.label}`, kind: "start" },
    });
  }

  // ---------- iPhone ----------
  const ts = await d.tailscale.status();
  items.push({
    id: "tailscale",
    group: "phone",
    label: "Tailscale",
    state: ts.state === "running" && ts.serving ? "connected" : "needs_action",
    detail:
      ts.state === "not_installed"
        ? "A free app that lets your iPhone reach this Mac privately. Install it, then sign in."
        : ts.state === "signed_out"
          ? "Tailscale is installed. Open it and sign in."
          : ts.serving
            ? `Your phone reaches this Mac at ${ts.dns}.`
            : "Signed in. One tap shares the assistant with your phone (only your devices can reach it).",
    account: ts.state === "running" ? ts.login || null : null,
    mac_only: true,
    optional: true,
    action:
      ts.state === "running" && ts.serving
        ? null
        : { label: ts.state === "not_installed" ? "Get Tailscale" : ts.state === "signed_out" ? "Open Tailscale" : "Turn on", kind: "start" },
  });
  const phones = d.store.phone.devices().filter((x) => !x.revoked_at);
  const reachable = ts.state === "running" && ts.serving && Boolean(d.publicUrl());
  items.push({
    id: "phone",
    group: "phone",
    label: "iPhone",
    state: phones.length ? "connected" : reachable ? "needs_action" : "unavailable",
    detail: phones.length
      ? `${phones.length === 1 ? phones[0].name : `${phones.length} phones`} connected.`
      : reachable
        ? "Scan a code with your iPhone's camera. Nothing to type."
        : "Turn on Tailscale first.",
    mac_only: true,
    optional: true,
    action: reachable ? { label: phones.length ? "Add another phone" : "Show code", kind: "start" } : null,
  });

  if (d.extraItems) items.push(...(await d.extraItems()));

  // ---------- This Mac ----------
  const report = JSON.parse(d.store.getState(MAC_REPORT_KEY) ?? "{}") as { accessibility?: boolean; at?: string };
  const fda = (d.fullDisk ?? (() => fullDiskAccess()))();
  const sp = await (d.screenpipe ?? (() => screenpipeHealth()))();
  const perm = (id: keyof typeof PANES, label: string, state: PermState, on: string, off: string, extra?: Partial<SetupItem>): SetupItem => ({
    id: `perm.${id}`,
    group: "permission",
    label,
    state: state === "on" ? "connected" : state === "off" ? "needs_action" : "unavailable",
    detail: state === "on" ? on : off,
    mac_only: true,
    action: state === "on" ? null : { label: "Open Settings", kind: "native", native: "openSettings", pane: PANES[id] },
    ...extra,
  });
  const ax: PermState = report.accessibility === undefined ? "unknown" : report.accessibility ? "on" : "off";
  items.push(
    perm("accessibility", "Accessibility", ax, "Reads window titles and text on screen.", "Lets the assistant read window titles and on-screen text. Turn on Assistant in the list.", {
      action: ax === "on" ? null : { label: "Turn on", kind: "native", native: "requestAccessibility", pane: PANES.accessibility },
    }),
    perm("fulldisk", "Full Disk Access", fda, "Reads Messages, Notes and Safari history (stays on this Mac).", "Lets the assistant read Messages, Notes and Safari history. Turn on node in the list."),
    perm("screen", "Screen Recording", sp.screen, "Screenpipe is recording the screen.", sp.running ? "Screenpipe can't see the screen. Turn on Terminal in the list." : "Screenpipe isn't running yet.", { optional: true }),
    perm("microphone", "Microphone", sp.mic, "Screenpipe is listening (only your voice is kept).", sp.running ? "Screenpipe can't hear the mic. Turn on Terminal in the list." : "Screenpipe isn't running yet.", { optional: true }),
  );
  return items;
}

export function registerSetupRoutes(app: FastifyInstance, d: SetupDeps) {
  app.get("/setup/status", async (req) => {
    if ((req.query as { fresh?: string }).fresh === "1") await d.tailscale.status(true);
    const items = await setupItems(d);
    return {
      onboarded: d.store.getState(ONBOARDED_KEY) === "1",
      host: "mac",
      items,
      // The single most useful next step, for a one-button card.
      next: items.find((i) => i.state === "reconnect") ?? items.find((i) => i.state === "needs_action" && !i.optional && i.group === "account") ?? null,
    };
  });

  app.post("/setup/onboarded", async () => {
    d.store.setState(ONBOARDED_KEY, "1");
    return { ok: true };
  });

  const Report = z.object({ accessibility: z.boolean() });
  app.post("/setup/permissions/report", async (req, reply) => {
    const p = Report.safeParse(req.body);
    if (!p.success) return reply.code(400).send({ error: "send {accessibility: boolean}" });
    d.store.setState(MAC_REPORT_KEY, JSON.stringify({ ...p.data, at: d.now().toISOString() }));
    return { ok: true };
  });

  app.post("/setup/:id/start", async (req, reply) => {
    const id = (req.params as { id: string }).id;
    switch (id) {
      case "google": {
        if (!d.googleAuth.configured) return reply.code(409).send({ error: "Google sign-in isn't set up in this copy of the app" });
        return {
          kind: "open_url",
          url: d.googleAuth.startUrl(`http://127.0.0.1:${d.port}/auth/google/callback`),
          note: "Google will say the app isn't verified (it's your own copy). Choose Advanced, then Continue.",
        };
      }
      case "moodle": {
        if (!d.moodle.enabled) return reply.code(404).send({ error: "not enabled" });
        const { launch_url } = d.moodle.token.launch();
        return {
          kind: "native",
          native: "connectMoodle",
          launch_url: `${launch_url}&confirmed=1`,
          site: d.moodle.site,
          // Outside the Mac app: a page on this Mac that takes the app link by paste.
          fallback_url: `http://127.0.0.1:${d.port}/sites/moodle/paste`,
        };
      }
      case "tailscale": {
        const ts = await d.tailscale.status(true);
        if (ts.state === "not_installed") return { kind: "open_url", url: "https://tailscale.com/download/mac" };
        if (ts.state === "signed_out") return { kind: "native", native: "openApp", app: "Tailscale", note: "Sign in in the Tailscale menu, then come back." };
        if (!ts.serving) {
          const r = await d.tailscale.serve();
          if (!r.ok) {
            if (r.approve_url) return { kind: "open_url", url: r.approve_url, note: "Tailscale asks you to allow HTTPS once. Then tap Turn on again." };
            return reply.code(502).send({ error: r.error });
          }
        }
        // Everything the phone needs, saved once (hub/.env values still win).
        const local = readLocalSettings();
        const patch: Record<string, string> = { publicUrl: `https://${ts.dns}` };
        if (ts.login) patch.tailscaleLogin = ts.login;
        if (!local.vapidPublicKey || !local.vapidPrivateKey) {
          const k = generateVapidKeys();
          patch.vapidPublicKey = k.publicKey;
          patch.vapidPrivateKey = k.privateKey;
        }
        writeLocalSettings(patch);
        await d.tailscale.status(true);
        d.onTailscaleReady?.();
        return { kind: "done" };
      }
      case "phone": {
        const base = d.publicUrl().replace(/\/$/, "");
        if (!base) return reply.code(409).send({ error: "Turn on Tailscale first" });
        const { code, expires_at } = d.store.phone.newPairingCode(d.now());
        const pair_url = `${base}/app/?pair=${code}`;
        return { kind: "qr", pair_url, qr_svg: qrSvg(pair_url), code: `${code.slice(0, 4)}-${code.slice(4)}`, expires_at };
      }
      default: {
        const r = d.extraStart ? await d.extraStart(id) : null;
        if (r) return r;
        return reply.code(404).send({ error: "unknown item" });
      }
    }
  });

  app.post("/setup/:id/disconnect", async (req, reply) => {
    const id = (req.params as { id: string }).id;
    if (id === "google") d.googleAuth.forget();
    else if (id === "moodle") d.moodle.token.forget();
    else if (d.extraDisconnect?.(id)) {
      /* handled */
    } else return reply.code(404).send({ error: "unknown item" });
    return { ok: true };
  });
}
