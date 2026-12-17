import type { Task } from "../db.js";
import { extractFacts } from "./classify.js";

/** Share of the module mark, from the title ("(40%)") or the brief ("worth 40%"); null when unknown. */
export function weightOf(task: Pick<Task, "title" | "url" | "notes" | "source"> & { details?: string | null }): number | null {
  const m = task.title.match(/\(?\b(\d{1,3})\s*%\)?/);
  if (m && Number(m[1]) > 0 && Number(m[1]) <= 100) return Number(m[1]);
  return extractFacts(task).weight_pct;
}

/** Weight assumed when nothing says: a typical small piece of coursework. */
export const DEFAULT_WEIGHT = 10;

/**
 * How much a task deserves the focus right now: grade weight times urgency.
 * Upcoming deadlines rise sharply in the last few days. Overdue work keeps some urgency
 * (late submission is often still possible) but fades each day, so a long-late 3% item
 * never outranks a 40% piece due tomorrow. No deadline: half weight.
 */
export function priorityScore(task: Pick<Task, "title" | "url" | "notes" | "source" | "due_at"> & { details?: string | null }, now: Date): number {
  const w = weightOf(task) ?? DEFAULT_WEIGHT;
  if (!task.due_at) return w * 0.5;
  const days = (Date.parse(task.due_at) - now.getTime()) / 86400_000;
  if (days >= 0) return w * (1 + 3 / (1 + days));
  return w * Math.max(0.2, 1.5 - 0.15 * -days);
}
