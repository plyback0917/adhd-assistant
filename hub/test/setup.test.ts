import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";

process.env.HUB_TOKEN = "test-token";
process.env.MOODLE_URL = "https://qmplus.example.ac.uk";
delete process.env.PUBLIC_URL;
delete process.env.VAPID_PUBLIC_KEY;
delete process.env.VAPID_PRIVATE_KEY;
delete process.env.TAILSCALE_LOGIN;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "setup-"));
process.env.HUB_SETUP_PATH = path.join(tmp, "setup.json");

let buildServer: typeof import("../src/server.js").buildServer;
let openDb: typeof import("../src/db.js").openDb;
let MoodleToken: typeof import("../src/sites/moodle/token.js").MoodleToken;
let GoogleAuth: typeof import("../src/connectors/google/auth.js").GoogleAuth;
let Tailscale: typeof import("../src/setup/tailscale.js").Tailscale;
let noNotifier: typeof import("../src/sync/alerts.js").noNotifier;
let setLocalSettingsPath: typeof import("../src/setup/local-config.js").setLocalSettingsPath;
let config: typeof import("../src/config.js").config;

beforeAll(async () => {
  ({ buildServer } = await import("../src/server.js"));
  ({ openDb } = await import("../src/db.js"));
  ({ MoodleToken } = await import("../src/sites/moodle/token.js"));
  ({ GoogleAuth } = await import("../src/connectors/google/auth.js"));
  ({ Tailscale } = await import("../src/setup/tailscale.js"));
  ({ noNotifier } = await import("../src/sync/alerts.js"));
  ({ setLocalSettingsPath } = await import("../src/setup/local-config.js"));
  ({ config } = await import("../src/config.js"));
});

const H = { authorization: "Bearer test-token" };

/** A fake `tailscale` CLI: state changes as the test goes. */
function fakeTailscale(state: { backend: "none" | "NeedsLogin" | "Running"; serving: boolean; calls: string[][] }) {
  return new Tailscale({
    port: 8787,
    bin: () => (state.backend === "none" ? null : "/fake/tailscale"),
    exec: async (_bin, args) => {
      state.calls.push(args);
      if (args[0] === "status")
        return {
          code: 0,
          stdout: JSON.stringify({ BackendState: state.backend, Self: { DNSName: "mac.tail123.ts.net.", UserID: 7 }, User: { "7": { LoginName: "scott@example.com" } } }),
          stderr: "",
        };
      if (args[0] === "serve" && args[1] === "status")
        return { code: 0, stdout: state.serving ? JSON.stringify({ Web: { "mac.tail123.ts.net:443": { Handlers: { "/": { Proxy: "http://127.0.0.1:8787" } } } } }) : "{}", stderr: "" };
      if (args[0] === "serve") {
        state.serving = true;
        return { code: 0, stdout: "", stderr: "" };
      }
      return { code: 1, stdout: "", stderr: "unknown" };
    },
  });
}

function setup(over: { google?: InstanceType<typeof GoogleAuth>; ts?: ReturnType<typeof fakeTailscale>; siteFetch?: typeof fetch } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "setup-srv-"));
  setLocalSettingsPath(path.join(dir, "setup.json"));
  const moodleToken = new MoodleToken("https://qmplus.example.ac.uk", path.join(dir, "moodle.json"));
  const googleAuth = over.google ?? new GoogleAuth({ clientId: "id", clientSecret: "secret", tokenPath: path.join(dir, "google.json") });
  const tsState = { backend: "Running" as const, serving: false, calls: [] as string[][] };
  const built = buildServer(openDb(":memory:"), undefined, {
    googleAuth,
    moodleToken,
    notifier: noNotifier,
    bootstrapJobs: [],
    pushSender: null,
    siteFetch: over.siteFetch ?? ((async () => Response.json({ userid: 42, fullname: "Scott" })) as unknown as typeof fetch),
    tailscale: over.ts ?? fakeTailscale(tsState),
    fullDisk: () => "off",
    screenpipe: async () => ({ running: true, screen: "on", mic: "off" }),
  });
  return { ...built, dir, moodleToken, googleAuth, tsState };
}

describe("setup status", () => {
  it("lists every connection with one next step, and needs a token", async () => {
    const { app } = setup();
    expect((await app.inject({ method: "GET", url: "/setup/status" })).statusCode).toBe(401);
    const r = await app.inject({ method: "GET", url: "/setup/status", headers: H });
    const s = r.json();
    const by = Object.fromEntries(s.items.map((i: { id: string }) => [i.id, i]));
    expect(s.onboarded).toBe(false);
    expect(by.google).toMatchObject({ state: "needs_action", action: { kind: "start", label: "Connect Google" } });
    expect(by.moodle).toMatchObject({ state: "needs_action", mac_only: true });
    expect(by.tailscale).toMatchObject({ state: "needs_action", account: "scott@example.com", action: { label: "Turn on" } });
    expect(by.phone.state).toBe("unavailable");
    expect(by["perm.fulldisk"]).toMatchObject({ state: "needs_action", action: { native: "openSettings", pane: "Privacy_AllFiles" } });
    expect(by["perm.screen"].state).toBe("connected");
    expect(by["perm.microphone"].state).toBe("needs_action");
    expect(by["perm.accessibility"].state).toBe("unavailable");
    expect(s.next.id).toBe("google");
    // The Mac app reports Accessibility itself.
    await app.inject({ method: "POST", url: "/setup/permissions/report", headers: H, payload: { accessibility: true } });
    const s2 = (await app.inject({ method: "GET", url: "/setup/status", headers: H })).json();
    expect(s2.items.find((i: { id: string }) => i.id === "perm.accessibility").state).toBe("connected");
    await app.inject({ method: "POST", url: "/setup/onboarded", headers: H });
    expect((await app.inject({ method: "GET", url: "/setup/status", headers: H })).json().onboarded).toBe(true);
  });

  it("asks for Google with one consent covering every scope", async () => {
    const { app } = setup();
    const r = (await app.inject({ method: "POST", url: "/setup/google/start", headers: H })).json();
    expect(r.kind).toBe("open_url");
    const u = new URL(r.url);
    expect(u.host).toBe("accounts.google.com");
    for (const s of ["gmail.readonly", "calendar.readonly", "contacts.readonly", "tasks.readonly"]) expect(u.searchParams.get("scope")).toContain(s);
    expect(u.searchParams.get("redirect_uri")).toBe("http://127.0.0.1:8787/auth/google/callback");
    expect(r.note).toMatch(/Advanced/);
  });

  it("offers a reconnect a day before Google's 7-day sign-out, and alerts once", async () => {
    const { app, googleAuth, dir, checkGoogleAuth, store } = setup();
    fs.writeFileSync(path.join(dir, "google.json"), JSON.stringify({ refresh_token: "r", scope: "https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/calendar.readonly https://www.googleapis.com/auth/drive.metadata.readonly https://www.googleapis.com/auth/contacts.readonly https://www.googleapis.com/auth/contacts.other.readonly https://www.googleapis.com/auth/tasks.readonly", obtained_at: new Date(Date.now() - 6.5 * 86400_000).toISOString() }));
    expect(googleAuth.status()).toBe("connected");
    const g = (await app.inject({ method: "GET", url: "/setup/status", headers: H })).json().items[0];
    expect(g).toMatchObject({ id: "google", state: "reconnect", action: { label: "Reconnect Google" } });
    checkGoogleAuth();
    checkGoogleAuth();
    const alerts = store.listAlerts(true).filter((a) => a.kind === "auth");
    expect(alerts).toHaveLength(1);
    expect(alerts[0].url).toBe("/app/#connections");
  });

  it("connects QMplus from the Mac app's sign-in window", async () => {
    const { app, moodleToken } = setup();
    const r = (await app.inject({ method: "POST", url: "/setup/moodle/start", headers: H })).json();
    expect(r).toMatchObject({ kind: "native", native: "connectMoodle" });
    const passport = new URL(r.launch_url).searchParams.get("passport")!;
    const sig = crypto.createHash("md5").update("https://qmplus.example.ac.uk" + passport).digest("hex");
    const link = `moodlemobile://token=${Buffer.from(`${sig}:::abcdefabcdef1234567890:::priv`).toString("base64")}`;
    // Needs the hub token (the Mac app has it; a web page doesn't).
    expect((await app.inject({ method: "POST", url: "/setup/moodle/finish", payload: { url: link } })).statusCode).toBe(401);
    const f = await app.inject({ method: "POST", url: "/setup/moodle/finish", headers: H, payload: { url: link } });
    expect(f.json()).toMatchObject({ connected: true, name: "Scott" });
    expect(moodleToken.read()?.token).toBe("abcdefabcdef1234567890");
    const m = (await app.inject({ method: "GET", url: "/setup/status", headers: H })).json().items.find((i: { id: string }) => i.id === "moodle");
    expect(m.state).toBe("connected");
    // A replayed link is refused.
    expect((await app.inject({ method: "POST", url: "/setup/moodle/finish", headers: H, payload: { url: link } })).statusCode).toBe(400);
  });

  it("turns on Tailscale sharing, saves the phone settings, then pairs the iPhone by QR", async () => {
    const st = { backend: "Running" as "none" | "NeedsLogin" | "Running", serving: false, calls: [] as string[][] };
    const { app, store } = setup({ ts: fakeTailscale(st) });
    const t = (await app.inject({ method: "POST", url: "/setup/tailscale/start", headers: H })).json();
    expect(t.kind).toBe("done");
    expect(st.calls.some((a) => a[0] === "serve" && a.includes("--bg") && a.includes("8787"))).toBe(true);
    expect(config.publicUrl).toBe("https://mac.tail123.ts.net");
    expect(config.tailscaleLogin).toBe("scott@example.com");
    expect(config.vapidPublicKey.length).toBeGreaterThan(40);
    const s = (await app.inject({ method: "GET", url: "/setup/status", headers: H })).json();
    expect(s.items.find((i: { id: string }) => i.id === "tailscale").state).toBe("connected");
    expect((await app.inject({ method: "GET", url: "/push/key", headers: H })).json().key).toBe(config.vapidPublicKey);
    const p = (await app.inject({ method: "POST", url: "/setup/phone/start", headers: H })).json();
    expect(p.kind).toBe("qr");
    expect(p.qr_svg).toMatch(/^<svg/);
    const code = new URL(p.pair_url).searchParams.get("pair")!;
    expect(p.pair_url.startsWith("https://mac.tail123.ts.net/app/?pair=")).toBe(true);
    // The Home Screen app starts at a link carrying the code.
    const man = await app.inject({ method: "GET", url: `/app/pair.webmanifest?pair=${code}` });
    expect(man.json().start_url).toBe(`/app/?pair=${code}`);
    const claim = await app.inject({ method: "POST", url: "/pair/claim", payload: { code, name: "iPhone" } });
    expect(claim.statusCode).toBe(200);
    const device = claim.json().token as string;
    expect((await app.inject({ method: "POST", url: "/pair/claim", payload: { code, name: "iPhone" } })).statusCode).toBe(403);
    // The phone can see what's connected but can't start or undo a connection.
    expect((await app.inject({ method: "GET", url: "/setup/status", headers: { authorization: `Bearer ${device}` } })).statusCode).toBe(200);
    expect((await app.inject({ method: "POST", url: "/setup/google/start", headers: { authorization: `Bearer ${device}` } })).statusCode).toBe(403);
    expect((await app.inject({ method: "POST", url: "/setup/google/disconnect", headers: { authorization: `Bearer ${device}` } })).statusCode).toBe(403);
    expect(store.phone.devices()).toHaveLength(1);
  });

  it("points to the Tailscale download or app when it isn't ready", async () => {
    const st = { backend: "none" as "none" | "NeedsLogin" | "Running", serving: false, calls: [] as string[][] };
    const { app } = setup({ ts: fakeTailscale(st) });
    expect((await app.inject({ method: "POST", url: "/setup/tailscale/start", headers: H })).json()).toMatchObject({ kind: "open_url", url: "https://tailscale.com/download/mac" });
    st.backend = "NeedsLogin";
    expect((await app.inject({ method: "POST", url: "/setup/tailscale/start", headers: H })).json()).toMatchObject({ kind: "native", native: "openApp", app: "Tailscale" });
  });
});
