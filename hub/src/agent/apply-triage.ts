import crypto from "node:crypto";
import type { Store } from "../db.js";
import type { TriageResult } from "./triage.js";

/** Lowercase, drop punctuation and filler so "Send Sam the slides." and "send sam slides" match. */
export function normaliseTitle(title: string): string {
  return title
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .split(/\s+/)
    .filter((w) => w && !["the", "a", "an", "to", "my", "your"].includes(w))
    .join(" ");
}

export function titleRef(source: string, title: string): string {
  return `ev:${source}:${crypto.createHash("sha1").update(normaliseTitle(title)).digest("hex").slice(0, 12)}`;
}

/**
 * Turns triage tasks into stored tasks. Mail uses the message id so a message only ever
 * creates its own tasks once; screen captures use the normalised title, so the same
 * commitment seen in five captures is one task.
 */
export function applyTriage(
  store: Store,
  t: TriageResult,
  origin: { source: string; refBase?: string; url?: string | null },
): number[] {
  return t.tasks.map((task, i) =>
    store.upsertTask({
      title: task.title,
      due_at: task.due_at,
      source: origin.source,
      source_ref: origin.refBase ? `${origin.refBase}:${i}` : titleRef(origin.source, task.title),
      notes: task.evidence,
      url: origin.url ?? null,
    }),
  );
}
