import fs from "node:fs";
import { fileURLToPath } from "node:url";
import fastifyStatic from "@fastify/static";
import { listCompletions } from "../completion/store.js";
import type { FastifyInstance } from "fastify";
import { config } from "../config.js";
import type { Store, Task } from "../db.js";
import { captureState } from "../activity/routes.js";
import { daySummary } from "../activity/nudges.js";
import { buildTimeline } from "../activity/timeline.js";
import { dayBounds, dayIn, minutesIn } from "../tz.js";
import type { BreakdownEngine } from "../breakdown/engine.js";
import { isPastAppointment } from "../breakdown/classify.js";
import { groupByTier, rank } from "../priority/index.js";
import { loadRankInput } from "../priority/load.js";
import { buildBriefing } from "../priority/briefing.js";
import { ensureSchema } from "../tasks/hygiene.js";
import { type PlanStore, type StoredPlan, parsePlan } from "./plan.js";
import type { FocusStore } from "../focus/store.js";
import { doneToday, sessionView } from "../focus/routes.js";
import { nextTransition } from "../focus/transitions.js";

export interface UiDeps {
  store: Store;
  plans: PlanStore;
  /** Focus sessions and the done log; optional so older tests still work. */
  focus?: FocusStore;
  /** Optional so older callers and tests still work; the server always passes it. */
  breakdowns?: BreakdownEngine;
  now: () => Date;
  /** Starts writing a plan in the background (shared with any plan already being written). */
  refreshPlan: (force: boolean) => void;
  planRunning: () => boolean;
}

/**
 * A fingerprint of the web app's files, taken once when the hub starts (an install restarts it).
 * Open windows compare it on each poll and reload themselves when it changes.
 */
let webVersion: string | null = null;
export function appVersion(root = fileURLToPath(new URL("../../web/", import.meta.url))): string {
  if (webVersion) return webVersion;
  let latest = 0;
  let count = 0;
  const walk = (dir: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = `${dir}/${e.name}`;
      if (e.isDirectory()) walk(p);
      else {
        count++;
        latest = Math.max(latest, fs.statSync(p).mtimeMs);
      }
    }
  };
  try {
    walk(root.replace(/\/$/, ""));
  } catch {
    // no web folder (tests): any constant will do
  }
  webVersion = `${Math.round(latest)}-${count}`;
  return webVersion;
}

/** Alert kinds the app shows elsewhere (questions) or that are only for notifications. */
const HIDDEN_ALERT_KINDS = new Set(["guess", "leave", "checkin", "done-check"]);
const minutesBetween = (a: string | number, b: string | number) => Math.max(0, Math.round((Date.parse(String(b)) - Date.parse(String(a))) / 60_000));

/**
 * Everything the main screen needs in one call, read from the database only: no model call,
 * so it answers instantly and can be polled. The plan is the last one stored; when today has
 * none yet, one is started in the background and shows up on a later poll.
 */
export function buildToday(deps: UiDeps, skip: ReadonlySet<number> = new Set()) {
  const { store, plans, now } = deps;
  const t = now();
  const tz = config.timezone;
  const day = dayIn(t, tz);
  const a = store.activity;
  const tasks = store.openTasks();

  // What is happening now: the latest Mac session if it is fresh, and the model's latest guess.
  const last = a.lastSession("mac");
  const fresh = last && Date.parse(last.ended_at) > t.getTime() - 3 * 60_000 ? last : null;
  let current = null as null | {
    app: string | null;
    title: string | null;
    domain: string | null;
    started_at: string;
    minutes: number;
    category: string | null;
  };
  if (fresh) {
    const from = new Date(t.getTime() - 3 * 3600_000).toISOString();
    const tl = buildTimeline(a.sessionsBetween(from, t.toISOString()), from, t.toISOString(), a.categoryRules(), config.universityDomains);
    const entry = tl.at(-1);
    // Count back through neighbouring entries in the same app, so a tab switch doesn't reset the clock.
    let started = entry?.started_at ?? fresh.started_at;
    for (let i = tl.length - 2; i >= 0 && entry; i--) {
      if (tl[i].app !== entry.app || tl[i].kind === "untracked") break;
      started = tl[i].started_at;
    }
    current = {
      app: fresh.app,
      title: fresh.title,
      domain: fresh.domain,
      started_at: started,
      minutes: minutesBetween(started, t.toISOString()),
      category: entry?.category ?? null,
    };
  }
  const latest = a.latestGuess();
  const guess = latest && t.getTime() - Date.parse(latest.at) < 30 * 60_000 ? latest : null;

  // The stored plan, made into lists.
  let plan: StoredPlan | null = null;
  const stored = plans.latest(day);
  if (stored) plan = { ...stored, ...parsePlan(stored.text, tasks) };
  if (!stored && !deps.planRunning() && minutesIn(t, tz) >= 6 * 60) deps.refreshPlan(false);

  // One focus task: what it saw you working on, else the plan's first must-do, else the nearest deadline.
  // Tasks set aside with "Not now" are left out of the focus choice (they stay in the plan).
  const open = new Map(tasks.filter((x) => !skip.has(x.id) && !isPastAppointment(x, t)).map((x) => [x.id, x]));
  const ranked = rank(tasks, loadRankInput(store, t, tz));
  const rankOf = new Map(ranked.map((r) => [r.id, r]));
  let focusId: number | null = null;
  let focusWhy: "doing" | "plan" | "due" | null = null;
  if (guess?.task_id && open.has(guess.task_id) && guess.confidence >= config.guessAskBelow) {
    focusId = guess.task_id;
    focusWhy = "doing";
  } else {
    // The priority engine's top pick (never a closed window or a long-stale item). Today's plan
    // only wins when its first must-do is close to that score, so a model slip can't put a 3%
    // item over a 40% one.
    const candidates = ranked.filter((r) => open.has(r.id) && r.tier !== "quiet" && r.tier !== "later");
    const best = candidates[0];
    const fromPlan = plan?.today.find((i) => i.task_id && open.has(i.task_id));
    const planScore = fromPlan ? candidates.find((r) => r.id === fromPlan.task_id)?.score ?? 0 : 0;
    if (fromPlan && best && planScore >= 0.6 * best.score) {
      focusId = fromPlan.task_id;
      focusWhy = "plan";
    } else if (best) {
      focusId = best.id;
      focusWhy = "due";
    }
  }
  const focusTask = focusId ? open.get(focusId)! : null;
  const focusPlan = focusId ? plan?.today.find((i) => i.task_id === focusId) : undefined;
  const focus = focusTask
    ? {
        ...focusTask,
        why: focusWhy,
        reason: rankOf.get(focusTask.id)?.why ?? null,
        title_short: rankOf.get(focusTask.id)?.title_short ?? focusTask.title,
        time_text: rankOf.get(focusTask.id)?.time?.text ?? null,
        first_step: focusPlan?.first_step ?? null,
        resume: store.latestResumePoint(focusTask.id),
        breakdown: deps.breakdowns ? deps.breakdowns.view(focusTask, t) : null,
        minutes_left: focusTask.due_at ? minutesBetween(t.toISOString(), focusTask.due_at) : null,
      }
    : null;

  // The next timed calendar event in the coming 24 hours, and anything on right now.
  const events = store.eventsBetween(t.toISOString(), new Date(t.getTime() + 24 * 3600_000).toISOString(), 30).filter((e) => !e.all_day);
  const shape = (e: (typeof events)[number]) => ({
    title: e.title,
    starts_at: e.starts_at,
    ends_at: e.ends_at,
    location: e.location,
    url: e.url,
    minutes_until: minutesBetween(t.toISOString(), e.starts_at!),
  });
  const nowOn = events.find((e) => Date.parse(e.starts_at!) <= t.getTime());
  const upcoming = events.find((e) => Date.parse(e.starts_at!) > t.getTime());

  const unseen = store.listAlerts(true, 50).filter((x) => !HIDDEN_ALERT_KINDS.has(x.kind));

  // Guesses that asked a question today and have no answer yet, newest first.
  const [from, to] = dayBounds(day, tz);
  const questions = a
    .guessesBetween(from, to)
    .filter((g) => g.question && !g.answer)
    .reverse()
    .slice(0, 3)
    .map((g) => ({ id: g.id, at: g.at, question: g.question, activity: g.activity, confidence: g.confidence }));

  const summary = daySummary(store, day, tz, t, config.universityDomains);

  // A running focus block or "Work with me" session; questions wait until it ends or he takes a break.
  const running = deps.focus?.current(t) ?? null;
  const session = running && deps.focus ? sessionView({ store, focus: deps.focus }, running, t) : null;
  const quiet = Boolean(session && !session.on_break);

  const shownFocus = focusId;
  const upNext = ranked.filter((r) => r.id !== shownFocus && !skip.has(r.id) && (r.tier === "now" || r.tier === "today" || r.tier === "week")).slice(0, 2);
  const briefing = buildBriefing({
    now: t,
    tz,
    name: config.ownerName || null,
    nowOn: nowOn ? { title: nowOn.title, ends_at: nowOn.ends_at } : null,
    next: upcoming ? { title: upcoming.title, starts_at: upcoming.starts_at!, location: upcoming.location } : null,
    transition: nextTransition(store, t),
    // The focus card leads, so the briefing names the same one thing.
    ranked: focusId ? [...ranked.filter((r) => r.id === focusId).map((r) => ({ ...r, tier: "now" as const })), ...ranked.filter((r) => r.id !== focusId && r.tier !== "now")] : ranked,
    tidied: tidiedSince(store, new Date(t.getTime() - 86400_000)).length > 0,
  });

  return {
    now: t.toISOString(),
    app_version: appVersion(),
    day,
    timezone: tz,
    capture: captureState(store, t),
    current,
    guess: guess && {
      id: guess.id,
      at: guess.at,
      activity: guess.activity,
      intent: guess.intent,
      category: guess.category,
      task_id: guess.task_id,
      confidence: guess.confidence,
    },
    focus,
    briefing,
    up_next: upNext,
    now_on: nowOn ? shape(nowOn) : null,
    next: upcoming ? shape(upcoming) : null,
    plan,
    plan_running: deps.planRunning(),
    alerts: { items: unseen.slice(0, 5), more: Math.max(0, unseen.length - 5) },
    questions: quiet ? [] : questions,
    // "Did you finish …?" with the proof it saw; one at a time, never during a focus block.
    done_checks: quiet ? [] : listCompletions(store, new Date(t.getTime() - 14 * 86400_000).toISOString()).check.slice(0, 1),
    session,
    transition: nextTransition(store, t),
    done_today: deps.focus ? doneToday({ focus: deps.focus }, t, tz, day) : [],
    can_wait_count: plan?.can_wait.length ?? 0,
    day_so_far: {
      active_s: summary.active_s,
      focus_s: summary.focus_s,
      by_category: summary.by_category.slice(0, 6),
    },
  };
}

/** Tasks the clean-up let go of since a time, with its reason, newest first. */
export function tidiedSince(store: Store, since: Date) {
  ensureSchema(store.db);
  return store.db
    .prepare(
      `SELECT t.id, t.title, t.source, t.due_at, m.auto, m.auto_reason, m.auto_at FROM tasks t JOIN task_meta m ON m.task_id=t.id
       WHERE t.status='dropped' AND m.auto IN ('old_source','scam','transactional','credential','passed','expired','stale','user') AND m.auto_at >= ?
       ORDER BY m.auto_at DESC LIMIT 40`,
    )
    .all(since.toISOString()) as Array<{ id: number; title: string; source: string; due_at: string | null; auto: string; auto_reason: string | null; auto_at: string }>;
}

/** Everything open, ranked and grouped: the To do screen. */
export function buildPriorities(deps: Pick<UiDeps, "store" | "now">) {
  const t = deps.now();
  const tz = config.timezone;
  const ranked = rank(deps.store.openTasks(), loadRankInput(deps.store, t, tz));
  return {
    at: t.toISOString(),
    ...groupByTier(ranked),
    tidied: tidiedSince(deps.store, new Date(t.getTime() - 14 * 86400_000)).map((x) => ({ id: x.id, title: x.title, why: x.auto_reason ?? x.auto, at: x.auto_at })),
  };
}

export function registerUiRoutes(app: FastifyInstance, deps: UiDeps) {
  const { store } = deps;
  const id = (req: { params: unknown }) => Number((req.params as { id: string }).id);

  // ?skip=3,7 leaves those tasks out of the focus choice ("Not now" in the app).
  app.get("/today", async (req) => {
    const skip = String((req.query as { skip?: string }).skip ?? "")
      .split(",")
      .map(Number)
      .filter((n) => Number.isInteger(n) && n > 0);
    return buildToday(deps, new Set(skip));
  });

  app.get("/priorities", async () => buildPriorities(deps));

  // Write a new plan in the background; the app shows it on its next /today poll.
  app.post("/plan/refresh", async () => {
    deps.refreshPlan(true);
    return { started: true };
  });

  // Undo for the app's one-tap actions.
  app.post("/tasks/:id/reopen", async (req, reply) => {
    if (!store.getTask(id(req))) return reply.code(404).send({ error: "no such task" });
    store.setTaskStatus(id(req), "open");
    // Undoing "Not important" also lifts that mark.
    ensureSchema(store.db);
    store.db.prepare(`UPDATE task_meta SET auto=NULL, auto_reason=NULL WHERE task_id=? AND auto='user'`).run(id(req));
    return { ok: true };
  });
  app.post("/alerts/:id/unseen", async (req) => {
    store.markAlertUnseen(id(req));
    return { ok: true };
  });
  app.delete("/guesses/:id/answer", async (req, reply) => {
    if (!store.activity.getGuess(id(req))) return reply.code(404).send({ error: "no such guess" });
    store.activity.unanswerGuess(id(req));
    return { ok: true };
  });
}

/** Serves the web app (hub/web) at /app/. */
export function registerWebApp(app: FastifyInstance, root = fileURLToPath(new URL("../../web/", import.meta.url))) {
  if (!fs.existsSync(root)) return;
  // no-cache: the browser checks for a newer copy each time, so an update shows up on the next load
  // (and the iPhone's service worker, sw.js, is never stuck on an old version).
  app.register(fastifyStatic, {
    root,
    prefix: "/app/",
    index: ["index.html"],
    cacheControl: false,
    setHeaders: (res) => res.header("Cache-Control", "no-cache"),
  });
  app.get("/app", async (_req, reply) => reply.redirect("/app/"));
}
