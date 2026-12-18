import fs from "node:fs";
import type { SiteRule } from "./guard.js";
import { decide, hostIn, hostOf, isLoginUrl, looksSignedOut } from "./guard.js";

export interface PageResult {
  state: "ok" | "login" | "blocked" | "error";
  finalUrl: string;
  title: string;
  /** Visible text, at most ~20 KB. Callers keep only what they need. */
  text: string;
  links: string[];
  error?: string;
}

/**
 * The hidden browser, as narrow as possible: read a page, or open a window for a one-time sign-in.
 * No page object ever leaves it, so nothing else in the hub can click, type or submit.
 */
export interface PageFetcher {
  read(url: string, site: SiteRule): Promise<PageResult>;
  /** Opens a visible window at the site; resolves when Scott closes it or it lands signed in. */
  signIn(site: SiteRule & { origin: string }): Promise<"connected" | "cancelled" | "unavailable">;
  available(): Promise<boolean>;
}

const TEXT_MAX = 20_000;
const SIGN_IN_MS = 10 * 60_000;

/** Where Google Chrome lives on a Mac; Playwright's "chrome" channel uses the same place. */
export const CHROME_APP = "/Applications/Google Chrome.app";

/**
 * Real fetcher: the installed Google Chrome, driven by playwright-core (no browser download), with
 * its own profile folder so it never touches Scott's everyday Chrome. One instance at a time
 * (Chrome allows one per profile); closed after each batch.
 */
export function playwrightFetcher(profileDir: string, opts: { chromeExists?: () => boolean; executablePath?: string } = {}): PageFetcher & { close(): Promise<void> } {
  type Ctx = import("playwright-core").BrowserContext;
  let ctx: Ctx | null = null;
  let headlessNow = true;
  let lock: Promise<unknown> = Promise.resolve();
  const exclusive = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = lock.then(fn, fn);
    lock = run.catch(() => undefined);
    return run;
  };

  async function open(headless: boolean): Promise<Ctx> {
    if (ctx && headlessNow === headless) return ctx;
    if (ctx) await ctx.close().catch(() => undefined);
    fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
    const { chromium } = await import("playwright-core");
    ctx = await chromium.launchPersistentContext(profileDir, {
      ...(opts.executablePath ? { executablePath: opts.executablePath } : { channel: "chrome" }),
      headless,
      acceptDownloads: false,
      serviceWorkers: "block",
      viewport: { width: 1280, height: 900 },
      args: ["--no-first-run", "--no-default-browser-check", "--disable-features=Translate"],
    });
    headlessNow = headless;
    ctx.on("close", () => {
      ctx = null;
    });
    return ctx;
  }

  return {
    async available() {
      return (opts.chromeExists ?? (() => fs.existsSync(CHROME_APP)))();
    },

    read(url, site) {
      return exclusive(async () => {
        const c = await open(true);
        const page = await c.newPage();
        let login = false;
        try {
          await page.route("**/*", (route) => {
            const req = route.request();
            const d = decide(
              { method: req.method(), url: req.url(), resourceType: req.resourceType(), isNavigation: req.isNavigationRequest(), mainFrame: req.frame() === page.mainFrame() },
              site,
            );
            if (d === "login") login = true;
            return d === "continue" ? route.continue() : route.abort();
          });
          page.on("dialog", (dl) => void dl.dismiss().catch(() => undefined));
          let status = 0;
          try {
            const resp = await page.goto(url, { waitUntil: "domcontentloaded", timeout: 20_000 });
            status = resp?.status() ?? 0;
            await page.waitForLoadState("networkidle", { timeout: 5000 }).catch(() => undefined);
          } catch (err) {
            if (login) return { state: "login", finalUrl: page.url(), title: "", text: "", links: [] };
            return { state: "error", finalUrl: url, title: "", text: "", links: [], error: String((err as Error).message).slice(0, 200) };
          }
          // Server redirects aren't seen by the request filter: check where the page ended up.
          const landed = hostOf(page.url());
          if (login || isLoginUrl(page.url(), site)) return { state: "login", finalUrl: page.url(), title: "", text: "", links: [] };
          if (!landed || !hostIn(landed, site.hosts)) return { state: "blocked", finalUrl: page.url(), title: "", text: "", links: [], error: "left the site" };
          const title = await page.title().catch(() => "");
          const text = ((await page.evaluate(() => document.body?.innerText ?? "").catch(() => "")) as string).slice(0, TEXT_MAX);
          const links = (await page
            .evaluate(() => Array.from(document.querySelectorAll("a[href]")).slice(0, 300).map((a) => (a as HTMLAnchorElement).href))
            .catch(() => [])) as string[];
          if (looksSignedOut(text)) return { state: "login", finalUrl: page.url(), title, text: "", links: [] };
          if (status >= 400) return { state: "error", finalUrl: page.url(), title, text: "", links: [], error: `HTTP ${status}` };
          if (!text.trim()) return { state: "blocked", finalUrl: page.url(), title, text: "", links };
          return { state: "ok", finalUrl: page.url(), title, text, links };
        } finally {
          await page.close().catch(() => undefined);
        }
      });
    },

    signIn(site) {
      return exclusive(async () => {
        if (!(await this.available())) return "unavailable";
        const c = await open(false);
        const page = c.pages()[0] ?? (await c.newPage());
        await page.goto(site.origin, { waitUntil: "domcontentloaded", timeout: 30_000 }).catch(() => undefined);
        await page.bringToFront().catch(() => undefined);
        // Wait for Scott to sign in and close the window (or give up after ten minutes).
        const closed = new Promise<void>((resolve) => {
          c.on("close", () => resolve());
          page.on("close", () => resolve());
        });
        await Promise.race([closed, new Promise((r) => setTimeout(r, SIGN_IN_MS))]);
        await c.close().catch(() => undefined);
        ctx = null;
        // Cookies are saved in the profile now. The first background read confirms the sign-in
        // worked; if the site still asks to sign in, it shows as "sign in again".
        return "connected";
      });
    },

    async close() {
      await exclusive(async () => {
        if (ctx) await ctx.close().catch(() => undefined);
        ctx = null;
      });
    },
  };
}
