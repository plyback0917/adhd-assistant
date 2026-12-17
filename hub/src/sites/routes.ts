import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { Scheduler } from "../sync/scheduler.js";
import type { SiteReader } from "./types.js";
import { MoodleClient } from "./moodle/client.js";
import type { MoodleToken } from "./moodle/token.js";

/**
 * Connecting QMplus. The hub hands out a Moodle app-launch link with a one-time passport; a
 * signed-in browser opens it, and the "moodlemobile://token=…" link Moodle answers with is
 * posted back here. The hub checks the passport signature, tests the token, and keeps it in a
 * 0600 file. /sites/moodle/connect and /sites/moodle/token work without the hub token, but only
 * from this Mac, so a page on QMplus itself (in the owner's browser) can complete the hand-off
 * without the link ever being shown or typed anywhere.
 */
/** Form posts (a plain HTML form on the QMplus page, which browsers allow where fetch() to this Mac is blocked). */
function addFormParser(app: FastifyInstance) {
  if (app.hasContentTypeParser("application/x-www-form-urlencoded")) return;
  app.addContentTypeParser("application/x-www-form-urlencoded", { parseAs: "string", bodyLimit: 8192 }, (_req, body, done) => {
    done(null, Object.fromEntries(new URLSearchParams(String(body))));
  });
}

export function registerSiteRoutes(
  app: FastifyInstance,
  d: { readers: SiteReader[]; moodleToken: MoodleToken; moodleSite: string; scheduler: Scheduler; fetchImpl?: typeof fetch; onConnected?: () => void },
) {
  addFormParser(app);
  app.get("/sites/status", async () => d.readers.map((r) => ({ id: r.id, label: r.label, auth: r.auth, origin: r.origin, ...r.status() })));

  // Opened as a page in the signed-in browser: goes straight to QMplus's app-launch page, which
  // (with confirmed=1) shows a "launch the app" link instead of redirecting to the app.
  app.get("/sites/moodle/start", async (_req, reply) => {
    const { launch_url } = d.moodleToken.launch();
    return reply.redirect(`${launch_url}&confirmed=1`);
  });

  app.get("/sites/moodle/connect", async () => {
    const { launch_url } = d.moodleToken.launch();
    return { launch_url };
  });

  const TokenBody = z.object({ url: z.string().min(10).max(4000) });
  /** Checks a "moodlemobile://token=…" link, tests the token on the site and keeps it. */
  const finish = async (url: string): Promise<{ connected: true; name: string | null }> => {
    const token = d.moodleToken.decode(url);
    let info: { userid: number; fullname?: string };
    try {
      info = await new MoodleClient({ site: d.moodleSite, token, fetchImpl: d.fetchImpl, maxCalls: 1 }).call<{ userid: number; fullname?: string }>(
        "core_webservice_get_site_info",
      );
    } catch (err) {
      throw new Error(`QMplus refused the token: ${(err as Error).message}`);
    }
    d.moodleToken.save({ token, site: d.moodleSite, userid: info.userid, obtained_at: new Date().toISOString() });
    d.onConnected?.();
    void d.scheduler.runAll();
    return { connected: true, name: info.fullname ?? null };
  };

  app.post("/sites/moodle/token", async (req, reply) => {
    const isForm = String(req.headers["content-type"] ?? "").startsWith("application/x-www-form-urlencoded");
    const page = (title: string, text: string) =>
      reply
        .type("text/html")
        .send(`<!doctype html><meta charset="utf-8"><title>${title}</title><body style="font:16px -apple-system,sans-serif;max-width:32em;margin:4em auto;line-height:1.5"><h2>${title}</h2><p>${text.replace(/[<>&]/g, "")}</p>`);
    let body: unknown = req.body;
    if (typeof body === "string") {
      try {
        body = JSON.parse(body);
      } catch {
        body = { url: body };
      }
    }
    const parsed = TokenBody.safeParse(body);
    if (!parsed.success) return reply.code(400).send({ error: "send {url: 'moodlemobile://token=…'}" });
    try {
      const r = await finish(parsed.data.url);
      if (isForm) return page("QMplus connected", "The assistant will now read your courses about once an hour. You can close this tab.");
      return r;
    } catch (err) {
      if (isForm) return page("QMplus not connected", (err as Error).message);
      return reply.code(400).send({ error: (err as Error).message });
    }
  });

  // The Mac app's own sign-in window catches the app link and hands it over here (hub token).
  app.post("/setup/moodle/finish", async (req, reply) => {
    const parsed = TokenBody.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: "send {url: 'moodlemobile://token=…'}" });
    try {
      return await finish(parsed.data.url);
    } catch (err) {
      return reply.code(400).send({ error: (err as Error).message });
    }
  });

  app.post("/sites/moodle/disconnect", async () => {
    d.moodleToken.forget();
    return { connected: false };
  });

  // A paste box, for when the browser can't hand the link over by itself.
  app.get("/sites/moodle/paste", async (_req, reply) => {
    const { launch_url } = d.moodleToken.launch();
    return reply.type("text/html").send(`<!doctype html><meta charset="utf-8"><title>Connect QMplus</title>
<body style="font:16px -apple-system,sans-serif;max-width:34em;margin:4em auto;line-height:1.5">
<h2>Connect QMplus</h2>
<p>1. Open <a href="${launch_url.replace(/&/g, "&amp;")}" target="_blank">this QMplus link</a> while signed in to QMplus.</p>
<p>2. If it shows a "Launch the app" link, right-click it, choose Copy Link, and paste it here. (The link is checked and stored only on this Mac.)</p>
<form id="f"><input id="u" style="width:100%;font:inherit" placeholder="moodlemobile://token=…"><button style="margin-top:1em;font:inherit">Connect</button></form>
<p id="r"></p>
<script>f.onsubmit=async e=>{e.preventDefault();const x=await fetch('/sites/moodle/token',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({url:u.value})}).then(r=>r.json());u.value='';r.textContent=x.connected?'Connected. You can close this tab.':x.error}</script>`);
  });
}

/** Lets a page on the Moodle site itself reach the two hand-off routes on this Mac (CORS + Private Network Access). */
export function siteCorsHeaders(origin: string | undefined, moodleSite: string): Record<string, string> | null {
  if (!origin || origin !== new URL(moodleSite).origin) return null;
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET, POST",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Allow-Private-Network": "true",
    Vary: "Origin",
  };
}

export const SITE_HANDOFF_ROUTES = ["/sites/moodle/start", "/sites/moodle/connect", "/sites/moodle/token", "/sites/moodle/paste"];
