import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";

process.env.HUB_TOKEN = "test-token";
process.env.MOODLE_URL = "https://qmplus.example.ac.uk";
let buildServer: typeof import("../src/server.js").buildServer;
let openDb: typeof import("../src/db.js").openDb;
let MoodleToken: typeof import("../src/sites/moodle/token.js").MoodleToken;
let noNotifier: typeof import("../src/sync/alerts.js").noNotifier;

beforeAll(async () => {
  ({ buildServer } = await import("../src/server.js"));
  ({ openDb } = await import("../src/db.js"));
  ({ MoodleToken } = await import("../src/sites/moodle/token.js"));
  ({ noNotifier } = await import("../src/sync/alerts.js"));
});

describe("QMplus connect routes", () => {
  it("lets a QMplus page on this Mac hand over the app link, and stores the token", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "moodle-"));
    const token = new MoodleToken("https://qmplus.example.ac.uk", path.join(dir, "t.json"));
    const siteFetch = (async () => Response.json({ userid: 42, fullname: "Scott", functions: [] })) as unknown as typeof fetch;
    const { app } = buildServer(openDb(":memory:"), undefined, { moodleToken: token, siteFetch, notifier: noNotifier, bootstrapJobs: [] });
    const origin = "https://qmplus.example.ac.uk";
    const pre = await app.inject({ method: "OPTIONS", url: "/sites/moodle/token", headers: { origin, "access-control-request-private-network": "true" } });
    expect(pre.statusCode).toBe(204);
    expect(pre.headers["access-control-allow-private-network"]).toBe("true");
    const other = await app.inject({ method: "GET", url: "/sites/moodle/connect", headers: { origin: "https://evil.example" } });
    expect(other.headers["access-control-allow-origin"]).toBeUndefined();
    const c = await app.inject({ method: "GET", url: "/sites/moodle/connect", headers: { origin } });
    const passport = new URL(c.json().launch_url).searchParams.get("passport")!;
    const sig = crypto.createHash("md5").update(origin + passport).digest("hex");
    const link = `moodlemobile://token=${Buffer.from(`${sig}:::abcdefabcdef1234567890:::priv`).toString("base64")}`;
    const r = await app.inject({ method: "POST", url: "/sites/moodle/token", headers: { origin, "content-type": "text/plain" }, payload: JSON.stringify({ url: link }) });
    expect(r.json()).toMatchObject({ connected: true });
    expect(token.read()?.token).toBe("abcdefabcdef1234567890");
    expect(JSON.stringify(token.read())).not.toContain("priv");
    // Second route: a top-level page visit, then a plain form post from the QMplus page.
    const start = await app.inject({ method: "GET", url: "/sites/moodle/start" });
    expect(start.statusCode).toBe(302);
    const loc = new URL(start.headers.location as string);
    expect(loc.searchParams.get("confirmed")).toBe("1");
    const p2 = loc.searchParams.get("passport")!;
    const sig2 = crypto.createHash("md5").update(origin + p2).digest("hex");
    const link2 = `moodlemobile://token=${Buffer.from(`${sig2}:::abcdefabcdef1234567891`).toString("base64")}`;
    const form = await app.inject({
      method: "POST",
      url: "/sites/moodle/token",
      headers: { origin, "content-type": "application/x-www-form-urlencoded" },
      payload: new URLSearchParams({ url: link2 }).toString(),
    });
    expect(form.body).toContain("QMplus connected");
    expect(token.read()?.token).toBe("abcdefabcdef1234567891");
    // Status needs the hub token and never shows the QMplus token.
    expect((await app.inject({ method: "GET", url: "/sites/status" })).statusCode).toBe(401);
    const st = await app.inject({ method: "GET", url: "/sites/status", headers: { authorization: "Bearer test-token" } });
    expect(st.body).not.toContain("abcdefabcdef");
    await app.close();
  });
});
