export { BreakdownEngine, BreakdownStore, BREAKDOWN_SCHEMA, hashes } from "./engine.js";
export { classify, extractFacts, briefOf } from "./classify.js";
export type { Breakdown, BreakdownView, Step, TaskType } from "./types.js";
import type { BreakdownEngine } from "./engine.js";

let active: BreakdownEngine | null = null;

/** Set by buildServer, so other parts of the hub (the QMplus reader) can ask for a breakdown. */
export function setActiveEngine(engine: BreakdownEngine | null): void {
  active = engine;
}

/**
 * Makes the step list now (rules, instant) and moves the task to the front of the queue for the
 * local model to personalise it from the brief. False when the hub has no engine or no such task.
 */
export function requestBreakdown(taskId: number): boolean {
  if (!active) return false;
  const task = active.taskById(taskId);
  if (!task) return false;
  active.request(task);
  return true;
}
