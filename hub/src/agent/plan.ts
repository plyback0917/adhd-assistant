import Anthropic from "@anthropic-ai/sdk";
import type { ResumePoint, Task } from "../db.js";
import { weightOf } from "../breakdown/priority.js";

export const PLAN_SYSTEM = `You write the morning plan for a university student with ADHD.
Rules:
- Lead with at most 3 must-dos for today, ordered by marks at stake and how soon they are due.
  A heavier piece due soon comes before a small one that is already days late.
- Be concrete: name the real course, document, person, time and progress numbers you are given.
  Never give generic advice ("break it into steps") without the actual steps for this task.
- For each must-do, give the very first physical step and, if a resume point exists,
  say exactly where they left off. If a task lists a next step, use it as its First step, word for word.
- Name one thing that can safely be dropped or moved today.
- Use only the tasks and activity given below. Never invent files, messages, courses,
  progress or deadlines that are not listed. If there are few tasks, the plan is short.
- Plan around the fixed Schedule. A meeting or lecture is never a must-do unless it needs preparation;
  mention its time when it limits when work can happen.
- If "Needs attention" lists anything, put it first under HEADS UP, one line each, with what to do.
- If an activity section is given, use it to size work blocks (match the longest focus they
  actually managed) and name the one site or app to avoid today, without judgement.
- Short sentences, no guilt, no streaks, no emoji. Under 220 words.
- Write dates and times in plain words in the student's time zone, like "Mon 14 Dec, 5pm".
Use exactly this layout, with no other headings, tables or bold text
(leave out HEADS UP when nothing needs attention):

HEADS UP
- <alert and what to do about it>

TODAY
1. <task, with deadline>
   First step: <one physical action>
2. ...

CAN WAIT
- <one task and why it can move>`;

export interface PlanInput {
  now: string;
  timezone: string;
  tasks: Array<Task & { resume: ResumePoint | null; next_step?: { text: string; minutes: number; index: number; total: number } | null }>;
  recentActivity: string[];
  /** Calendar for today and tomorrow, already in local time. */
  schedule?: string[];
  /** Unseen alerts: travel changes, security notices, things expiring. */
  attention?: string[];
  /** Drive files touched or shared this week. */
  recentFiles?: string[];
  /** Screen time, focus and the current best guess, prebuilt in local time. */
  activitySummary?: string[];
  activityLabel?: string;
}

/** "Sun 13 Dec, 3:05pm" in the student's time zone, so small models never convert UTC themselves. */
export function friendlyTime(iso: string, timeZone: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const part = (o: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat("en-GB", { timeZone, ...o }).format(d);
  const time = part({ hour: "numeric", minute: "2-digit", hour12: true }).replace(" ", "").toLowerCase();
  return `${part({ weekday: "short" })} ${part({ day: "numeric" })} ${part({ month: "short" })}, ${time}`;
}

export function buildPlanPrompt(input: PlanInput): string {
  const now = new Date(input.now).getTime();
  const lines = input.tasks.map((t) => {
    const overdue = t.due_at && new Date(t.due_at).getTime() < now ? ", OVERDUE" : "";
    const w = weightOf(t);
    const due = (t.due_at ? `due ${friendlyTime(t.due_at, input.timezone)}${overdue}` : "no deadline") + (w ? `, worth ${w}%` : "");
    const resume = t.resume
      ? ` | left off: ${t.resume.location ?? "?"} in ${t.resume.document ?? t.resume.app ?? "?"}` +
        `${t.resume.progress ? `, progress ${t.resume.progress}` : ""} (${t.resume.summary})`
      : "";
    const step = t.next_step ? ` | next step (${t.next_step.index} of ${t.next_step.total}, ~${t.next_step.minutes} min): ${t.next_step.text}` : "";
    return `- [${t.id}] ${t.title} (${due})${resume}${step}`;
  });
  const section = (title: string, items: string[] | undefined) =>
    items && items.length ? ["", `${title}:`, ...items.map((a) => `- ${a}`)] : [];
  return [
    `Now: ${friendlyTime(input.now, input.timezone)} (${input.timezone})`,
    ...section("Needs attention", input.attention),
    ...section("Schedule (fixed)", input.schedule),
    "",
    "Open tasks:",
    ...(lines.length ? lines : ["- none"]),
    "",
    "Recent activity on the laptop:",
    ...(input.recentActivity.length ? input.recentActivity.map((a) => `- ${a}`) : ["- none"]),
    ...section("Recently touched files", input.recentFiles),
    ...section(input.activityLabel ?? "Activity today", input.activitySummary),
  ].join("\n");
}

export async function writeMorningPlan(client: Anthropic, model: string, input: PlanInput): Promise<string> {
  const response = await client.beta.messages.create({
    model,
    max_tokens: 16000,
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    output_config: { effort: "medium" },
    system: PLAN_SYSTEM,
    messages: [{ role: "user", content: buildPlanPrompt(input) }],
  });
  if (response.stop_reason === "refusal") {
    throw new Error("The model declined to write the plan.");
  }
  return response.content
    .flatMap((b) => (b.type === "text" ? [b.text] : []))
    .join("\n")
    .trim();
}
