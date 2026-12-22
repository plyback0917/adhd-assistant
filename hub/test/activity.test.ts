import { describe, expect, it } from "vitest";
import { openDb } from "../src/db.js";
import { dayBounds, localToUtc } from "../src/tz.js";
import { categorise } from "../src/activity/categories.js";
import { buildTimeline, summarise, summaryLines } from "../src/activity/timeline.js";
import { soundsLikeCommitment } from "../src/activity/speech.js";
import { ActivityStore } from "../src/activity/store.js";

const NOW = new Date("2026-12-17T15:00:00Z");
const span = (kind: string, app: string | null, title: string | null, s: string, e: string, url?: string) => ({
  kind: kind as "active",
  app,
  title,
  url: url ?? null,
  started_at: s,
  ended_at: e,
});

describe("time zones", () => {
  it("gives 24h days normally and 23h/25h days at the clock change", () => {
    const len = (d: string) => {
      const [a, b] = dayBounds(d, "Europe/London");
      return (Date.parse(b) - Date.parse(a)) / 3600_000;
    };
    expect(dayBounds("2026-12-17", "Europe/London")).toEqual(["2026-12-17T00:00:00.000Z", "2026-12-18T00:00:00.000Z"]);
    expect(len("2026-03-29")).toBe(23);
    expect(len("2026-10-25")).toBe(25);
    expect(dayBounds("2026-12-17", "Asia/Seoul")[0]).toBe("2026-12-16T15:00:00.000Z");
    expect(localToUtc("2026-07-01", 7, 0, "Europe/London").toISOString()).toBe("2026-07-01T06:00:00.000Z");
  });
});

describe("activity sessions", () => {
  it("merges a re-sent open span instead of duplicating it", () => {
    const store = openDb(":memory:");
    const a = store.activity;
    a.addSpans("mac", [span("active", "Word", "ECS essay.docx", "2026-12-17T14:00:00Z", "2026-12-17T14:00:30Z")], NOW);
    a.addSpans("mac", [span("active", "Word", "ECS essay.docx", "2026-12-17T14:00:00Z", "2026-12-17T14:05:00Z")], NOW);
    a.addSpans("mac", [span("active", "Word", "ECS essay.docx", "2026-12-17T14:05:05Z", "2026-12-17T14:10:00Z")], NOW);
    const rows = a.sessionsBetween("2026-12-17T00:00:00Z", "2026-12-18T00:00:00Z");
    expect(rows).toHaveLength(1);
    expect(rows[0].ended_at).toBe("2026-12-17T14:10:00.000Z");
  });

  it("starts a new session on a new title or after a gap, clamps overlaps and drops bad spans", () => {
    const a = openDb(":memory:").activity;
    a.addSpans(
      "mac",
      [
        span("active", "Word", "A", "2026-12-17T14:00:00Z", "2026-12-17T14:05:00Z"),
        span("active", "Word", "B", "2026-12-17T14:04:00Z", "2026-12-17T14:08:00Z"),
        span("active", "Word", "B", "2026-12-17T14:09:00Z", "2026-12-17T14:10:00Z"),
        span("active", "Word", "C", "2026-12-17T14:20:00Z", "2026-12-17T14:10:00Z"),
        span("active", "Word", "D", "2026-12-18T14:20:00Z", "2026-12-18T14:30:00Z"),
      ],
      NOW,
    );
    const rows = a.sessionsBetween("2026-12-17T00:00:00Z", "2026-12-19T00:00:00Z");
    expect(rows.map((r) => r.title)).toEqual(["A", "B", "B"]);
    expect(rows[1].started_at).toBe("2026-12-17T14:05:00.000Z");
  });

  it("normalises offsets to UTC and strips query strings", () => {
    const a = openDb(":memory:").activity;
    a.addSpans("mac", [span("active", "Chrome", "Search", "2026-12-17T23:00:00+09:00", "2026-12-17T23:01:00+09:00", "https://www.google.com/search?q=secret#x")], NOW);
    const [row] = a.sessionsBetween("2026-12-17T00:00:00Z", "2026-12-18T00:00:00Z");
    expect(row.started_at).toBe("2026-12-17T14:00:00.000Z");
    expect(row.url).toBe("https://www.google.com/search");
    expect(row.domain).toBe("google.com");
  });

  it("stores excluded apps, words and sites as private with nothing identifying", () => {
    const a = new ActivityStore(openDb(":memory:").db, () => ({ apps: ["1Password"], windowWords: ["Incognito"], domains: ["monzo.com"] }));
    a.addSpans(
      "mac",
      [
        span("active", "1Password", "Vault", "2026-12-17T14:00:00Z", "2026-12-17T14:01:00Z"),
        span("active", "Chrome", "New Incognito Tab", "2026-12-17T14:01:00Z", "2026-12-17T14:02:00Z"),
        span("active", "Chrome", "Account", "2026-12-17T14:02:00Z", "2026-12-17T14:03:00Z", "https://app.monzo.com/x"),
      ],
      NOW,
    );
    const rows = a.sessionsBetween("2026-12-17T00:00:00Z", "2026-12-18T00:00:00Z");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: "private", app: null, title: null, url: null, domain: null });
  });

  it("fills in the website on a browser session from history", () => {
    const a = openDb(":memory:").activity;
    a.addSpans("mac", [span("active", "Google Chrome", "Lecture 9 - YouTube", "2026-12-17T14:00:00Z", "2026-12-17T14:20:00Z")], NOW);
    expect(a.addVisits("chrome", [{ url: "https://www.youtube.com/watch?v=abc", title: "Lecture 9 - YouTube", visited_at: "2026-12-17T14:00:05Z" }])).toBe(1);
    expect(a.addVisits("chrome", [{ url: "https://www.youtube.com/watch?v=abc", title: "Lecture 9 - YouTube", visited_at: "2026-12-17T14:00:05Z" }])).toBe(0);
    expect(a.sessionsBetween("2026-12-17T00:00:00Z", "2026-12-18T00:00:00Z")[0].domain).toBe("youtube.com");
  });
});

describe("categories", () => {
  it("uses Scott's rules first, then sites, apps and title words", () => {
    expect(categorise({ domain: "youtube.com" })).toBe("video");
    expect(categorise({ domain: "qmplus.qmul.ac.uk" })).toBe("study");
    expect(categorise({ domain: "elearning.kcl.ac.uk" }, [], ["kcl.ac.uk"])).toBe("study");
    expect(categorise({ app: "Microsoft Word" })).toBe("study");
    expect(categorise({ app: "Google Chrome", title: "Funny cats - YouTube" })).toBe("video");
    expect(categorise({ domain: "bbc.co.uk", url: "https://bbc.co.uk/news/uk" })).toBe("news");
    expect(categorise({ domain: "youtube.com", title: "ECS Lecture 9" }, [{ match: "title", pattern: "lecture", category: "study" }])).toBe(
      "study",
    );
    expect(categorise({ app: "Something" })).toBe("other");
  });
});

describe("timeline and summary", () => {
  const day = "2026-12-17";
  const [from, to] = dayBounds(day, "Europe/London");

  it("clips at midnight, marks gaps as untracked and adds up focus and distraction", () => {
    const a = openDb(":memory:").activity;
    a.addSpans(
      "mac",
      [
        span("active", "Safari", "Late", "2026-12-16T23:50:00Z", "2026-12-17T00:40:00Z", "https://reddit.com/r/x"),
        span("active", "Microsoft Word", "ECS essay", "2026-12-17T10:00:00Z", "2026-12-17T10:30:00Z"),
        span("active", "Messages", "Sam", "2026-12-17T10:30:00Z", "2026-12-17T10:31:00Z"),
        span("active", "Microsoft Word", "ECS essay", "2026-12-17T10:31:00Z", "2026-12-17T11:00:00Z"),
        span("idle", "Google Chrome", "Film", "2026-12-17T20:00:00Z", "2026-12-17T21:00:00Z", "https://www.netflix.com/watch/1"),
      ],
      new Date("2026-12-17T22:00:00Z"),
    );
    const tl = buildTimeline(a.sessionsBetween(from, to), from, to, [], [], "2026-12-17T22:00:00Z");
    expect(tl[0]).toMatchObject({ domain: "reddit.com", started_at: "2026-12-17T00:00:00.000Z", seconds: 2400 });
    expect(tl[1].kind).toBe("untracked");
    expect(tl.at(-1)!.kind).toBe("untracked");
    const s = summarise(tl, day, "Europe/London");
    expect(s.focus_s).toBe(59 * 60);
    expect(s.distraction_s).toBe(40 * 60 + 60 * 60); // reddit + watching Netflix
    expect(s.longest_focus?.minutes).toBe(60);
    expect(s.context_switches).toBe(4);
    expect(s.late_night_s).toBe(10 * 60);
    expect(summaryLines(s)[0]).toMatch(/^Screen 2h 40m: video 1h 00m, study 59m, social 40m/);
  });
});

describe("speech", () => {
  it("spots commitments said out loud, in English and Korean", () => {
    expect(soundsLikeCommitment("ugh I need to email Dr Patel about the extension")).toBe(true);
    expect(soundsLikeCommitment("don't forget the library book")).toBe(true);
    expect(soundsLikeCommitment("내일까지 과제 내야 돼")).toBe(true);
    expect(soundsLikeCommitment("haha that's so funny")).toBe(false);
  });
});

describe("retention", () => {
  it("prunes raw text after the raw window and the timeline after the day limit, keeping tasks", () => {
    const store = openDb(":memory:");
    store.addEvent({ source: "mac.screen", occurred_at: "2026-12-10T10:00:00Z", text: "old" });
    store.db.prepare(`UPDATE events SET created_at='2026-12-10T10:00:00.000Z'`).run();
    store.activity.addSpeech("mac", { text: "old", occurred_at: "2026-12-10T10:00:00Z" });
    store.activity.addSpans("mac", [span("active", "Word", "x", "2026-11-01T10:00:00Z", "2026-11-01T10:10:00Z")], new Date("2026-11-01T11:00:00Z"));
    store.activity.addSpans("mac", [span("active", "Word", "y", "2026-12-16T10:00:00Z", "2026-12-16T10:10:00Z")], NOW);
    store.upsertTask({ title: "Keep me", due_at: null, source: "x", source_ref: "k" });
    const out = store.activity.prune(NOW, 48, 30);
    expect(out).toMatchObject({ events: 1, speech: 1, sessions: 1 });
    expect(store.activity.sessionsBetween("2026-01-01T00:00:00Z", "2027-01-01T00:00:00Z")).toHaveLength(1);
    expect(store.openTasks()).toHaveLength(1);
  });
});
