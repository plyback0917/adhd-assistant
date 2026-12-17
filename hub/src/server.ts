import net from "node:net";
import { timingSafeEqual } from "node:crypto";
import Fastify from "fastify";
import { z } from "zod";
import { config } from "./config.js";
import { openDb } from "./db.js";
import { moodleIcalConnector, syncMoodle } from "./connectors/moodle.js";
import { MoodleToken } from "./sites/moodle/token.js";
import { moodleReader } from "./sites/moodle/reader.js";
import { allowedReaders, siteConnector } from "./sites/index.js";
import { SITE_HANDOFF_ROUTES, registerSiteRoutes, siteCorsHeaders } from "./sites/routes.js";
import { readBattery } from "./bootstrap/sources/mac/battery.js";
import { type Llm, defaultLlm } from "./agent/llm.js";
import { applyTriage } from "./agent/apply-triage.js";
import { friendlyTime } from "./agent/plan.js";
import { GoogleAuth } from "./connectors/google/auth.js";
import { gmailConnector } from "./connectors/google/gmail.js";
import { calendarConnector } from "./connectors/google/calendar.js";
import { driveConnector } from "./connectors/google/drive.js";
import { Alerts, type Notifier, noNotifier, osascriptNotifier } from "./sync/alerts.js";
import { Scheduler } from "./sync/scheduler.js";
import { drainMailTriage } from "./sync/triage-worker.js";
import { registerActivityRoutes } from "./activity/routes.js";
import { checkDailySummary, checkNudges, daySummary } from "./activity/nudges.js";
import { updateGuess } from "./activity/infer.js";
import { isExcluded } from "./activity/privacy.js";
import { summaryLines } from "./activity/timeline.js";
import { dayIn } from "./tz.js";
import { createBootstrap } from "./bootstrap/index.js";
import { registerBootstrapRoutes } from "./bootstrap/routes.js";
import type { MemorySink } from "./bootstrap/sink.js";
import type { Job } from "./bootstrap/job.js";
import type { MacEnv } from "./bootstrap/sources/mac/env.js";

export interface ServerOptions {
  googleAuth?: GoogleAuth;
  notifier?: Notifier;
  now?: () => Date;
  /** Life memory: also receives everything the first-launch sweep learns. */
  memorySink?: MemorySink;
  bootstrapJobs?: Job[];
  macEnv?: MacEnv;
  /** QMplus web-service token file and fetch (tests). */
  moodleToken?: MoodleToken;
  siteFetch?: typeof fetch;
  /** Called when a site task is new or changed, e.g. to break it down into steps. */
  onSiteTaskChanged?: (taskId: number) => void;
}

function isLoopback(ip: string) {
  return ip === "127.0.0.1" || ip === "::1" || ip === "::ffff:127.0.0.1";
}

function tokenIs(header: string | undefined, token: string): boolean {
  if (!token || !header) return false;
  const a = Buffer.from(header);
  const b = Buffer.from(`Bearer ${token}`);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Routes the iPhone's token may use: report what happens and pause capture, never read anything. */
const PHONE_ROUTES = ["/phone/events", "/location", "/capture/pause", "/capture/resume", "/capture/state"];

export function buildServer(store = openDb(config.dbPath), llm: Llm = defaultLlm(), opts: ServerOptions = {}) {
  const app = Fastify({ logger: true });
  const now = opts.now ?? (() => new Date());
  const googleAuth =
    opts.googleAuth ??
    new GoogleAuth({
      clientId: config.googleClientId,
      clientSecret: config.googleClientSecret,
      tokenPath: config.googleTokenPath,
    });
  const alerts = new Alerts(
    store,
    opts.notifier ?? (config.alertNotify === "osascript" ? osascriptNotifier : noNotifier),
    () => config.timezone,
    now,
  );
  const moodleToken = opts.moodleToken ?? new MoodleToken(config.moodleUrl, config.moodleTokenPath);
  const readers = allowedReaders(
    [
      moodleReader({
        site: config.moodleUrl,
        token: moodleToken,
        intervalMs: config.moodleSyncMinutes * 60_000,
        fetchImpl: opts.siteFetch,
        lowBattery: async () => {
          const b = await readBattery();
          return Boolean(b?.onBattery && (b.percent ?? 100) < 30);
        },
      }),
    ],
    config.sitesAllowed,
  );
  const moodleIcalUrl = () => config.moodleIcalUrl || moodleToken.read()?.ical_url || null;
  const scheduler = new Scheduler(
    [
      moodleIcalConnector({ url: moodleIcalUrl, intervalMs: config.moodlePollMinutes * 60_000, fetchImpl: opts.siteFetch }),
      ...readers.map((r) => siteConnector(r, { onTaskChanged: (id) => opts.onSiteTaskChanged?.(id) })),
      gmailConnector(googleAuth, {
        intervalMs: config.gmailPollMinutes * 60_000,
        universityDomains: config.universityDomains,
      }),
      calendarConnector(googleAuth, { intervalMs: config.calendarPollMinutes * 60_000, timezone: () => config.timezone }),
      driveConnector(googleAuth, { intervalMs: config.drivePollMinutes * 60_000 }),
    ],
    { store, alerts, now, log: { info: (m) => app.log.info(m), warn: (o, m) => app.log.warn(o, m) } },
    async (id) => {
      if (id === "google.gmail") await drainMailTriage(store, llm, alerts, config.gmailTriagePerPoll, now);
    },
  );
  // First launch: read everything already connected, in the background, gently.
  const bootstrap = createBootstrap({
    store,
    llm,
    googleAuth,
    now,
    log: (m) => app.log.info(m),
    memorySink: opts.memorySink,
    macEnv: opts.macEnv,
    jobs: opts.bootstrapJobs,
  });
  /** Raises one "reconnect Google" alert when the saved sign-in stops working. */
  const checkGoogleAuth = () => {
    if (googleAuth.status() === "reauth") {
      alerts.raise({
        kind: "auth",
        severity: "high",
        title: "Reconnect Google",
        body: "Google sign-in expired, so mail and calendar are not being checked. Open the assistant menu to reconnect.",
        url: `http://127.0.0.1:${config.port}/auth/google/start`,
        dedupe_key: `auth:google:${now().toISOString().slice(0, 10)}`,
      });
    } else if (googleAuth.status() === "connected" && googleAuth.missingScopes().length) {
      // The sign-in predates Contacts and Tasks: one more consent adds them (same account).
      alerts.raise({
        kind: "auth",
        severity: "normal",
        title: "One more Google sign-in adds Contacts and Tasks",
        body: "So the assistant knows who people are and what's on your Google Tasks. Same account, read-only.",
        url: `http://127.0.0.1:${config.port}/auth/google/start`,
        dedupe_key: `auth:google:scopes:${googleAuth.missingScopes().join(",").length}`,
      });
    }
  };

  // Every route needs the shared token, so only your own devices can talk to the hub.
  // Google sign-in pages are opened in a browser (which can't send the token), so they
  // are allowed without it, but only from this Mac itself.
  app.addHook("onRequest", async (req, reply) => {
    if (req.url === "/health") return;
    // Connecting QMplus: a page on QMplus in Scott's own browser hands the app link to this Mac.
    const reqPath = req.url.split("?")[0];
    if (SITE_HANDOFF_ROUTES.includes(reqPath)) {
      const proxied = req.headers["x-forwarded-for"] || req.headers["tailscale-user-login"];
      if (!isLoopback(req.ip) || proxied) return reply.code(403).send({ error: "only from this Mac" });
      const cors = siteCorsHeaders(req.headers.origin, config.moodleUrl);
      if (cors) reply.headers(cors);
      if (req.method === "OPTIONS") return reply.code(204).send();
      return;
    }
    if (req.url.startsWith("/auth/google/")) {
      // Requests proxied by `tailscale serve` also arrive from loopback; they carry forwarding headers.
      const proxied = req.headers["x-forwarded-for"] || req.headers["tailscale-user-login"];
      if (!isLoopback(req.ip) || proxied) return reply.code(403).send({ error: "only from this Mac" });
      return;
    }
    if (tokenIs(req.headers.authorization, config.hubToken)) return;
    const path = req.url.split("?")[0];
    if (tokenIs(req.headers.authorization, config.phoneToken) && PHONE_ROUTES.includes(path)) return;
    return reply.code(401).send({ error: "unauthorized" });
  });

  app.get("/health", async () => ({ ok: true, google: googleAuth.status() }));

  const redirectUri = () => `http://127.0.0.1:${config.port}/auth/google/callback`;
  const page = (title: string, text: string) =>
    `<!doctype html><meta charset="utf-8"><title>${title}</title>` +
    `<body style="font:16px -apple-system,sans-serif;max-width:32em;margin:4em auto;line-height:1.5">` +
    `<h2>${title}</h2><p>${text}</p></body>`;

  app.get("/auth/google/start", async (_req, reply) => {
    if (!googleAuth.configured) {
      return reply
        .code(400)
        .type("text/html")
        .send(page("Google is not set up", "GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET are missing from hub/.env."));
    }
    return reply.redirect(googleAuth.startUrl(redirectUri()));
  });

  app.get("/auth/google/callback", async (req, reply) => {
    const q = req.query as { state?: string; code?: string; error?: string };
    if (q.error || !q.code || !q.state) {
      return reply.code(400).type("text/html").send(page("Not connected", `Google said: ${escapeHtml(q.error ?? "no code")}.`));
    }
    try {
      await googleAuth.finish(q.state, q.code);
    } catch (err) {
      return reply.code(400).type("text/html").send(page("Not connected", escapeHtml((err as Error).message)));
    }
    store.resolveAlert(`auth:google:${now().toISOString().slice(0, 10)}`);
    void scheduler.runAll();
    bootstrap.poke();
    return reply
      .type("text/html")
      .send(
        page(
          "Google connected",
          "The assistant can now read your Gmail, Calendar, Drive file list, Contacts and Tasks (read-only). It's getting to know you in the background. You can close this tab.",
        ),
      );
  });

  const EventBody = z.object({
    source: z.string().min(1),
    occurred_at: z.string().datetime({ offset: true }),
    app: z.string().nullish(),
    window: z.string().nullish(),
    url: z.string().nullish(),
    text: z.string().min(1).max(20000),
  });

  // The Mac app posts batches of captured activity here.
  app.post("/events", async (req, reply) => {
    const parsed = z.array(EventBody).max(100).safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.issues });
    if (store.activity.pausedUntil(now())) return { stored: 0, paused: true };
    const ids: number[] = [];
    for (const e of parsed.data) {
      // The Mac filters first; this is the backstop. Nothing captured during a pause is kept.
      if (isExcluded({ app: e.app, title: e.window, url: e.url }) || store.activity.wasPaused(e.occurred_at)) continue;
      const id = store.addEvent(e);
      ids.push(id);
      // Triage in the background so the Mac app never waits on the model.
      llm
        .triage(e, new Date().toISOString())
        .then((t) => {
          if (!t) return;
          store.setTriage(id, t);
          applyTriage(store, t, { source: e.source, url: e.url ?? null });
        })
        .catch((err) => app.log.error({ err, id }, "triage failed"));
    }
    return { stored: ids.length };
  });

  app.get("/tasks", async () =>
    store.openTasks().map((t) => ({ ...t, resume: store.latestResumePoint(t.id) })),
  );

  const ResumeBody = z.object({
    task_id: z.number().int(),
    captured_at: z.string().datetime({ offset: true }),
    app: z.string().nullable(),
    document: z.string().nullable(),
    location: z.string().nullable(),
    progress: z.string().nullable(),
    context: z.array(z.string()).max(50),
    summary: z.string().min(1),
  });
  app.post("/resume-points", async (req, reply) => {
    const parsed = ResumeBody.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.issues });
    return { id: store.addResumePoint(parsed.data) };
  });

  app.post("/tasks/:id/done", async (req) => {
    store.setTaskStatus(Number((req.params as { id: string }).id), "done");
    return { ok: true };
  });

  // Repeated clicks share one plan; a fresh plan is written at most every 10 minutes.
  let planCache: { at: number; plan: Promise<string> } | null = null;
  app.get("/plan/today", async (req) => {
    const fresh = (req.query as { fresh?: string }).fresh === "1";
    if (!fresh && planCache && Date.now() - planCache.at < 10 * 60_000) return { plan: await planCache.plan };
    const since = new Date(Date.now() - 24 * 3600_000).toISOString();
    const recent = store
      .recentEvents(since, 15)
      .map((e) => `${e.occurred_at} ${e.app ?? e.source}: ${e.window ?? ""}`.trim());
    const tz = config.timezone;
    const nowDate = now();
    const schedule = store
      .eventsBetween(nowDate.toISOString(), new Date(nowDate.getTime() + 36 * 3600_000).toISOString(), 12)
      .map(
        (e) =>
          `${e.all_day ? `${friendlyTime(e.starts_at!, tz).split(",")[0]} (all day)` : friendlyTime(e.starts_at!, tz)} ${e.title}` +
          (e.location ? ` @ ${e.location}` : ""),
      );
    const attention = store
      .listAlerts(true, 15)
      .filter((a) => !a.kind.startsWith("nudge") && a.kind !== "daily" && a.kind !== "guess")
      .slice(0, 5)
      .map((a) => `${a.title}${a.body ? ` (${a.body.slice(0, 120)})` : ""}`);
    const recentFiles = store
      .recentFiles(5)
      .map((f) => `${f.title} (${f.status === "shared" ? `shared by ${f.sender ?? "someone"}` : "you edited"})`);
    // How the day has gone so far (or yesterday, early in the morning), and the current best guess.
    const today = daySummary(store, dayIn(nowDate, tz), tz, nowDate, config.universityDomains);
    const useYesterday = today.active_s < 30 * 60;
    const summary = useYesterday
      ? daySummary(store, dayIn(new Date(nowDate.getTime() - 86400_000), tz), tz, nowDate, config.universityDomains)
      : today;
    const guess = store.activity.latestGuess();
    const activitySummary = [
      ...summaryLines(summary),
      ...(guess && nowDate.getTime() - Date.parse(guess.at) < 30 * 60_000 && guess.confidence >= config.guessAskBelow
        ? [`Right now (${Math.round(guess.confidence * 100)}% sure): ${guess.activity}`]
        : []),
    ];
    const plan = llm.plan({
      activitySummary,
      activityLabel: useYesterday ? "Activity yesterday" : "Activity today",
      now: nowDate.toISOString(),
      timezone: tz,
      tasks: store.openTasks().map((t) => ({ ...t, resume: store.latestResumePoint(t.id) })),
      recentActivity: recent,
      schedule,
      attention,
      recentFiles,
    });
    planCache = { at: Date.now(), plan };
    plan.catch(() => (planCache = null));
    return { plan: await plan };
  });

  app.post("/sync/moodle", async (_req, reply) => {
    const url = moodleIcalUrl();
    if (!url && !moodleToken.exists()) return reply.code(400).send({ error: "QMplus is not connected (no token, no MOODLE_ICAL_URL)" });
    const synced = url ? await syncMoodle(store, url, opts.siteFetch) : 0;
    await scheduler.runAll();
    return { synced, sites: readers.map((r) => ({ id: r.id, ...r.status() })) };
  });

  app.get("/alerts", async (req) => {
    const unseen = (req.query as { unseen?: string }).unseen === "1";
    return store.listAlerts(unseen);
  });

  app.post("/alerts/:id/seen", async (req) => {
    store.markAlertSeen(Number((req.params as { id: string }).id));
    return { ok: true };
  });

  app.post("/alerts/seen-all", async () => {
    store.markAllAlertsSeen();
    return { ok: true };
  });

  app.get("/schedule", async (req) => {
    const days = Math.min(14, Math.max(1, Number((req.query as { days?: string }).days ?? 2)));
    const from = now();
    return store.eventsBetween(from.toISOString(), new Date(from.getTime() + days * 86400_000).toISOString(), 100).map((e) => ({
      title: e.title,
      starts_at: e.starts_at,
      ends_at: e.ends_at,
      all_day: Boolean(e.all_day),
      location: e.location,
      url: e.url,
    }));
  });

  app.post("/sync/google", async (_req, reply) => {
    if (!googleAuth.connected) return reply.code(400).send({ error: `Google is ${googleAuth.status()}` });
    await scheduler.runAll();
    return { status: scheduler.snapshot() };
  });

  app.get("/sync/status", async () => ({ google: googleAuth.status(), connectors: scheduler.snapshot() }));

  registerActivityRoutes(app, { store, llm, alerts, now });
  registerBootstrapRoutes(app, { store, runner: bootstrap, googleAuth, port: config.port });
  registerSiteRoutes(app, {
    readers,
    moodleToken,
    moodleSite: config.moodleUrl,
    scheduler,
    fetchImpl: opts.siteFetch,
    onConnected: () => {
      store.resolveAlert(`auth:moodle:${now().toISOString().slice(0, 10)}`);
      bootstrap.poke();
    },
  });

  /**
   * The always-on part, run every minute: nudges, the evening summary, the best guess at what
   * Scott is doing, and hourly clean-up of old raw data. Each step is cheap; only the guess can
   * wake the model, and it decides itself whether that is worth it.
   */
  let lastPrune = 0;
  const minuteCheck = async () => {
    const t = now();
    const tz = config.timezone;
    store.expireAlerts(["nudge", "nudge-late", "guess"], new Date(t.getTime() - 30 * 60_000).toISOString());
    checkNudges(store, alerts, t, tz, config.universityDomains);
    checkDailySummary(store, alerts, t, tz, config.dailySummaryHour, config.universityDomains);
    if (t.getTime() - lastPrune >= 3600_000) {
      lastPrune = t.getTime();
      store.activity.prune(t, config.rawRetentionHours, config.activityRetentionDays);
    }
    await updateGuess(store, llm, alerts, t, tz, {
      everyMinutes: config.guessEveryMinutes,
      askBelow: config.guessAskBelow,
      universityDomains: config.universityDomains,
    });
  };

  return { app, store, llm, scheduler, alerts, googleAuth, checkGoogleAuth, minuteCheck, bootstrap };
}

function escapeHtml(s: string) {
  return s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

// Start the server, the QMplus poller and the account sync when run directly.
if (import.meta.url === `file://${process.argv[1]}`) {
  // Node gives each address only 250 ms to connect before trying the next; some networks
  // (and QMplus) need longer, so every request would time out.
  net.setDefaultAutoSelectFamilyAttemptTimeout(2000);
  const { app, llm, scheduler, alerts, checkGoogleAuth, minuteCheck, bootstrap } = buildServer();
  app.log.info(`Model provider: ${llm.name}`);
  await app.listen({ port: config.port, host: config.host });
  scheduler.start();
  if (config.bootstrapEnabled) bootstrap.start();
  // Every minute: retry notifications held back by quiet hours or the rate limit,
  // flag tasks due today, and notice an expired Google sign-in.
  setInterval(() => {
    try {
      checkGoogleAuth();
      alerts.checkDueToday();
      void minuteCheck()
        .catch((err) => app.log.error({ err }, "activity check failed"))
        .finally(() => void alerts.flush().catch((err) => app.log.error({ err }, "alert flush failed")));
    } catch (err) {
      app.log.error({ err }, "minute check failed");
    }
  }, 60_000);
}
