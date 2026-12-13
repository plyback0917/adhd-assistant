import { beforeAll, describe, expect, it } from "vitest";
import type Anthropic from "@anthropic-ai/sdk";

process.env.HUB_TOKEN = "test-token";
let buildServer: typeof import("../src/server.js").buildServer;
let anthropicLlm: typeof import("../src/agent/llm.js").anthropicLlm;
let openDb: typeof import("../src/db.js").openDb;

beforeAll(async () => {
  ({ buildServer } = await import("../src/server.js"));
  ({ openDb } = await import("../src/db.js"));
  ({ anthropicLlm } = await import("../src/agent/llm.js"));
});

// A stand-in for the Anthropic client so tests never call the API.
const fakeClient = {
  messages: {
    parse: async () => ({
      stop_reason: "end_turn",
      parsed_output: {
        category: "needs_you_today",
        reason: "Sam asks for the slides tonight.",
        tasks: [{ title: "Send Sam the Week 9 slides", due_at: "2026-12-13T20:00:00Z", evidence: "can you send the slides tonight?" }],
      },
    }),
  },
} as unknown as Anthropic;

describe("hub API", () => {
  it("rejects requests without the token", async () => {
    const { app } = buildServer(openDb(":memory:"), anthropicLlm(fakeClient, "t", "p"));
    const res = await app.inject({ method: "GET", url: "/tasks" });
    expect(res.statusCode).toBe(401);
    expect((await app.inject({ method: "GET", url: "/health" })).statusCode).toBe(200);
  });

  it("stores events and turns triaged commitments into tasks", async () => {
    const { app, store } = buildServer(openDb(":memory:"), anthropicLlm(fakeClient, "t", "p"));
    const res = await app.inject({
      method: "POST",
      url: "/events",
      headers: { authorization: "Bearer test-token" },
      payload: [{ source: "mac.messages", occurred_at: "2026-12-13T14:12:00Z", app: "Messages", text: "Sam: can you send the slides tonight?" }],
    });
    expect(res.json()).toEqual({ stored: 1 });
    await new Promise((r) => setTimeout(r, 20));
    expect(store.openTasks().map((t) => t.title)).toEqual(["Send Sam the Week 9 slides"]);
  });

  it("validates event bodies", async () => {
    const { app } = buildServer(openDb(":memory:"), anthropicLlm(fakeClient, "t", "p"));
    const res = await app.inject({
      method: "POST",
      url: "/events",
      headers: { authorization: "Bearer test-token" },
      payload: [{ source: "x", occurred_at: "not a date", text: "" }],
    });
    expect(res.statusCode).toBe(400);
  });

  it("lists and dismisses alerts", async () => {
    const { app, store } = buildServer(openDb(":memory:"), anthropicLlm(fakeClient, "t", "p"), { notifier: async () => {} });
    store.addAlert({ kind: "travel", severity: "high", title: "Flight changed", dedupe_key: "k" });
    const h = { authorization: "Bearer test-token" };
    const list = (await app.inject({ method: "GET", url: "/alerts?unseen=1", headers: h })).json();
    expect(list.map((a: { title: string }) => a.title)).toEqual(["Flight changed"]);
    await app.inject({ method: "POST", url: `/alerts/${list[0].id}/seen`, headers: h });
    expect((await app.inject({ method: "GET", url: "/alerts?unseen=1", headers: h })).json()).toEqual([]);
  });

  it("serves Google sign-in only to this Mac", async () => {
    const { app } = buildServer(openDb(":memory:"), anthropicLlm(fakeClient, "t", "p"));
    const remote = await app.inject({ method: "GET", url: "/auth/google/start", remoteAddress: "10.0.0.5" });
    expect(remote.statusCode).toBe(403);
    const local = await app.inject({ method: "GET", url: "/auth/google/start" });
    expect(local.statusCode).toBe(400); // no client id configured in tests
    expect((await app.inject({ method: "GET", url: "/health" })).json()).toEqual({ ok: true, google: "unconfigured" });
  });
});
