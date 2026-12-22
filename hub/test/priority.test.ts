import { describe, expect, it } from "vitest";
import type { Task } from "../src/db.js";
import { admit } from "../src/tasks/intake.js";
import { isCredentialTask, noiseKind, redactCodes, scamScore } from "../src/tasks/noise.js";
import { rank, shortTitle } from "../src/priority/index.js";
import { buildBriefing } from "../src/priority/briefing.js";
// @ts-expect-error plain JS module (the web app has no build step)
import { renderList } from "../web/screens/todo.js";

const NOW = new Date("2026-12-22T09:00:00Z");
const TZ = "Europe/London";
let n = 0;
const task = (title: string, due: string | null, source = "moodle", notes = ""): Task =>
  ({ id: ++n, title, due_at: due, source, source_ref: `r${n}`, status: "open", notes, url: null, created_at: NOW.toISOString(), updated_at: NOW.toISOString(), details: null }) as Task;

describe("intake gate", () => {
  it("drops chat messages that were already old when read", () => {
    const a = admit({ title: "Go play basketball with Tommy", notes: "wondering if you wanna go at 4ish", due_at: "2026-12-22T16:00:00Z", source: "imessage", said_at: "2024-06-12T18:39:23Z" }, NOW);
    expect(a).toMatchObject({ ok: false, reason: "old_source" });
    expect(admit({ title: "Send Sam the slides", notes: "can you send them tonight", due_at: null, source: "whatsapp", said_at: "2026-12-22T08:00:00Z" }, NOW).ok).toBe(true);
  });

  it("an old mail still counts when it names a date that is ahead", () => {
    const a = admit({ title: "Apply to Moog", notes: "Deadline January 4th, 2027", due_at: "2027-01-04T00:00:00Z", source: "gmail", said_at: "2026-11-20T10:00:00Z" }, NOW);
    expect(a.ok).toBe(true);
  });

  it("drops scam texts, receipts, deliveries, statements and codes, but not payment problems", () => {
    expect(scamScore("USPS: Please confirm your address in the link within 12 hours. https://royalcom.link/update", "jerezsank@hotmail.com")).toBeGreaterThanOrEqual(3);
    expect(admit({ title: "Confirm address via link", notes: "USPS: confirm your address https://royalcom.link/update within 12 hours", due_at: null, source: "imessage", sender: "jerezsank@hotmail.com", said_at: NOW.toISOString() }, NOW)).toMatchObject({ ok: false, reason: "scam" });
    expect(noiseKind("Your order's in the kitchen 🎉")).toBe("delivery");
    expect(noiseKind("Your parcel has been delivered to your Safeplace")).toBe("delivery");
    expect(noiseKind("[한국투자증권] 2026년 11월 월간 거래내역입니다")).toBe("statement");
    expect(noiseKind("[GitHub] Sudo email verification code")).toBe("passcode");
    expect(noiseKind("Payment failed: update your card")).toBeNull();
    expect(noiseKind("The link will expire 72 hours after receipt of this message.")).toBeNull();
    expect(isCredentialTask("Enter temporary PIN 692808635 when prompted")).toBe(true);
    expect(redactCodes("Use code 123456 to sign in")).toBe("Use code •••• to sign in");
  });
});

describe("priority", () => {
  const lab = task("EMS515U 2026/27: SEQ001 - CWK - Python-based individual laboratory report (40%) - Due 11 Dec", "2026-12-11T23:59:00Z");
  const servo = task("EMS512U Servo drive circuit (40%)", "2026-12-23T23:59:00Z");
  const quiz = task("ECS533U mySkills Task 3 (3%)", "2026-12-20T10:00:00Z");
  const siemens = task("Create Arctic Shores profile and complete Siemens assessment", "2026-12-18T16:00:00Z", "gmail");
  const moog = task("Apply: Design Engineering Internship at Moog", "2027-01-04T00:00:00Z", "gmail");
  const screen = task("Review LiDAR scanner 3d file", null, "mac.screen");
  const ranked = rank([lab, servo, quiz, siemens, moog, screen], { now: NOW, tz: TZ });
  const by = (id: number) => ranked.find((r) => r.id === id)!;

  it("puts the heavy piece due tomorrow first, with a reason", () => {
    expect(ranked[0].id).toBe(servo.id);
    expect(by(servo.id).tier).toBe("now");
    expect(by(servo.id).why).toBe("Due tomorrow 23:59 · 40% of EMS512U");
  });

  it("keeps late heavy coursework above late small work, and says a late hand-in may count", () => {
    expect(by(lab.id).score).toBeGreaterThan(by(quiz.id).score);
    expect(by(lab.id).why).toContain("a late hand-in may still count");
    expect(by(lab.id).title_short).toBe("Python-based individual laboratory report");
  });

  it("a closed assessment window is never 'now': it goes quiet and asks if it still matters", () => {
    expect(by(siemens.id).tier).toBe("quiet");
    expect(by(siemens.id).why).toMatch(/^Closed .* still relevant\?$/);
  });

  it("an undated screen capture sits low; far deadlines wait", () => {
    expect(["later", "week"]).toContain(by(screen.id).tier);
    expect(by(moog.id).tier).toBe("week");
    expect(shortTitle("Apply: Design Engineering Internship at Moog")).toBe("Apply for Design Engineering Internship at Moog");
  });

  it("is deterministic", () => {
    expect(rank([lab, servo, quiz, siemens, moog, screen], { now: NOW, tz: TZ })).toEqual(ranked);
  });

  it("the briefing names the one thing and why, and never counts what's left", () => {
    const b = buildBriefing({ now: NOW, tz: TZ, name: "Scott", nowOn: null, next: { title: "Robotics lab", starts_at: "2026-12-22T14:00:00Z" }, transition: null, ranked, tidied: false });
    expect(b.greeting).toBe("Good morning, Scott.");
    expect(b.lines).toHaveLength(3);
    expect(b.lines[0]).toBe("Robotics lab at 14:00.");
    expect(b.lines[1]).toBe("First priority: the EMS512U Servo drive circuit. It's worth 40% and due tomorrow 23:59.");
    // Digits only in times, dates and percentages.
    for (const l of b.lines) expect(l.replace(/\d{1,2}:\d{2}|\d{1,2} [A-Z][a-z]{2}|\d+%|[A-Z]{3}\d{3}[A-Z]?/g, "")).not.toMatch(/\d/);
  });

  it("the list renders tiers with headings, accessible buttons, no counts and no filled buttons", () => {
    const groups = { now: [], today: [], week: [], later: [], quiet: [] } as Record<string, typeof ranked>;
    for (const r of ranked) groups[r.tier].push(r);
    const html = renderList({ ...groups, tidied: [{ id: 99, title: "Pick up order", why: "from 2025-07-21, too old to act on" }] });
    expect(html.indexOf('id="tier-now"')).toBeLessThan(html.indexOf('id="tier-week"'));
    expect(html).toContain('aria-label="Mark EMS512U Servo drive circuit done"');
    expect(html).toContain("Tidied away");
    expect(html).not.toMatch(/\(\d+\)/);
    expect(html).not.toContain("btn primary");
  });
});

describe("relevance sweep", () => {
  it("lets go of closed windows and codes, never QMplus or kept tasks, and Keep brings one back", async () => {
    const { openDb } = await import("../src/db.js");
    const { relevanceSweep, keepTask } = await import("../src/tasks/hygiene.js");
    const store = openDb(":memory:");
    const closed = store.upsertTask({ title: "Complete Online Assessment for Caterpillar", due_at: "2026-12-17T23:59:00Z", source: "gmail", source_ref: "c" });
    const pin = store.upsertTask({ title: "Enter temporary PIN 692808635 when prompted", due_at: null, source: "gmail", source_ref: "p" });
    const moodle = store.upsertTask({ title: "EMS515U: Python lab report (40%)", due_at: "2026-11-01T23:59:00Z", source: "moodle", source_ref: "m" });
    const r = relevanceSweep(store, NOW);
    expect(r.dropped.map((d) => [d.id, d.auto])).toEqual([[closed, "passed"], [pin, "credential"]]);
    expect(store.getTask(moodle)!.status).toBe("open");
    keepTask(store, closed, NOW);
    expect(relevanceSweep(store, NOW).dropped).toHaveLength(0);
    expect(store.getTask(closed)!.status).toBe("open");
  });
});
