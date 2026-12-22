import type { FastifyInstance, FastifyReply } from "fastify";
import { z } from "zod";
import { applyTriage } from "../agent/apply-triage.js";
import type { Llm } from "../agent/llm.js";
import { config } from "../config.js";
import type { Store } from "../db.js";
import type { Alerts } from "../sync/alerts.js";
import { dayBounds, dayIn, hourIn, localToUtc } from "../tz.js";
import { CATEGORIES, DEFAULT_RULES } from "./categories.js";
import { daySummary } from "./nudges.js";
import { isExcluded } from "./privacy.js";
import { soundsLikeCommitment } from "./speech.js";
import { buildTimeline, dailyText, summaryLines } from "./timeline.js";
import { checkCommitmentNudges, recordCommitments } from "../memory/commitments.js";

export interface ActivityDeps {
  store: Store;
  llm: Llm;
  alerts: Alerts;
  now: () => Date;
}

const Iso = z.string().datetime({ offset: true });
const Day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

const bad = (reply: FastifyReply, error: unknown) => reply.code(400).send({ error });

/** Capture state for the menu bar: recording or paused, and until when. */
export function captureState(store: Store, now: Date) {
  const until = store.activity.pausedUntil(now);
  const last = store.activity.lastSession("mac");
  return {
    recording: !until,
    paused_until: until,
    last_sample_at: last?.ended_at ?? null,
    retention: { raw_hours: config.rawRetentionHours, activity_days: config.activityRetentionDays },
  };
}

export function registerActivityRoutes(app: FastifyInstance, { store, llm, alerts, now }: ActivityDeps) {
  const a = store.activity;
  const tz = () => config.timezone;
  const dayParam = (q: unknown) => {
    const d = (q as { date?: string }).date;
    return d && Day.safeParse(d).success ? d : dayIn(now(), tz());
  };

  // ---------- capture control ----------

  app.get("/capture/state", async () => captureState(store, now()));

  const PauseBody = z.union([
    z.object({ minutes: z.number().int().min(1).max(24 * 60) }),
    z.object({ until: z.literal("tomorrow") }),
  ]);
  app.post("/capture/pause", async (req, reply) => {
    const parsed = PauseBody.safeParse(req.body ?? {});
    if (!parsed.success) return bad(reply, parsed.error.issues);
    const t = now();
    let until: Date;
    if ("minutes" in parsed.data) until = new Date(t.getTime() + parsed.data.minutes * 60_000);
    else {
      // "Until tomorrow" means 07:00 next morning; after midnight that is this morning.
      const today = dayIn(t, tz());
      const [y, m, d] = today.split("-").map(Number);
      const tomorrow = new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10);
      const morning = localToUtc(today, 7, 0, tz());
      until = hourIn(t, tz()) < 5 && morning > t ? morning : localToUtc(tomorrow, 7, 0, tz());
    }
    a.pause(t, until);
    return captureState(store, t);
  });

  app.post("/capture/resume", async () => {
    a.resume(now());
    return captureState(store, now());
  });

  // ---------- ingest from the Mac ----------

  const SpanBody = z.object({
    device: z.string().min(1).max(20).default("mac"),
    spans: z
      .array(
        z.object({
          kind: z.enum(["active", "idle", "locked", "asleep", "private"]),
          app: z.string().max(200).nullish(),
          bundle_id: z.string().max(200).nullish(),
          title: z.string().max(500).nullish(),
          url: z.string().max(2000).nullish(),
          started_at: Iso,
          ended_at: Iso,
        }),
      )
      .max(500),
    power: z.object({ on_battery: z.boolean(), percent: z.number().min(0).max(100).nullish() }).nullish(),
  });
  app.post("/activity/spans", async (req, reply) => {
    const parsed = SpanBody.safeParse(req.body);
    if (!parsed.success) return bad(reply, parsed.error.issues);
    const t = now();
    if (a.pausedUntil(t)) return { stored: 0, paused: true };
    const { device, spans, power } = parsed.data;
    if (power) {
      const value = power.on_battery ? "battery" : "ac";
      if (a.latestSignal("power", device)?.value !== value) a.addSignal(device, "power", value, t.toISOString());
      if (power.percent != null) {
        const pct = String(Math.round(power.percent));
        if (a.latestSignal("battery", device)?.value !== pct) a.addSignal(device, "battery", pct, t.toISOString());
      }
    }
    return { stored: a.addSpans(device, spans, t), paused: false };
  });

  const VisitBody = z.object({
    browser: z.string().min(1).max(30),
    visits: z
      .array(
        z.object({
          url: z.string().max(2000),
          title: z.string().max(500).nullish(),
          visited_at: Iso,
          duration_s: z.number().int().min(0).nullish(),
        }),
      )
      .max(1000),
  });
  app.post("/activity/visits", async (req, reply) => {
    const parsed = VisitBody.safeParse(req.body);
    if (!parsed.success) return bad(reply, parsed.error.issues);
    if (a.pausedUntil(now())) return { stored: 0, paused: true };
    return { stored: a.addVisits(parsed.data.browser, parsed.data.visits), paused: false };
  });

  const SpeechBody = z.object({
    device: z.string().min(1).max(20).default("mac"),
    utterances: z
      .array(
        z.object({
          id: z.string().max(100).nullish(),
          text: z.string().min(1).max(4000),
          speaker: z.string().max(100).nullish(),
          /** True when the speaker is Scott's own voice. Anything else is dropped unless SPEECH_KEEP_OTHERS=1. */
          is_me: z.boolean(),
          occurred_at: Iso,
        }),
      )
      .max(200),
  });
  // Commitments heard out loud are batched into one model call every few minutes.
  let pendingCommitments: Array<{ text: string; at: string }> = [];
  let commitmentTimer: NodeJS.Timeout | null = null;
  const flushCommitments = () => {
    commitmentTimer = null;
    const batch = pendingCommitments;
    pendingCommitments = [];
    if (!batch.length) return;
    const event = {
      source: "mac.speech",
      occurred_at: batch[0].at,
      app: "Microphone",
      window: "Said out loud",
      text: batch.map((b) => `"${b.text}"`).join("\n"),
    };
    llm
      .triage(event, now().toISOString())
      .then((t) => {
        if (!t) return;
        const ids = applyTriage(store, t, { source: "mac.speech", url: null, now: now(), said_at: batch[0].at });
        // Things said out loud are promises Scott made; remember them as commitments too.
        recordCommitments(store, t.tasks, ids, { source: "speech", direction: "promised", said_at: batch[0].at });
      })
      .catch((err) => app.log.error({ err }, "speech triage failed"));
  };
  app.post("/activity/speech", async (req, reply) => {
    const parsed = SpeechBody.safeParse(req.body);
    if (!parsed.success) return bad(reply, parsed.error.issues);
    if (a.pausedUntil(now())) return { stored: 0, paused: true };
    let stored = 0;
    for (const u of parsed.data.utterances) {
      if (!u.is_me && !config.speechKeepOthers) continue;
      if (isExcluded({ title: u.text })) continue;
      const added = a.addSpeech(parsed.data.device, {
        text: u.text,
        speaker: u.is_me ? "me" : (u.speaker ?? "other"),
        occurred_at: u.occurred_at,
        ext_id: u.id ? `${parsed.data.device}:${u.id}` : null,
      });
      if (!added) continue;
      stored++;
      if (u.is_me && soundsLikeCommitment(u.text)) {
        pendingCommitments.push({ text: u.text, at: u.occurred_at });
        commitmentTimer ??= setTimeout(flushCommitments, 3 * 60_000);
      }
    }
    return { stored, paused: false };
  });

  // ---------- location and phone ----------

  const LocationBody = z.object({
    device: z.string().min(1).max(20).default("iphone"),
    lat: z.number().min(-90).max(90).nullish(),
    lon: z.number().min(-180).max(180).nullish(),
    accuracy_m: z.number().min(0).nullish(),
    place: z.string().max(80).nullish(),
    at: Iso.nullish(),
  });
  app.post("/location", async (req, reply) => {
    const parsed = LocationBody.safeParse(req.body);
    if (!parsed.success) return bad(reply, parsed.error.issues);
    const t = now();
    if (a.pausedUntil(t)) return { stored: 0, paused: true };
    const { device, at, ...fix } = parsed.data;
    if (fix.lat == null && !fix.place) return bad(reply, "lat/lon or place is required");
    return { stored: 1, place: a.addLocation(device, fix, at ?? t.toISOString()), paused: false };
  });

  app.get("/places", async () => a.places());
  app.put("/places", async (req, reply) => {
    const parsed = z
      .object({ label: z.string().min(1).max(80), lat: z.number(), lon: z.number(), radius_m: z.number().int().min(30).max(5000).optional() })
      .safeParse(req.body);
    if (!parsed.success) return bad(reply, parsed.error.issues);
    a.setPlace(parsed.data.label, parsed.data.lat, parsed.data.lon, parsed.data.radius_m);
    return a.places();
  });
  app.delete("/places/:label", async (req) => {
    a.deletePlace(decodeURIComponent((req.params as { label: string }).label));
    return a.places();
  });

  const PhoneBody = z.object({
    type: z.string().min(1).max(40),
    value: z.string().max(200).nullish(),
    at: Iso.nullish(),
    lat: z.number().min(-90).max(90).nullish(),
    lon: z.number().min(-180).max(180).nullish(),
  });
  // iPhone Shortcuts automations post here: app_open, app_close, arrive, leave, focus_on, focus_off,
  // charger_on, charger_off, sleep, wake.
  app.post("/phone/events", async (req, reply) => {
    const parsed = PhoneBody.safeParse(req.body);
    if (!parsed.success) return bad(reply, parsed.error.issues);
    const t = now();
    if (a.pausedUntil(t)) return { ok: true, paused: true };
    const { type, lat, lon } = parsed.data;
    const at = parsed.data.at ?? t.toISOString();
    const value = isExcluded({ app: parsed.data.value, title: parsed.data.value }) ? null : (parsed.data.value ?? null);
    a.addSignal("iphone", type, value, at);
    if (type === "app_open" && value) {
      a.addSpans("iphone", [{ kind: "active", app: value, started_at: at, ended_at: at }], t);
    }
    if (type === "app_close" && value) {
      const last = a.lastSession("iphone");
      if (last && last.app === value && Date.parse(at) - Date.parse(last.started_at) < 3 * 3600_000) {
        store.db.prepare(`UPDATE activity_sessions SET ended_at=? WHERE id=?`).run(new Date(at).toISOString(), last.id);
      }
    }
    if ((type === "arrive" || type === "leave" || type === "location") && (lat != null || value)) {
      a.addLocation(
        "iphone",
        { lat, lon, place: type === "leave" ? null : (value ?? null) },
        at,
      );
    }
    // Arriving somewhere: remind of promises tied to that place or the people usually there.
    if (type === "arrive" && value && config.memoryEnabled) checkCommitmentNudges(store, alerts, t, tz(), value);
    return { ok: true, paused: false };
  });

  // ---------- reading it back ----------

  app.get("/activity/timeline", async (req) => {
    const date = dayParam(req.query);
    const [from, to] = dayBounds(date, tz());
    const sessions = buildTimeline(a.sessionsBetween(from, to), from, to, a.categoryRules(), config.universityDomains, now().toISOString());
    return { date, timezone: tz(), sessions };
  });

  app.get("/activity/summary", async (req) => daySummary(store, dayParam(req.query), tz(), now(), config.universityDomains));

  app.get("/activity/daily", async (req) => {
    const summary = daySummary(store, dayParam(req.query), tz(), now(), config.universityDomains);
    return { summary, lines: summaryLines(summary), ...dailyText(summary) };
  });

  // What the assistant thinks is happening right now.
  app.get("/activity/now", async () => {
    const t = now();
    const last = a.lastSession("mac");
    return {
      capture: captureState(store, t),
      current: last && Date.parse(last.ended_at) > t.getTime() - 3 * 60_000 ? last : null,
      guess: a.latestGuess(),
    };
  });

  app.get("/guesses", async (req) => {
    const [from, to] = dayBounds(dayParam(req.query), tz());
    return a.guessesBetween(from, to);
  });

  app.post("/guesses/:id/answer", async (req, reply) => {
    const id = Number((req.params as { id: string }).id);
    const parsed = z.object({ answer: z.string().min(1).max(300) }).safeParse(req.body);
    if (!parsed.success) return bad(reply, parsed.error.issues);
    if (!a.getGuess(id)) return reply.code(404).send({ error: "no such guess" });
    a.answerGuess(id, parsed.data.answer, now());
    store.resolveAlert(`guess:${id}`);
    return { ok: true };
  });

  // ---------- categories ----------

  app.get("/activity/categories", async () => ({ categories: CATEGORIES, rules: a.categoryRules(), defaults: DEFAULT_RULES }));
  const RuleBody = z.object({
    match: z.enum(["domain", "app", "title"]),
    pattern: z.string().min(1).max(200),
    category: z.enum(CATEGORIES),
  });
  app.put("/activity/categories", async (req, reply) => {
    const parsed = RuleBody.safeParse(req.body);
    if (!parsed.success) return bad(reply, parsed.error.issues);
    a.setCategoryRule(parsed.data.match, parsed.data.pattern, parsed.data.category);
    return { rules: a.categoryRules() };
  });
  app.delete("/activity/categories", async (req, reply) => {
    const parsed = RuleBody.omit({ category: true }).safeParse(req.query);
    if (!parsed.success) return bad(reply, parsed.error.issues);
    a.deleteCategoryRule(parsed.data.match, parsed.data.pattern);
    return { rules: a.categoryRules() };
  });

  // ---------- forgetting ----------

  // DELETE /activity?date=2026-12-17 wipes a day; DELETE /activity?minutes=15 forgets the last 15 minutes.
  app.delete("/activity", async (req, reply) => {
    const q = req.query as { date?: string; minutes?: string; from?: string; to?: string };
    const t = now();
    // DELETE /activity?from=…&to=… forgets one stretch (a row on the Day screen), at most a day long.
    if (q.from || q.to) {
      const r = z.object({ from: Iso, to: Iso }).safeParse(q);
      if (!r.success || Date.parse(r.data.to) <= Date.parse(r.data.from) || Date.parse(r.data.to) - Date.parse(r.data.from) > 86400_000) {
        return bad(reply, "from and to must be times less than a day apart");
      }
      return { deleted: a.deleteRange(new Date(r.data.from).toISOString(), new Date(r.data.to).toISOString(), t) };
    }
    if (q.minutes) {
      const m = Number(q.minutes);
      if (!Number.isInteger(m) || m < 1 || m > 24 * 60) return bad(reply, "minutes must be 1-1440");
      const from = new Date(t.getTime() - m * 60_000).toISOString();
      const to = new Date(t.getTime() + 60_000).toISOString();
      return { deleted: { ...a.deleteRange(from, to, t), memories: store.memory.forgetRange(from, to) } };
    }
    if (!q.date || !Day.safeParse(q.date).success) return bad(reply, "date=YYYY-MM-DD or minutes=N is required");
    const [from, to] = dayBounds(q.date, tz());
    return { deleted: { ...a.deleteRange(from, to, t), memories: store.memory.forgetRange(from, to) } };
  });
}
