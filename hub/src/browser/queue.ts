import crypto from "node:crypto";
import type { Store } from "../db.js";
import type { Alerts } from "../sync/alerts.js";
import { detectCompletion } from "../completion/detect.js";
import { propose } from "../completion/store.js";
import { cap } from "../sites/text.js";
import type { PageFetcher, PageResult } from "./fetcher.js";
import { hostOf, isTracker, mayOpen, neverRead } from "./guard.js";
import { type BrowsePage, BrowserStore, baseDomain } from "./store.js";

export interface QueueCfg {
  enabled: () => boolean;
  batchMinutes: number;
  maxPerDay: number;
  pagesPerBatch?: number;
  gapMs?: number;
}

export interface QueueDeps {
  store: Store;
  alerts: Alerts;
  fetcher: PageFetcher;
  now: () => Date;
  tz: () => string;
  cfg: QueueCfg;
  /** QMplus's address, offered first as a site to read. */
  moodleUrl?: string;
  /** A task's brief changed: e.g. break it down again. */
  onTaskChanged?: (taskId: number) => void;
  log?: (msg: string, err?: unknown) => void;
  /** Battery and power, so it never runs the laptop down. */
  power?: () => Promise<{ onBattery: boolean; percent: number | null } | null>;
}

const HOUR = 3600_000;
const RECHECK: Record<BrowsePage["purpose"], number> = { details: 7 * 24 * HOUR, evidence: 12 * HOUR, watch: 6 * HOUR };
const RETRY_MS = 2 * HOUR;
const GIVE_UP = 4;
const LINK_HOST_MIN = 2;

/**
 * Reads pages in a hidden Chrome window, a few at a time, on sites Scott signed into once:
 * - the page a task links to, to fill in what the task actually asks (brief, rules, dates),
 * - pages of tasks due soon, to see if they now say "Submitted" or "Paid" (proof for "Done"),
 * - pages he asked it to watch, to say when they change.
 * At most one small batch every half hour and 40 pages a day, never on low battery.
 */
export class BrowseQueue {
  readonly sites: BrowserStore;
  private running = false;
  private lastBatch = 0;
  private lastSuggest = 0;
  lastSummary = "not run yet";

  constructor(private readonly d: QueueDeps) {
    this.sites = new BrowserStore(d.store.db);
  }

  /**
   * Finds sites worth offering: QMplus, and sites that open tasks link to (twice or more, or once
   * when the task is due within two weeks). Mail links alone aren't enough: promo mail, link
   * shorteners and click trackers made poor suggestions. Suggestions he never signed into are
   * dropped once nothing points at them any more.
   */
  suggestSites() {
    const { store } = this.d;
    const now = this.d.now().getTime();
    const wanted = new Set<string>();
    if (this.d.moodleUrl) {
      const s = this.sites.suggest(this.d.moodleUrl, "QMplus pages", ["login.microsoftonline.com"]);
      if (s) wanted.add(s.id);
    }
    const counts = new Map<string, { n: number; origin: string }>();
    for (const t of store.openTasks()) {
      const host = t.url ? hostOf(t.url) : null;
      if (!host || neverRead(host) || isTracker(host)) continue;
      const id = baseDomain(host);
      const c = counts.get(id) ?? { n: 0, origin: new URL(t.url!).origin };
      c.n += t.due_at && Date.parse(t.due_at) - now < 14 * 86400_000 ? LINK_HOST_MIN : 1;
      counts.set(id, c);
    }
    const top = [...counts.entries()].filter(([, c]) => c.n >= LINK_HOST_MIN).sort((a, b) => b[1].n - a[1].n).slice(0, 6);
    for (const [, c] of top) {
      const s = this.sites.suggest(c.origin);
      if (s) wanted.add(s.id);
    }
    this.sites.dropStaleSuggestions(wanted);
  }

  /** Queues the pages worth reading now (cheap; no browser). */
  plan() {
    const { store } = this.d;
    const now = this.d.now();
    for (const t of store.openTasks()) {
      if (!t.url) continue;
      const site = this.sites.siteFor(t.url);
      if (!site || !mayOpen(t.url, site).ok) continue;
      const existing = this.sites.page(t.url);
      const dueSoon = t.due_at && Date.parse(t.due_at) - now.getTime() < 7 * 86400_000;
      const purpose: BrowsePage["purpose"] = !t.details ? "details" : dueSoon ? "evidence" : "details";
      if (!existing) this.sites.enqueue({ url: t.url, site_id: site.id, task_id: t.id, purpose, at: now });
      else if (existing.purpose !== purpose && existing.purpose !== "watch") this.sites.enqueue({ url: t.url, site_id: site.id, task_id: t.id, purpose, at: now });
    }
  }

  /** Page he asked it to keep an eye on. */
  watch(url: string, taskId: number | null = null): { ok: boolean; why?: string } {
    const site = this.sites.siteFor(url);
    if (!site) return { ok: false, why: "Sign in to that site once in Connections first." };
    const m = mayOpen(url, site);
    if (!m.ok) return { ok: false, why: m.why };
    this.sites.enqueue({ url, site_id: site.id, task_id: taskId, purpose: "watch", at: this.d.now() });
    return { ok: true };
  }

  private async gate(): Promise<string | null> {
    if (!this.d.cfg.enabled()) return "off";
    const now = this.d.now();
    if (now.getTime() - this.lastBatch < this.d.cfg.batchMinutes * 60_000) return "waiting";
    const today = this.sites.readsSince(new Date(now.getTime() - 24 * HOUR).toISOString());
    if (today >= this.d.cfg.maxPerDay) return "daily limit";
    const p = await this.d.power?.().catch(() => null);
    if (p?.onBattery && (p.percent ?? 100) < 30) return "battery low";
    if (!(await this.d.fetcher.available())) return "Chrome not installed";
    return null;
  }

  /** Every minute from the hub's loop: maybe one small batch. */
  async tick(): Promise<string> {
    if (this.running) return "busy";
    this.running = true;
    try {
      const now = this.d.now();
      if (now.getTime() - this.lastSuggest > 6 * HOUR) {
        this.lastSuggest = now.getTime();
        this.suggestSites();
      }
      this.plan();
      const why = await this.gate();
      if (why) return (this.lastSummary = why);
      const room = this.d.cfg.maxPerDay - this.sites.readsSince(new Date(now.getTime() - 24 * HOUR).toISOString());
      const batch = this.sites.due(now, Math.min(this.d.cfg.pagesPerBatch ?? 8, room));
      if (!batch.length) return (this.lastSummary = "nothing to read");
      this.lastBatch = now.getTime();
      let ok = 0;
      for (const [i, p] of batch.entries()) {
        if (i) await new Promise((r) => setTimeout(r, this.d.cfg.gapMs ?? 5000));
        if (await this.readOne(p)) ok++;
      }
      return (this.lastSummary = `read ${ok} of ${batch.length} page(s)`);
    } finally {
      this.running = false;
    }
  }

  /** Reads one page now and acts on it. Returns true when the page was read. */
  async readOne(p: BrowsePage): Promise<boolean> {
    const now = this.d.now();
    const site = this.sites.site(p.site_id);
    if (!site || site.state !== "connected") return false;
    const allowed = mayOpen(p.url, site);
    if (!allowed.ok) {
      this.sites.done(p.id, { state: "refused", next_at: null, now });
      return false;
    }
    let r: PageResult;
    try {
      r = await this.d.fetcher.read(p.url, site);
    } catch (err) {
      this.d.log?.(`background read failed: ${p.url}`, err);
      r = { state: "error", finalUrl: p.url, title: "", text: "", links: [], error: String(err) };
    }
    if (r.state === "login") {
      // Signed out: one calm alert, and no more reads on that site until he signs in again.
      this.sites.setState(site.id, "reconnect", now, "asked to sign in again");
      this.sites.done(p.id, { state: "login", next_at: now, now });
      this.d.alerts.raise({
        kind: "auth",
        severity: "normal",
        title: `Sign in to ${site.label} again`,
        body: "The assistant reads pages there in the background for you. One sign-in in Connections brings it back.",
        url: "/app/#connections",
        dedupe_key: `auth:browser:${site.id}:${now.toISOString().slice(0, 10)}`,
      });
      return false;
    }
    if (r.state !== "ok") {
      const giveUp = p.attempts + 1 >= GIVE_UP;
      this.sites.done(p.id, { state: r.state, next_at: giveUp ? null : new Date(now.getTime() + RETRY_MS), now });
      return false;
    }
    this.sites.markOk(site.id, now);
    const hash = crypto.createHash("sha1").update(r.text).digest("hex");
    const changed = p.hash !== null && p.hash !== hash;
    this.act(p, r, changed);
    this.sites.done(p.id, { state: "ok", hash, title: r.title.slice(0, 200), next_at: new Date(now.getTime() + RECHECK[p.purpose]), now });
    return true;
  }

  private act(p: BrowsePage, r: PageResult, changed: boolean) {
    const { store } = this.d;
    const now = this.d.now();
    const task = p.task_id ? store.getTask(p.task_id) : null;
    // 1. Proof it's done ("Submitted for grading", "Payment received").
    const done = detectCompletion(r.text);
    if (task && task.status === "open" && done) {
      propose(
        store,
        this.d.alerts,
        { task_id: task.id, source: "web", kind: done.kind, quote: done.quote, url: p.url, ref: `page:${p.id}:${done.quote.slice(0, 60)}`, confidence: done.strong ? 0.9 : 0.6 },
        now,
        { tz: this.d.tz() },
      );
    }
    // 2. What the task actually asks: the page text becomes its brief (only if it has none).
    if (task && task.status === "open" && !task.details && !done) {
      const brief = cap(`${r.title}\n${r.text}`.trim());
      store.db.prepare(`UPDATE tasks SET details=?, updated_at=? WHERE id=? AND details IS NULL`).run(brief, now.toISOString(), task.id);
      this.d.onTaskChanged?.(task.id);
    }
    // 3. A watched page changed.
    if (p.purpose === "watch" && changed) {
      this.d.alerts.raise({
        kind: "page-change",
        severity: "normal",
        title: `Changed: ${(r.title || p.url).slice(0, 120)}`,
        body: task ? `For "${task.title.slice(0, 120)}"` : null,
        url: p.url,
        dedupe_key: `page-change:${p.id}:${now.toISOString().slice(0, 13)}`,
      });
    }
  }
}
