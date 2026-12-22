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
import { DEFAULT_PUSH_KINDS, type PushSender, allNotifiers, pushNotifier, webPushSender } from "./phone/push.js";
import { registerPhoneRoutes, setRequestDevice } from "./phone/routes.js";
import { appAllowed, shortcutAllowed } from "./phone/scope.js";
import { checkReminders } from "./phone/reminders.js";
import { Scheduler } from "./sync/scheduler.js";
import { BreakdownEngine, setActiveEngine } from "./breakdown/index.js";
import { isPastAppointment } from "./breakdown/classify.js";
import { registerBreakdownRoutes } from "./breakdown/routes.js";
import { drainMailTriage } from "./sync/triage-worker.js";
import { registerActivityRoutes } from "./activity/routes.js";
import { checkDailySummary, checkNudges, daySummary } from "./activity/nudges.js";
import { updateGuess } from "./activity/infer.js";
import { isExcluded } from "./activity/privacy.js";
import { summaryLines } from "./activity/timeline.js";
import { dayIn } from "./tz.js";
import { PlanStore } from "./ui/plan.js";
import { registerUiRoutes, registerWebApp } from "./ui/routes.js";
import { FocusStore } from "./focus/store.js";
import { focusPolicy } from "./focus/policy.js";
import { registerFocusRoutes } from "./focus/routes.js";
import { checkTransitions } from "./focus/transitions.js";
import { checkCheckins } from "./focus/checkins.js";
import { type Embedder, ollamaEmbedder } from "./memory/embed.js";
import { MemoryWorker } from "./memory/distill.js";
import { registerMemoryRoutes } from "./memory/routes.js";
import { checkCommitmentNudges } from "./memory/commitments.js";
import { createBootstrap } from "./bootstrap/index.js";
import { registerBootstrapRoutes } from "./bootstrap/routes.js";
import type { MemorySink } from "./bootstrap/sink.js";
import type { Job } from "./bootstrap/job.js";
import type { MacEnv } from "./bootstrap/sources/mac/env.js";
import { Tailscale } from "./setup/tailscale.js";
import { googleExpiry, registerSetupRoutes } from "./setup/routes.js";
import type { PermState } from "./setup/permissions.js";
import { TaskHygiene } from "./tasks/hygiene.js";
import { registerTaskHygieneRoutes } from "./tasks/routes.js";
import { registerCompletionRoutes } from "./completion/routes.js";
import { gmailSentConnector } from "./connectors/google/gmail-sent.js";
import { messagesConnector } from "./messages/connector.js";
import { imessageReader, whatsappReader } from "./messages/readers.js";
import { chatSetupItems } from "./messages/status.js";
import { type PageFetcher, playwrightFetcher } from "./browser/fetcher.js";
import { BrowseQueue } from "./browser/queue.js";
import { browserSetupItems, browserStart, registerBrowserRoutes } from "./browser/routes.js";
import { realMacEnv } from "./bootstrap/sources/mac/env.js";
import path from "node:path";

export interface ServerOptions {
  googleAuth?: GoogleAuth;
  notifier?: Notifier;
  /** Web Push sender for the iPhone; tests pass a fake. Defaults to web-push when VAPID keys are set. */
  pushSender?: PushSender | null;
  now?: () => Date;
  /** null turns meaning-based memory search off (keywords only). */
  embedder?: Embedder | null;
  /** Life memory: also receives everything the first-launch sweep learns. */
  memorySink?: MemorySink;
  bootstrapJobs?: Job[];
  macEnv?: MacEnv;
  /** QMplus web-service token file and fetch (tests). */
  moodleToken?: MoodleToken;
  siteFetch?: typeof fetch;
  /** Called when a site task is new or changed, e.g. to break it down into steps. */
  onSiteTaskChanged?: (taskId: number) => void;
  /** The hidden browser (tests pass a fake; default is the installed Google Chrome). */
  pageFetcher?: PageFetcher;
  /** Tailscale and permission probes (tests). */
  tailscale?: Tailscale;
  fullDisk?: () => PermState;
  screenpipe?: () => Promise<{ running: boolean; screen: PermState; mic: PermState }>;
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

/** What MEMORY_TOKEN (other AI apps, through the MCP server) may reach: life memory, nothing else. */
const isMemoryRoute = (path: string) => path === "/memory" || path.startsWith("/memory/") || path === "/commitments" || path.startsWith("/commitments/");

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
  // Built when the keys exist; they can appear later, when the iPhone is connected from the app.
  let builtSender: { key: string; sender: PushSender } | null = null;
  const currentSender = (): PushSender | null => {
    if (opts.pushSender !== undefined) return opts.pushSender;
    if (!(config.vapidPublicKey && config.vapidPrivateKey && config.vapidSubject)) return null;
    const key = `${config.vapidPublicKey}|${config.vapidSubject}`;
    if (builtSender?.key !== key) {
      builtSender = { key, sender: webPushSender({ publicKey: config.vapidPublicKey, privateKey: config.vapidPrivateKey, subject: config.vapidSubject }) };
    }
    return builtSender.sender;
  };
  // Each alert goes to the Mac (notification centre) and, for the kinds that matter away from it, the phone.
  const alerts = new Alerts(
    store,
    allNotifiers(
      opts.notifier ?? (config.alertNotify === "osascript" ? osascriptNotifier : noNotifier),
      pushNotifier(store.phone, { current: currentSender }, {
        kinds: config.pushKinds.length ? config.pushKinds : DEFAULT_PUSH_KINDS,
        detail: config.pushDetail,
        now,
        log: (m, extra) => app.log.warn(extra ?? {}, m),
      }),
    ),
    () => config.timezone,
    now,
  );
  // Focus blocks and "Work with me": notifications wait while one runs.
  const focus = new FocusStore(store.db);
  const policy = focusPolicy(focus);
  alerts.setPolicy(policy);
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
  // Chats on this Mac (WhatsApp's and Messages' own databases), read-only.
  const macEnv = opts.macEnv ?? realMacEnv(path.dirname(path.resolve(config.dbPath)));
  const chatDeps = (enabled: () => boolean) => ({
    llm,
    env: macEnv,
    intervalMs: config.messagesPollMinutes * 60_000,
    enabled,
    llmPerHour: () => config.messagesLlmPerHour,
    tz: () => config.timezone,
  });
  const chatReaders = [whatsappReader(macEnv), imessageReader(macEnv)];
  const chatOn = (r: { source: string }) => (r.source === "whatsapp" ? config.whatsappEnabled : config.imessageLive);
  const scheduler = new Scheduler(
    [
      ...chatReaders.map((r) => messagesConnector(r, chatDeps(() => chatOn(r)))),
      moodleIcalConnector({ url: moodleIcalUrl, intervalMs: config.moodlePollMinutes * 60_000, fetchImpl: opts.siteFetch }),
      ...readers.map((r) => siteConnector(r, { onTaskChanged: (id) => opts.onSiteTaskChanged?.(id) })),
      gmailConnector(googleAuth, {
        intervalMs: config.gmailPollMinutes * 60_000,
        universityDomains: config.universityDomains,
      }),
      gmailSentConnector(googleAuth, { intervalMs: config.gmailPollMinutes * 60_000, tz: () => config.timezone }),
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
        body: "Google signed the assistant out, so mail and calendar aren't being checked. One click in Connections brings it back.",
        url: "/app/#connections",
        dedupe_key: `auth:google:${now().toISOString().slice(0, 10)}`,
      });
    } else if (googleAuth.status() === "connected" && googleAuth.missingScopes().length) {
      // The sign-in predates Contacts and Tasks: one more consent adds them (same account).
      alerts.raise({
        kind: "auth",
        severity: "normal",
        title: "One more Google sign-in adds Contacts and Tasks",
        body: "So the assistant knows who people are and what's on your Google Tasks. Same account, read-only.",
        url: "/app/#connections",
        dedupe_key: `auth:google:scopes:${googleAuth.missingScopes().join(",").length}`,
      });
    }
    // While the Google app is in testing, Google signs it out after 7 days: say so a day ahead.
    const expires = googleAuth.status() === "connected" ? googleExpiry(googleAuth, config.googleSignInDays) : null;
    if (expires && expires.getTime() - now().getTime() < 24 * 3600_000) {
      alerts.raise({
        kind: "auth",
        severity: "normal",
        title: "Google signs out tomorrow",
        body: "Reconnect now (one click in Connections) so mail and calendar keep coming in.",
        url: "/app/#connections",
        dedupe_key: `auth:google:expiry:${googleAuth.savedAt()?.toISOString()}`,
      });
    }
  };

  // Every route needs a token, so only your own devices can talk to the hub:
  //  - HUB_TOKEN (the Mac) can do everything;
  //  - a paired phone's token can see its day, tick things off, capture and pause (phone/scope.ts);
  //  - PHONE_TOKEN (Shortcuts automations) can only report and capture, never read.
  // Google sign-in and the phone pairing code are opened in a browser on the Mac (which can't send
  // a token), so they are allowed without one, but only from this Mac itself.
  // The web app's files under /app/ hold no data, so they load without a token too.
  app.addHook("onRequest", async (req, reply) => {
    const path = req.url.split("?")[0];
    if (path === "/health" || path === "/pair/claim") return;
    if (req.method === "GET" && (path === "/app" || path.startsWith("/app/"))) return;
    // Requests proxied by `tailscale serve` also arrive from loopback; they carry forwarding headers.
    const proxied = Boolean(req.headers["x-forwarded-for"] || req.headers["tailscale-user-login"]);
    // Connecting QMplus: a page on QMplus in Scott's own browser hands the app link to this Mac.
    if (SITE_HANDOFF_ROUTES.includes(path)) {
      if (!isLoopback(req.ip) || proxied) return reply.code(403).send({ error: "only from this Mac" });
      const cors = siteCorsHeaders(req.headers.origin, config.moodleUrl);
      if (cors) reply.headers(cors);
      if (req.method === "OPTIONS") return reply.code(204).send();
      return;
    }
    if (path.startsWith("/auth/google/") || path === "/pair") {
      if (!isLoopback(req.ip) || proxied) return reply.code(403).send({ error: "only from this Mac" });
      return;
    }
    const auth = req.headers.authorization;
    if (tokenIs(auth, config.hubToken)) return;
    if (tokenIs(auth, config.phoneToken) && shortcutAllowed(req.method, req.url)) return;
    if (tokenIs(auth, config.memoryToken) && isMemoryRoute(path)) {
      // Other AI apps may read and add memories, but forgetting stays with Scott's own devices.
      if (req.method === "DELETE" && process.env.MEMORY_MCP_ALLOW_FORGET !== "1") return reply.code(403).send({ error: "forgetting needs the hub token" });
      return;
    }
    const bearer = auth?.startsWith("Bearer ") ? auth.slice(7) : "";
    const device = bearer ? store.phone.deviceForToken(bearer, now()) : null;
    if (device) {
      const login = req.headers["tailscale-user-login"];
      if (config.tailscaleLogin && login && login !== config.tailscaleLogin) {
        return reply.code(403).send({ error: "wrong Tailscale account" });
      }
      if (!appAllowed(req.method, req.url)) return reply.code(403).send({ error: "not available from the phone" });
      setRequestDevice(req, device);
      return;
    }
    return reply.code(401).send({ error: "unauthorized" });
  });

  // Before the task routes, so its done-log hook sees /tasks/:id/done.
  registerFocusRoutes(app, { store, focus, alerts, now, tz: () => config.timezone });
  registerCompletionRoutes(app, { store, now });

  app.get("/health", async () => ({ ok: true, google: googleAuth.status() }));

  const redirectUri = () => `http://127.0.0.1:${config.port}/auth/google/callback`;
  const page = (title: string, text: string) =>
    `<!doctype html><meta charset="utf-8"><title>${title}</title>` +
    `<body style="font:16px -apple-system,sans-serif;max-width:32em;margin:4em auto;line-height:1.5;background:#FAF9F6;color:#1D1D1F">` +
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
          "The assistant can now read your Gmail, Calendar, Drive file list, Contacts and Tasks (read-only). Close this tab and go back to the assistant; it has already noticed.",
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
          applyTriage(store, t, { source: e.source, url: e.url ?? null, now: now(), said_at: e.occurred_at });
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

  const plans = new PlanStore(store.db);
  const breakdowns = new BreakdownEngine({
    store,
    llm,
    now,
    tz: () => config.timezone,
    log: (msg, err) => app.log.warn({ err }, msg),
    cfg: {
      model: config.breakdownModel,
      maxPerHour: config.breakdownMaxPerHour,
      minBattery: config.memoryMinBattery,
      nightlyHour: config.memoryNightlyHour,
      dayStart: config.breakdownDayStart,
      dayEnd: config.breakdownDayEnd,
      dailyMinutes: config.breakdownDailyMinutes,
      highFocus: config.breakdownHighFocus,
    },
  });
  setActiveEngine(breakdowns);
  /** Writes today's plan with the model and stores it, so the app can show it instantly later. */
  const writePlan = async (): Promise<string> => {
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
      tasks: store.openTasks().filter((t) => !isPastAppointment(t, nowDate)).map((t) => ({ ...t, resume: store.latestResumePoint(t.id), next_step: breakdowns.nextStepLine(t) })),
      recentActivity: recent,
      schedule,
      attention,
      recentFiles,
    });
    const text = await plan;
    plans.save(dayIn(nowDate, tz), text, now());
    return text;
  };

  // Repeated clicks share one plan; a fresh plan is written at most every 10 minutes
  // (a forced refresh may start a new one once the last is a minute old).
  let planCache: { at: number; plan: Promise<string> } | null = null;
  let planInFlight = false;
  const refreshPlan = (force = false): Promise<string> => {
    const age = planCache ? Date.now() - planCache.at : Infinity;
    if (planCache && age < 10 * 60_000 && (!force || age < 60_000 || planInFlight)) return planCache.plan;
    planInFlight = true;
    const plan = writePlan();
    planCache = { at: Date.now(), plan };
    plan.then(
      () => (planInFlight = false),
      (err) => {
        planInFlight = false;
        planCache = null;
        app.log.error({ err }, "plan failed");
      },
    );
    return plan;
  };

  app.get("/plan/today", async (req) => {
    const fresh = (req.query as { fresh?: string }).fresh === "1";
    return { plan: await refreshPlan(fresh) };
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

  const embedder =
    opts.embedder !== undefined
      ? opts.embedder
      : config.memoryEmbedModel
        ? ollamaEmbedder(config.ollamaUrl, config.memoryEmbedModel, config.memoryEmbedDims)
        : null;
  const memory = new MemoryWorker({
    store,
    llm,
    embedder,
    now,
    tz: () => config.timezone,
    log: (msg, err) => app.log.warn({ err }, msg),
    cfg: {
      enabled: config.memoryEnabled,
      rawRetentionHours: config.rawRetentionHours,
      activityRetentionDays: config.activityRetentionDays,
      retentionDays: config.memoryRetentionDays,
      chunkMinutes: config.memoryChunkMinutes,
      maxPerRun: config.memoryMaxPerRun,
      maxPerDay: config.memoryMaxPerDay,
      minBattery: config.memoryMinBattery,
      nightlyHour: config.memoryNightlyHour,
      deadlineHours: config.memoryDeadlineHours,
      universityDomains: config.universityDomains,
    },
  });

  registerActivityRoutes(app, { store, llm, alerts, now });
  registerPhoneRoutes(app, {
    store,
    phone: store.phone,
    llm,
    alerts,
    now,
    timezone: () => config.timezone,
    push: {
      get sender() {
        return currentSender();
      },
      get publicKey() {
        return config.vapidPublicKey;
      },
    },
    publicUrl: () => config.publicUrl,
    log: { error: (o, m) => app.log.error(o, m) },
  });
  registerUiRoutes(app, {
    store,
    focus,
    plans,
    breakdowns,
    now,
    refreshPlan: (force) => void refreshPlan(force).catch(() => {}),
    planRunning: () => planInFlight,
  });
  registerBreakdownRoutes(app, { engine: breakdowns });
  registerWebApp(app);
  registerMemoryRoutes(app, { store, llm, embedder, worker: memory, now, tz: () => config.timezone });
  const moodleReaderFor = readers.find((r) => r.id === "moodle");
  registerBootstrapRoutes(app, { store, runner: bootstrap, googleAuth, moodleConnected: () => Boolean(moodleReaderFor?.connected()) });
  // Background page reading in a hidden Chrome window, on sites he signed into once.
  const pageFetcher = opts.pageFetcher ?? playwrightFetcher(path.resolve(config.browserProfileDir));
  const browse = new BrowseQueue({
    store,
    alerts,
    fetcher: pageFetcher,
    now,
    tz: () => config.timezone,
    moodleUrl: config.moodleUrl,
    cfg: { enabled: () => config.browserEnabled, batchMinutes: config.browserBatchMinutes, maxPerDay: config.browserMaxPagesPerDay },
    onTaskChanged: (id) => opts.onSiteTaskChanged?.(id),
    log: (m, err) => app.log.warn({ err }, m),
    power: async () => {
      const b = await readBattery();
      return b ? { onBattery: Boolean(b.onBattery), percent: b.percent ?? null } : null;
    },
  });
  registerBrowserRoutes(app, { queue: browse, now });
  registerSetupRoutes(app, {
    store,
    googleAuth,
    googleSignInDays: config.googleSignInDays,
    moodle: {
      token: moodleToken,
      enabled: Boolean(moodleReaderFor),
      needsReconnect: () => Boolean(moodleReaderFor?.status().needs_reconnect),
      label: moodleReaderFor?.label ?? "QMplus",
      site: config.moodleUrl,
    },
    tailscale: opts.tailscale ?? new Tailscale({ port: config.port }),
    port: config.port,
    publicUrl: () => config.publicUrl,
    now,
    fullDisk: opts.fullDisk,
    screenpipe: opts.screenpipe,
    extraItems: () => [...chatSetupItems(store, macEnv, chatReaders, chatOn), ...browserSetupItems(browse, config.browserEnabled)],
    extraStart: browserStart(browse, pageFetcher, now, (m, err) => app.log.warn({ err }, m)),
  });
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
  const hygiene = new TaskHygiene(store, alerts, now);
  registerTaskHygieneRoutes(app, { store, hygiene, now });

  /**
   * The always-on part, run every minute: nudges, the evening summary, the best guess at what
   * Scott is doing, and hourly clean-up of old raw data. Each step is cheap; only the guess can
   * wake the model, and it decides itself whether that is worth it.
   */
  let lastPrune = 0;
  const minuteCheck = async () => {
    const t = now();
    const tz = config.timezone;
    store.expireAlerts(["nudge", "nudge-late", "guess", "checkin", "leave"], new Date(t.getTime() - 30 * 60_000).toISOString());
    checkReminders(store.phone, alerts, t);
    try {
      hygiene.tick(t);
    } catch (err) {
      app.log.error({ err }, "task clean-up failed");
    }
    checkTransitions(store, alerts, t, tz);
    checkCheckins(focus, alerts, t);
    // Nudges about drifting make no sense inside a focus block he started himself.
    if (policy.protectedSession(t) === null) checkNudges(store, alerts, t, tz, config.universityDomains);
    checkDailySummary(store, alerts, t, tz, config.dailySummaryHour, config.universityDomains);
    if (t.getTime() - lastPrune >= 3600_000) {
      lastPrune = t.getTime();
      // Cut any last episodes before raw data goes, then prune.
      if (config.memoryEnabled) memory.chunk();
      store.activity.prune(t, config.rawRetentionHours, config.activityRetentionDays);
      store.memory.prune(t, config.rawRetentionHours, config.memoryRetentionDays);
    }
    if (config.memoryEnabled) {
      checkCommitmentNudges(store, alerts, t, tz);
      // Background and single-flight: never holds up the minute check.
      void memory.tick().catch((err) => app.log.error({ err }, "memory tick failed"));
    }
    // Step lists for new or changed tasks (rules, instant), then at most one background model call.
    void breakdowns.tick().catch((err) => app.log.error({ err }, "breakdown tick failed"));
    void browse.tick().catch((err) => app.log.error({ err }, "background reading failed"));
    await updateGuess(store, llm, alerts, t, tz, {
      everyMinutes: config.guessEveryMinutes,
      askBelow: config.guessAskBelow,
      universityDomains: config.universityDomains,
      protected: policy.protectedSession(t) !== null,
    });
  };

  return { app, store, llm, scheduler, alerts, googleAuth, checkGoogleAuth, minuteCheck, memory, bootstrap, breakdowns, focus, browse };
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
