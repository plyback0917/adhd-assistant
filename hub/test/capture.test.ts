import { beforeAll, describe, expect, it } from "vitest";
import type Anthropic from "@anthropic-ai/sdk";

process.env.HUB_TOKEN = "test-token";
process.env.PHONE_TOKEN = "phone-token";
process.env.TZ_NAME = "Europe/London";
let buildServer: typeof import("../src/server.js").buildServer;
let anthropicLlm: typeof import("../src/agent/llm.js").anthropicLlm;
let openDb: typeof import("../src/db.js").openDb;

beforeAll(async () => {
  ({ buildServer } = await import("../src/server.js"));
  ({ openDb } = await import("../src/db.js"));
  ({ anthropicLlm } = await import("../src/agent/llm.js"));
});

const fakeClient = {
  messages: { parse: async () => ({ stop_reason: "end_turn", parsed_output: { category: "noise", reason: "-", tasks: [] } }) },
} as unknown as Anthropic;

function make(startIso = "2026-12-17T15:00:00Z") {
  let now = new Date(startIso);
  const notes: string[] = [];
  const server = buildServer(openDb(":memory:"), anthropicLlm(fakeClient, "t", "p"), {
    now: () => now,
    notifier: async (t) => void notes.push(t),
  });
  const call = (method: string, url: string, payload?: unknown, token = "test-token") =>
    server.app.inject({ method: method as "GET", url, payload: payload as object, headers: { authorization: `Bearer ${token}` } });
  return { ...server, call, notes, setNow: (iso: string) => (now = new Date(iso)) };
}

const spans = (title: string, s: string, e: string) => ({
  device: "mac",
  spans: [{ kind: "active", app: "Microsoft Word", title, started_at: s, ended_at: e }],
});

describe("pause", () => {
  it("stores nothing anywhere while paused, and resumes", async () => {
    const { call, store } = make();
    expect((await call("POST", "/capture/pause", { minutes: 15 })).json()).toMatchObject({ recording: false });
    expect((await call("POST", "/activity/spans", spans("x", "2026-12-17T14:59:00Z", "2026-12-17T15:00:00Z"))).json()).toEqual({
      stored: 0,
      paused: true,
    });
    await call("POST", "/events", [{ source: "mac.screen", occurred_at: "2026-12-17T15:00:00Z", text: "hello" }]);
    await call("POST", "/activity/speech", { utterances: [{ text: "I need to email Sam", is_me: true, occurred_at: "2026-12-17T15:00:00Z" }] });
    await call("POST", "/phone/events", { type: "arrive", value: "library" });
    expect(store.recentEvents("2026-01-01T00:00:00Z")).toHaveLength(0);
    expect(store.activity.speechBetween("2026-01-01T00:00:00Z", "2027-01-01T00:00:00Z")).toHaveLength(0);
    await call("POST", "/capture/resume");
    expect((await call("POST", "/activity/spans", spans("x", "2026-12-17T15:00:00Z", "2026-12-17T15:00:30Z"))).json()).toMatchObject({
      stored: 1,
    });
  });

  it("drops anything timestamped inside an earlier pause", async () => {
    const { call, store, setNow } = make();
    await call("POST", "/capture/pause", { minutes: 10 });
    setNow("2026-12-17T15:20:00Z");
    await call("POST", "/activity/spans", spans("during", "2026-12-17T15:02:00Z", "2026-12-17T15:05:00Z"));
    await call("POST", "/activity/spans", spans("after", "2026-12-17T15:15:00Z", "2026-12-17T15:16:00Z"));
    expect(store.activity.sessionsBetween("2026-12-17T00:00:00Z", "2026-12-18T00:00:00Z").filter((s) => s.device === "mac").map((s) => s.title)).toEqual([
      "after",
    ]);
  });

  it("pauses until 7am tomorrow, local time", async () => {
    const { call } = make("2026-12-17T23:30:00Z");
    expect((await call("POST", "/capture/pause", { until: "tomorrow" })).json().paused_until).toBe("2026-12-18T07:00:00.000Z");
    const late = make("2026-12-18T01:30:00Z");
    expect((await late.call("POST", "/capture/pause", { until: "tomorrow" })).json().paused_until).toBe("2026-12-18T07:00:00.000Z");
  });
});

describe("speech", () => {
  it("keeps only Scott's own voice", async () => {
    const { call, store } = make();
    const res = await call("POST", "/activity/speech", {
      utterances: [
        { id: "1", text: "right, the intro needs a hook", is_me: true, occurred_at: "2026-12-17T14:59:00Z" },
        { id: "2", text: "my friend's private story", speaker: "speaker 4", is_me: false, occurred_at: "2026-12-17T14:59:10Z" },
      ],
    });
    expect(res.json()).toMatchObject({ stored: 1 });
    expect(store.activity.speechBetween("2026-01-01T00:00:00Z", "2027-01-01T00:00:00Z").map((s) => s.text)).toEqual([
      "right, the intro needs a hook",
    ]);
  });
});

describe("forgetting", () => {
  it("deletes one day and the last few minutes on request", async () => {
    const { call, store } = make();
    await call("POST", "/activity/spans", spans("yesterday", "2026-12-16T10:00:00Z", "2026-12-16T10:30:00Z"));
    await call("POST", "/activity/spans", spans("today", "2026-12-17T10:00:00Z", "2026-12-17T10:30:00Z"));
    await call("POST", "/activity/spans", spans("just now", "2026-12-17T14:55:00Z", "2026-12-17T15:00:00Z"));
    expect((await call("DELETE", "/activity?minutes=10")).json().deleted.sessions).toBe(1);
    expect((await call("DELETE", "/activity?date=2026-12-16")).json().deleted.sessions).toBe(1);
    expect(store.activity.sessionsBetween("2026-01-01T00:00:00Z", "2027-01-01T00:00:00Z").map((s) => s.title)).toEqual(["today"]);
    expect((await call("DELETE", "/activity")).statusCode).toBe(400);
  });
});

describe("phone", () => {
  it("can report and pause but never read", async () => {
    const { call, store } = make();
    store.activity.setPlace("library", 51.5246, -0.0405, 150);
    expect((await call("POST", "/phone/events", { type: "app_open", value: "Instagram" }, "phone-token")).statusCode).toBe(200);
    expect(
      (await call("POST", "/location", { lat: 51.5247, lon: -0.0406 }, "phone-token")).json(),
    ).toMatchObject({ place: "library" });
    expect((await call("POST", "/capture/pause", { minutes: 5 }, "phone-token")).statusCode).toBe(200);
    expect((await call("GET", "/activity/timeline", undefined, "phone-token")).statusCode).toBe(401);
    expect((await call("GET", "/tasks", undefined, "phone-token")).statusCode).toBe(401);
  });

  it("turns app open and close into one phone session", async () => {
    const { call, store } = make();
    await call("POST", "/phone/events", { type: "app_open", value: "TikTok", at: "2026-12-17T14:40:00Z" });
    await call("POST", "/phone/events", { type: "app_close", value: "TikTok", at: "2026-12-17T14:52:00Z" });
    const rows = store.activity.sessionsBetween("2026-12-17T00:00:00Z", "2026-12-18T00:00:00Z").filter((s) => s.device === "iphone");
    expect(rows).toHaveLength(1);
    expect(rows[0].ended_at).toBe("2026-12-17T14:52:00.000Z");
  });

  it("refuses Google sign-in pages that came through a proxy", async () => {
    const { app } = make();
    const res = await app.inject({ method: "GET", url: "/auth/google/start", headers: { "x-forwarded-for": "100.64.0.2" } });
    expect(res.statusCode).toBe(403);
  });
});

describe("reading it back", () => {
  it("serves the timeline, summary and evening text", async () => {
    const { call } = make();
    await call("POST", "/activity/spans", spans("ECS essay", "2026-12-17T10:00:00Z", "2026-12-17T11:00:00Z"));
    const tl = (await call("GET", "/activity/timeline?date=2026-12-17")).json();
    expect(tl.sessions.find((s: { kind: string }) => s.kind === "active")).toMatchObject({ app: "Microsoft Word", category: "study", seconds: 3600 });
    const sum = (await call("GET", "/activity/summary?date=2026-12-17")).json();
    expect(sum).toMatchObject({ focus_s: 3600, longest_focus: { minutes: 60 } });
    expect((await call("GET", "/activity/daily?date=2026-12-17")).json().title).toBe("Today: 1h 00m on screen, 1h 00m focused");
  });
});
