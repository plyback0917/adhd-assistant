import { beforeAll, describe, expect, it } from "vitest";
import type { Llm } from "../src/agent/llm.js";
import type { PageFetcher, PageResult } from "../src/browser/fetcher.js";
import type { SiteRule } from "../src/browser/guard.js";

process.env.HUB_TOKEN = "test-token";
process.env.TZ_NAME = "Europe/London";

let openDb: typeof import("../src/db.js").openDb;
let Alerts: typeof import("../src/sync/alerts.js").Alerts;
let G: typeof import("../src/browser/guard.js");
let BrowseQueue: typeof import("../src/browser/queue.js").BrowseQueue;
let baseDomain: typeof import("../src/browser/store.js").baseDomain;
let buildServer: typeof import("../src/server.js").buildServer;
let C: typeof import("../src/completion/store.js");

beforeAll(async () => {
  ({ openDb } = await import("../src/db.js"));
  ({ Alerts } = await import("../src/sync/alerts.js"));
  G = await import("../src/browser/guard.js");
  ({ BrowseQueue } = await import("../src/browser/queue.js"));
  ({ baseDomain } = await import("../src/browser/store.js"));
  ({ buildServer } = await import("../src/server.js"));
  C = await import("../src/completion/store.js");
});

const NOW = new Date("2026-12-18T12:00:00Z");
const QM: SiteRule = { id: "qmul.ac.uk", hosts: ["qmul.ac.uk"], loginHosts: ["login.microsoftonline.com"] };
const nav = (url: string, method = "GET") => ({ method, url, resourceType: "document", isNavigation: true, mainFrame: true });

describe("read-only guard", () => {
  it("only GETs, never off the site, never action links, and notices sign-in pages", () => {
    expect(G.decide(nav("https://qmplus.qmul.ac.uk/mod/assign/view.php?id=9"), QM)).toBe("continue");
    expect(G.decide(nav("https://qmplus.qmul.ac.uk/mod/assign/view.php?id=9", "POST"), QM)).toBe("abort");
    expect(G.decide({ method: "POST", url: "https://qmplus.qmul.ac.uk/lib/ajax/service.php", resourceType: "fetch", isNavigation: false, mainFrame: false }, QM)).toBe("abort");
    expect(G.decide(nav("https://evil.example.com/"), QM)).toBe("abort");
    expect(G.decide(nav("https://qmplus.qmul.ac.uk/login/logout.php?sesskey=1"), QM)).toBe("abort");
    expect(G.decide(nav("https://login.microsoftonline.com/common/oauth2"), QM)).toBe("login");
    expect(G.decide({ method: "GET", url: "https://cdn.example.com/a.js", resourceType: "script", isNavigation: false, mainFrame: false }, QM)).toBe("continue");
    expect(G.decide({ method: "GET", url: "https://qmplus.qmul.ac.uk/x.png", resourceType: "image", isNavigation: false, mainFrame: false }, QM)).toBe("abort");
  });

  it("refuses risky links and sites it must never read", () => {
    expect(G.mayOpen("https://www.ucas.com/unsubscribe?u=1", { id: "ucas.com", hosts: ["ucas.com"], loginHosts: [] }).ok).toBe(false);
    expect(G.mayOpen("https://events.qmul.ac.uk/rsvp/123", QM).ok).toBe(false);
    expect(G.mayOpen("https://qmplus.qmul.ac.uk/mod/assign/view.php?id=9", QM).ok).toBe(true);
    expect(G.neverRead("mail.google.com")).toBe(true);
    expect(G.neverRead("online.barclays.co.uk")).toBe(true);
    expect(baseDomain("qmplus.qmul.ac.uk")).toBe("qmul.ac.uk");
    expect(baseDomain("www.ucas.com")).toBe("ucas.com");
  });
});

function fakeFetcher(pages: Record<string, Partial<PageResult>>): PageFetcher & { reads: string[] } {
  const reads: string[] = [];
  return {
    reads,
    available: async () => true,
    signIn: async () => "connected",
    read: async (url) => {
      reads.push(url);
      const p = pages[url] ?? { state: "error" };
      return { state: "ok", finalUrl: url, title: "Page", text: "", links: [], ...p } as PageResult;
    },
  };
}

function make(pages: Record<string, Partial<PageResult>>, power: { onBattery: boolean; percent: number } | null = null) {
  const store = openDb(":memory:");
  const alerts = new Alerts(store, async () => {}, () => "Europe/London", () => NOW);
  const fetcher = fakeFetcher(pages);
  const changed: number[] = [];
  const q = new BrowseQueue({
    store,
    alerts,
    fetcher,
    now: () => NOW,
    tz: () => "Europe/London",
    moodleUrl: "https://qmplus.qmul.ac.uk",
    cfg: { enabled: () => true, batchMinutes: 30, maxPerDay: 3, gapMs: 0 },
    onTaskChanged: (id) => changed.push(id),
    power: async () => power,
  });
  return { store, alerts, fetcher, q, changed };
}

describe("background reading", () => {
  it("reads nothing until he signs in to the site", async () => {
    const { store, q, fetcher } = make({});
    store.upsertTask({ title: "Lab report", due_at: null, source: "moodle", source_ref: "moodle:assign:9", url: "https://qmplus.qmul.ac.uk/mod/assign/view.php?id=9" });
    expect(await q.tick()).toBe("nothing to read");
    expect(fetcher.reads).toHaveLength(0);
    expect(q.sites.site("qmul.ac.uk")?.state).toBe("suggested");
  });

  it("fills in a task's brief from its page and asks for a fresh breakdown", async () => {
    const url = "https://qmplus.qmul.ac.uk/mod/page/view.php?id=5";
    const { store, q, changed } = make({ [url]: { title: "Essay brief", text: "Write 1500 words on ethics. Harvard referencing." } });
    const id = store.upsertTask({ title: "Ethics essay", due_at: null, source: "mac.screen", source_ref: "s1", url });
    q.suggestSites();
    q.sites.setState("qmul.ac.uk", "connected", NOW);
    expect(await q.tick()).toBe("read 1 of 1 page(s)");
    expect(store.getTask(id)!.details).toMatch(/1500 words/);
    expect(changed).toEqual([id]);
    // Page text isn't kept anywhere else: only a hash.
    expect(q.sites.page(url)!.hash).toMatch(/^[0-9a-f]{40}$/);
  });

  it("a page that says 'Submitted for grading' closes the task with the link as proof", async () => {
    const url = "https://qmplus.qmul.ac.uk/mod/assign/view.php?id=9";
    const { store, q } = make({ [url]: { text: "Submission status Submitted for grading. Grading status Not graded" } });
    const id = store.upsertTask({ title: "Lab report", due_at: "2026-12-20T12:00:00Z", source: "mac.screen", source_ref: "s2", url, details: "brief" });
    q.suggestSites();
    q.sites.setState("qmul.ac.uk", "connected", NOW);
    await q.tick();
    expect(store.getTask(id)!.status).toBe("done");
    expect(C.evidenceFor(store, id)).toMatchObject({ source: "web", url });
  });

  it("a sign-in page marks the site 'sign in again' and raises one alert", async () => {
    const url = "https://qmplus.qmul.ac.uk/mod/assign/view.php?id=9";
    const { store, q } = make({ [url]: { state: "login" } });
    store.upsertTask({ title: "Lab report", due_at: null, source: "mac.screen", source_ref: "s3", url });
    q.suggestSites();
    q.sites.setState("qmul.ac.uk", "connected", NOW);
    await q.tick();
    expect(q.sites.site("qmul.ac.uk")!.state).toBe("reconnect");
    expect(store.listAlerts(true, 10).filter((a) => a.kind === "auth")).toHaveLength(1);
  });

  it("keeps to the daily limit and stays off on a low battery", async () => {
    const { store, q, fetcher } = make({}, { onBattery: true, percent: 20 });
    for (let i = 0; i < 5; i++) store.upsertTask({ title: `T${i}`, due_at: null, source: "mac.screen", source_ref: `t${i}`, url: `https://qmplus.qmul.ac.uk/mod/page/view.php?id=${i}` });
    q.suggestSites();
    q.sites.setState("qmul.ac.uk", "connected", NOW);
    expect(await q.tick()).toBe("battery low");
    const plugged = make({});
    for (let i = 0; i < 5; i++) plugged.store.upsertTask({ title: `T${i}`, due_at: null, source: "mac.screen", source_ref: `t${i}`, url: `https://qmplus.qmul.ac.uk/mod/page/view.php?id=${i}` });
    plugged.q.suggestSites();
    plugged.q.sites.setState("qmul.ac.uk", "connected", NOW);
    await plugged.q.tick();
    expect(plugged.fetcher.reads).toHaveLength(3);
    expect(fetcher.reads).toHaveLength(0);
  });

  it("watched pages raise an alert when they change", async () => {
    const url = "https://qmplus.qmul.ac.uk/mod/forum/view.php?id=7";
    const pages: Record<string, Partial<PageResult>> = { [url]: { title: "Announcements", text: "v1" } };
    const { store, q } = make(pages);
    q.suggestSites();
    q.sites.setState("qmul.ac.uk", "connected", NOW);
    expect(q.watch(url).ok).toBe(true);
    await q.readOne(q.sites.page(url)!);
    pages[url] = { title: "Announcements", text: "v2: exam room changed" };
    await q.readOne(q.sites.page(url)!);
    expect(store.listAlerts(true, 10).some((a) => a.kind === "page-change")).toBe(true);
  });
});

describe("which sites it offers", () => {
  it("only QMplus and sites open tasks link to; never shorteners, trackers or promo links", async () => {
    const { store, q } = make({});
    store.upsertTask({ title: "Siemens application", due_at: "2026-12-22T12:00:00Z", source: "gmail", source_ref: "g1", url: "https://jobs.siemens.com/careers/job/123" });
    store.upsertTask({ title: "Check link", due_at: "2026-12-22T12:00:00Z", source: "gmail", source_ref: "g2", url: "https://c.gle/abc" });
    store.upsertTask({ title: "Tracker", due_at: "2026-12-22T12:00:00Z", source: "gmail", source_ref: "g3", url: "https://mailgun.shortlister.com/c/xyz" });
    // An old suggestion from a promo email goes away; one he signed into stays.
    q.sites.suggest("https://www.netflix.com/");
    q.sites.suggest("https://upbit.com/");
    q.sites.setState("upbit.com", "connected", NOW);
    q.suggestSites();
    expect(q.sites.sites().map((s) => s.id).sort()).toEqual(["qmul.ac.uk", "siemens.com", "upbit.com"]);
  });
});

describe("hub wiring", () => {
  it("boots without Chrome, lists sites in Connections and starts a sign-in window", async () => {
    const fakeLlm: Llm = { name: "fake", triage: async () => null, plan: async () => "", json: async () => null };
    let signIns = 0;
    const fetcher: PageFetcher = { available: async () => true, read: async () => ({ state: "error", finalUrl: "", title: "", text: "", links: [] }), signIn: async () => (signIns++, "connected") };
    const { app, browse } = buildServer(openDb(":memory:"), fakeLlm, { now: () => NOW, pageFetcher: fetcher, fullDisk: () => "unknown", screenpipe: async () => ({ running: false, screen: "unknown", mic: "unknown" }) });
    browse.suggestSites();
    const auth = { authorization: "Bearer test-token" };
    const st = await app.inject({ method: "GET", url: "/setup/status", headers: auth });
    const row = st.json().items.find((i: { id: string }) => i.id === "browser.qmul.ac.uk");
    expect(row.action.label).toBe("Sign in once");
    const r = await app.inject({ method: "POST", url: "/setup/browser.qmul.ac.uk/start", headers: auth });
    expect(r.json().kind).toBe("waiting");
    await new Promise((res) => setTimeout(res, 10));
    expect(signIns).toBe(1);
    expect(browse.sites.site("qmul.ac.uk")!.state).toBe("connected");
    const status = await app.inject({ method: "GET", url: "/browser/status", headers: auth });
    expect(status.json().sites[0].state).toBe("connected");
    await app.close();
  });
});
