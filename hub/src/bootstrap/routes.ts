import type { FastifyInstance } from "fastify";
import type { Store } from "../db.js";
import type { GoogleAuth } from "../connectors/google/auth.js";
import type { BootstrapRunner } from "./runner.js";

const KINDS = ["person", "commitment", "course", "deadline", "routine", "place", "project", "open_loop", "preference", "service"];

/**
 * The sweep's progress for the "Getting to know you" card, and what it found. Every route is a
 * cheap SQLite read (no model), so the app can poll it.
 */
export function registerBootstrapRoutes(app: FastifyInstance, d: { store: Store; runner: BootstrapRunner; googleAuth: GoogleAuth; moodleConnected?: () => boolean }) {
  app.get("/bootstrap/status", async () => d.runner.status());

  app.post("/bootstrap/pause", async () => {
    d.runner.pause();
    return d.runner.status();
  });
  app.post("/bootstrap/resume", async () => {
    d.runner.resume();
    return d.runner.status();
  });
  app.post("/bootstrap/restart", async () => {
    d.runner.restart();
    return d.runner.status();
  });

  /** What the sweep concluded, by kind, best first. */
  app.get("/bootstrap/profile", async (req, reply) => {
    const q = req.query as { kind?: string; limit?: string };
    if (q.kind && !KINDS.includes(q.kind)) return reply.code(400).send({ error: `kind must be one of ${KINDS.join(", ")}` });
    const limit = Math.min(500, Math.max(1, Number(q.limit ?? 100)));
    const rows = d.store.db
      .prepare(
        `SELECT id, kind, key, title, detail, attrs, at, confidence, derived_by, first_seen, last_seen FROM profile_entities
         WHERE status='active' ${q.kind ? "AND kind=?" : ""} ORDER BY confidence DESC, last_seen DESC LIMIT ?`,
      )
      .all(...(q.kind ? [q.kind, limit] : [limit])) as Array<Record<string, unknown> & { attrs: string; id: number }>;
    const ev = d.store.db.prepare(`SELECT source, ref, at, note FROM profile_evidence WHERE entity_id=? ORDER BY at DESC LIMIT 5`);
    return rows.map((r) => {
      const attrs = JSON.parse(r.attrs) as Record<string, unknown>;
      // Mail snippets were only for the model; never hand them out.
      delete attrs.snippet;
      return { ...r, attrs, evidence: ev.all(r.id) };
    });
  });

  /**
   * Services Scott seems to use, found in his mail, browser history and installed apps, with how
   * the assistant can read each: already covered (Google, things on this Mac), a one-tap sign-in
   * (coming per service), a calendar link, or read-only through his browser.
   */
  app.get("/bootstrap/services", async () => {
    const rows = d.store.db
      .prepare(`SELECT key, title, detail, attrs, confidence FROM profile_entities WHERE kind='service' AND status='active' ORDER BY confidence DESC`)
      .all() as Array<{ key: string; title: string; detail: string; attrs: string; confidence: number }>;
    const google = d.googleAuth.status();
    const missing = d.googleAuth.missingScopes();
    return rows.map((r) => {
      const a = JSON.parse(r.attrs) as { connect: string; category: string; gives: string | null; signals: string[] };
      let state: "connected" | "available" | "planned" | "noted" = "noted";
      // setup_id: the app's Connect button runs POST /setup/<setup_id>/start.
      let action: { label: string; setup_id: string } | null = null;
      if (a.connect === "google") {
        state = google === "connected" && !missing.length ? "connected" : "available";
        if (state === "available") action = { label: google === "connected" ? "Add Contacts and Tasks" : "Connect Google", setup_id: "google" };
      } else if (a.connect === "local") state = "connected";
      else if (r.key === "qmplus") {
        state = d.moodleConnected?.() ? "connected" : "available";
        if (state === "available") action = { label: "Connect QMplus", setup_id: "moodle" };
      }
      else if (a.connect === "oauth" || a.connect === "browser" || a.connect === "ical") state = "planned";
      return { id: r.key, name: r.title, detail: r.detail, category: a.category, how: a.connect, gives: a.gives, found_in: a.signals, confidence: r.confidence, state, action };
    });
  });
}
