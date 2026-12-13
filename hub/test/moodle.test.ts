import fs from "node:fs";
import { describe, expect, it } from "vitest";
import { parseMoodleIcal, syncMoodle } from "../src/connectors/moodle.js";
import { openDb } from "../src/db.js";

const ics = fs.readFileSync(new URL("./fixtures/qmplus.ics", import.meta.url), "utf8");

describe("QMplus calendar", () => {
  it("parses deadlines in date order with course and clean titles", () => {
    const d = parseMoodleIcal(ics);
    expect(d.map((x) => [x.course, x.title, x.due_at])).toEqual([
      ["MTH402", "Week 10 quiz", "2026-12-15T09:00:00.000Z"],
      ["ECS501", "ECS essay", "2026-12-18T17:00:00.000Z"],
    ]);
    expect(d[1].description).toContain("2,000 word essay");
    expect(d[0].description).toBeNull();
  });

  it("syncs into tasks without duplicating on re-sync", async () => {
    const store = openDb(":memory:");
    const fakeFetch = (async () => new Response(ics)) as typeof fetch;
    expect(await syncMoodle(store, "https://example.test/cal.ics", fakeFetch)).toBe(2);
    await syncMoodle(store, "https://example.test/cal.ics", fakeFetch);
    const tasks = store.openTasks();
    expect(tasks.map((t) => t.title)).toEqual(["MTH402: Week 10 quiz", "ECS501: ECS essay"]);
  });

  it("reports a failed fetch", async () => {
    const store = openDb(":memory:");
    const failing = (async () => new Response("nope", { status: 403 })) as typeof fetch;
    await expect(syncMoodle(store, "https://example.test/cal.ics", failing)).rejects.toThrow("HTTP 403");
  });
});
