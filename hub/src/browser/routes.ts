import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { SetupItem } from "../setup/routes.js";
import type { PageFetcher } from "./fetcher.js";
import type { BrowseQueue } from "./queue.js";

const Watch = z.object({ url: z.string().url(), task_id: z.number().int().positive().nullable().optional() });

/**
 * GET  /browser/status      sites, recent pages, last batch
 * POST /browser/watch       {url, task_id?}: keep an eye on a page (on a site he signed into)
 * POST /browser/sites/:id/off   stop reading a site
 * Sign-in goes through Connections: POST /setup/browser.<site>/start.
 */
export function registerBrowserRoutes(app: FastifyInstance, d: { queue: BrowseQueue; now: () => Date }) {
  const { queue } = d;
  app.get("/browser/status", async () => ({
    summary: queue.lastSummary,
    sites: queue.sites.sites().map((s) => ({ id: s.id, label: s.label, origin: s.origin, state: s.state, last_ok_at: s.last_ok_at, last_error: s.last_error })),
    pages: queue.sites.pages(30).map((p) => ({ url: p.url, purpose: p.purpose, state: p.state, title: p.title, last_at: p.last_at, next_at: p.next_at, task_id: p.task_id })),
  }));

  app.post("/browser/watch", async (req, reply) => {
    const p = Watch.safeParse(req.body ?? {});
    if (!p.success) return reply.code(400).send({ error: "send {url}" });
    const r = queue.watch(p.data.url, p.data.task_id ?? null);
    return r.ok ? { ok: true } : reply.code(409).send({ error: r.why });
  });

  app.post("/browser/sites/:id/off", async (req, reply) => {
    const id = (req.params as { id: string }).id;
    if (!queue.sites.site(id)) return reply.code(404).send({ error: "no such site" });
    queue.sites.setState(id, "off", d.now());
    return { ok: true };
  });
}

/** Connections rows: one per site it could read, with a "Sign in once" button. */
export function browserSetupItems(queue: BrowseQueue, enabled: boolean): SetupItem[] {
  if (!enabled) return [];
  return queue.sites
    .sites()
    .filter((s) => s.state !== "off")
    .map((s) => ({
      id: `browser.${s.id}`,
      group: "account" as const,
      label: s.label,
      mac_only: true,
      optional: true,
      state: s.state === "connected" ? ("connected" as const) : s.state === "reconnect" ? ("reconnect" as const) : ("needs_action" as const),
      detail:
        s.state === "connected"
          ? "Reads pages here in the background (read-only) to fill in tasks and spot what's done."
          : s.state === "reconnect"
            ? "Signed out. Sign in once more so background reading can carry on."
            : "Sign in once in a Chrome window; then it reads pages here quietly, read-only, without you seeing it.",
      action: { label: s.state === "connected" ? "Sign in again" : "Sign in once", kind: "start" as const },
    }));
}

/** The Connect button: opens a visible Chrome window at the site, and marks it connected when closed. */
export function browserStart(queue: BrowseQueue, fetcher: PageFetcher, now: () => Date, log: (m: string, e?: unknown) => void) {
  return async (setupId: string): Promise<Record<string, unknown> | null> => {
    if (!setupId.startsWith("browser.")) return null;
    const site = queue.sites.site(setupId.slice("browser.".length));
    if (!site) return null;
    if (!(await fetcher.available())) return { kind: "done", note: "Google Chrome isn't installed on this Mac. Install it, then try again." };
    queue.sites.setState(site.id, "needs_signin", now());
    void fetcher
      .signIn({ ...site })
      .then((r) => {
        if (r === "connected") queue.sites.setState(site.id, "connected", now());
      })
      .catch((err) => log(`sign-in window for ${site.id} failed`, err));
    return { kind: "waiting", note: `A Chrome window opened on your Mac. Sign in to ${site.label}, then close the window.` };
  };
}
