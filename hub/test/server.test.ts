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
});
