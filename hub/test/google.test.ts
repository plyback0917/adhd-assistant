import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { openDb } from "../src/db.js";
import { GoogleAuth, GoogleReauthError } from "../src/connectors/google/auth.js";
import { extractBody, gmailConnector } from "../src/connectors/google/gmail.js";
import { calendarConnector } from "../src/connectors/google/calendar.js";
import { driveConnector } from "../src/connectors/google/drive.js";
import { Alerts } from "../src/sync/alerts.js";
import type { SyncContext } from "../src/connectors/types.js";

const b64 = (s: string) => Buffer.from(s).toString("base64url");
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

type Route = (url: URL, init?: RequestInit) => Response | undefined;
function fakeFetch(routes: Route[], calls: string[] = []): typeof fetch {
  return (async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    calls.push(`${init?.method ?? "GET"} ${url.pathname}${url.search}`);
    if (url.hostname === "oauth2.googleapis.com") {
      const p = new URLSearchParams(String(init?.body));
      if (p.get("refresh_token") === "dead") return json({ error: "invalid_grant", error_description: "Token has been expired or revoked." }, 400);
      return json({ access_token: "at", expires_in: 3600, refresh_token: p.get("grant_type") === "authorization_code" ? "rt" : undefined, scope: "x" });
    }
    for (const r of routes) {
      const res = r(url, init);
      if (res) return res;
    }
    return json({ error: "not found" }, 404);
  }) as typeof fetch;
}

function tmpToken(refresh = "rt") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-"));
  const p = path.join(dir, "google-token.json");
  fs.writeFileSync(p, JSON.stringify({ refresh_token: refresh, obtained_at: "x" }));
  return p;
}

function setup(routes: Route[], nowIso = "2026-12-13T16:00:00Z", refresh = "rt") {
  const store = openDb(":memory:");
  const calls: string[] = [];
  const auth = new GoogleAuth({ clientId: "id", clientSecret: "s", tokenPath: tmpToken(refresh), fetchImpl: fakeFetch(routes, calls) });
  const notes: string[] = [];
  const now = () => new Date(nowIso);
  const alerts = new Alerts(store, async (t) => void notes.push(t), () => "Europe/London", now);
  const ctx: SyncContext = { store, alerts, now, log: { info: () => {}, warn: () => {} } };
  return { store, auth, ctx, notes, calls };
}

const msg = (id: string, subject: string, extra: Record<string, unknown> = {}) => ({
  id,
  threadId: `t${id}`,
  labelIds: ["INBOX", "UNREAD"],
  snippet: subject,
  internalDate: String(Date.parse("2026-12-13T15:00:00Z")),
  payload: {
    mimeType: "multipart/alternative",
    headers: [
      { name: "From", value: "Airline <noreply@airline.example>" },
      { name: "To", value: "me@gmail.com" },
      { name: "Subject", value: subject },
    ],
    parts: [
      { mimeType: "text/plain", body: { data: b64(`Body of ${subject}`) } },
      { mimeType: "text/html", body: { data: b64("<p>html</p>") } },
    ],
  },
  ...extra,
});

describe("Google auth", () => {
  it("builds a PKCE consent URL with read-only scopes and saves the token at 0600", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-"));
    const tokenPath = path.join(dir, "t.json");
    const auth = new GoogleAuth({ clientId: "id", clientSecret: "s", tokenPath, fetchImpl: fakeFetch([]) });
    expect(auth.status()).toBe("missing");
    const u = new URL(auth.startUrl("http://127.0.0.1:8787/auth/google/callback"));
    expect(u.searchParams.get("code_challenge_method")).toBe("S256");
    expect(u.searchParams.get("scope")).toContain("gmail.readonly");
    expect(u.searchParams.get("scope")).not.toMatch(/gmail\.(send|modify)|auth\/drive /);
    await expect(auth.finish("wrong-state", "c")).rejects.toThrow(/expired/);
    await auth.finish(u.searchParams.get("state")!, "code");
    expect(fs.statSync(tokenPath).mode & 0o777).toBe(0o600);
    expect(auth.status()).toBe("connected");
  });

  it("flags reconnect when Google rejects the refresh token", async () => {
    const { auth } = setup([], undefined, "dead");
    await expect(auth.accessToken()).rejects.toBeInstanceOf(GoogleReauthError);
    expect(auth.status()).toBe("reauth");
  });
});

describe("Gmail sync", () => {
  it("backfills, alerts on the flight change once, and never duplicates on re-poll", async () => {
    let history: unknown = { historyId: "200" };
    const { store, auth, ctx, notes } = setup([
      (u) => (u.pathname.endsWith("/profile") ? json({ emailAddress: "me@gmail.com", historyId: "100" }) : undefined),
      (u) =>
        u.pathname.endsWith("/messages")
          ? json({ messages: [{ id: "1" }, { id: "2" }, { id: "3" }] })
          : undefined,
      (u) => (u.pathname.endsWith("/history") ? json(history) : undefined),
      (u) => {
        const m = u.pathname.match(/\/messages\/(\w+)$/);
        if (!m) return undefined;
        const subjects: Record<string, string> = {
          "1": "Important: your flight schedule has changed",
          "2": "Lunch tomorrow?",
          "3": "Huge sale",
          "4": "Security alert",
        };
        return json(msg(m[1], subjects[m[1]], m[1] === "3" ? { labelIds: ["INBOX", "CATEGORY_PROMOTIONS"] } : {}));
      },
    ]);
    const gmail = gmailConnector(auth, { intervalMs: 1, universityDomains: [] });
    expect(await gmail.poll(ctx)).toMatch(/backfill: 3 new/);
    await ctx.alerts.flush();
    expect(notes).toEqual(["Travel change: Important: your flight schedule has changed"]);
    expect(store.getState("gmail.historyId")).toBe("100");
    expect(store.itemsPendingTriage(10).map((i) => i.ext_id)).toEqual(["1", "2"]);

    history = { historyId: "300", history: [{ messagesAdded: [{ message: { id: "1" } }, { message: { id: "4" } }] }] };
    expect(await gmail.poll(ctx)).toMatch(/incremental: 1 new/);
    await ctx.alerts.flush();
    expect(notes).toHaveLength(2);
    expect(store.getState("gmail.historyId")).toBe("300");
    expect(store.listAlerts(false)).toHaveLength(2);
  });

  it("falls back to a backfill when the history id has expired", async () => {
    const { store, auth, ctx } = setup([
      (u) => (u.pathname.endsWith("/history") ? json({}, 404) : undefined),
      (u) => (u.pathname.endsWith("/profile") ? json({ emailAddress: "me@gmail.com", historyId: "900" }) : undefined),
      (u) => (u.pathname.endsWith("/messages") ? json({}) : undefined),
    ]);
    store.setState("gmail.historyId", "1");
    expect(await gmailConnector(auth, { intervalMs: 1, universityDomains: [] }).poll(ctx)).toMatch(/history expired/);
    expect(store.getState("gmail.historyId")).toBe("900");
  });

  it("stores old urgent mail without a notification", async () => {
    const { auth, ctx, notes, store } = setup(
      [
        (u) => (u.pathname.endsWith("/profile") ? json({ emailAddress: "me@gmail.com", historyId: "1" }) : undefined),
        (u) => (u.pathname.endsWith("/messages") ? json({ messages: [{ id: "9" }] }) : undefined),
        (u) => (u.pathname.endsWith("/messages/9") ? json(msg("9", "Security alert")) : undefined),
      ],
      "2026-12-20T16:00:00Z",
    );
    await gmailConnector(auth, { intervalMs: 1, universityDomains: [] }).poll(ctx);
    await ctx.alerts.flush();
    expect(notes).toEqual([]);
    expect(store.listAlerts(true)).toHaveLength(1);
  });

  it("prefers text/plain and strips html otherwise", () => {
    expect(extractBody({ mimeType: "text/html", body: { data: b64("<p>Hi<br>there</p><style>x{}</style>") } })).toBe("Hi\nthere");
  });
});

describe("Calendar sync", () => {
  it("is silent on first sight, then alerts once when tomorrow's event moves", async () => {
    let start = "2026-12-14T09:00:00Z";
    const { auth, ctx, notes, store } = setup([
      (u) => (u.pathname.endsWith("/calendarList") ? json({ items: [{ id: "primary", summary: "Me" }] }) : undefined),
      (u) =>
        u.pathname.endsWith("/events")
          ? json({
              items: [
                { id: "e1", summary: "Flight to Seoul", start: { dateTime: start }, end: { dateTime: "2026-12-14T21:00:00Z" } },
                { id: "e2", summary: "Holiday", start: { date: "2026-12-25" }, end: { date: "2026-12-26" } },
              ],
            })
          : undefined,
    ]);
    const cal = calendarConnector(auth, { intervalMs: 1, timezone: () => "Europe/London" });
    await cal.poll(ctx);
    await cal.poll(ctx);
    expect(store.listAlerts(false)).toHaveLength(0);
    start = "2026-12-14T11:30:00Z";
    await cal.poll(ctx);
    await cal.poll(ctx);
    await ctx.alerts.flush();
    expect(notes).toEqual(["Moved: Flight to Seoul is now Mon 14 Dec, 11:30am"]);
    expect(store.eventsBetween("2026-12-13T00:00:00Z", "2026-12-15T00:00:00Z").map((e) => e.title)).toEqual(["Flight to Seoul"]);
  });
});

describe("Drive sync", () => {
  it("stores recent file metadata", async () => {
    const { auth, ctx, store } = setup([
      (u) =>
        u.searchParams.get("q") === "trashed = false"
          ? json({
              files: [
                { id: "f1", name: "ECS essay draft", modifiedByMeTime: "2026-12-12T10:00:00Z" },
                { id: "f0", name: "Old file", modifiedByMeTime: "2026-10-01T10:00:00Z" },
              ],
            })
          : u.pathname.endsWith("/files")
            ? json({ files: [{ id: "f2", name: "Group slides", sharedWithMeTime: "2026-12-13T10:00:00Z", sharingUser: { displayName: "Sam" } }] })
            : undefined,
    ]);
    expect(await driveConnector(auth, { intervalMs: 1 }).poll(ctx)).toBe("2 recent file(s)");
    expect(store.recentFiles().map((f) => [f.title, f.status, f.sender])).toEqual([
      ["Group slides", "shared", "Sam"],
      ["ECS essay draft", "edited", null],
    ]);
  });
});
