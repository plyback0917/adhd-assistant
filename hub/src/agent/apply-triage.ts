import crypto from "node:crypto";
import type { Store } from "../db.js";
import type { TriageResult } from "./triage.js";
import { closeOnEvidence, resolveTask } from "../tasks/hygiene.js";
import { detectSubmission, isFormField } from "../tasks/match.js";
import { admit } from "../tasks/intake.js";
import { redactCodes } from "../tasks/noise.js";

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

/** Model dates can come back as "2026-12-14T00:00:00Z (proposed)"; keep only a parseable ISO time. */
export function cleanDue(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const m = raw.match(/\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?/);
  const d = new Date(m ? m[0] : raw);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

/**
 * Turns triage tasks into stored tasks. Mail uses the message id so a message only ever
 * creates its own tasks once; screen captures use the normalised title, so the same
 * commitment seen in five captures is one task.
 */
export function applyTriage(
  store: Store,
  t: TriageResult,
  origin: { source: string; refBase?: string; url?: string | null; now?: Date; said_at?: string | null; sender?: string | null },
): number[] {
  const now = origin.now ?? new Date();
  // Old messages, scams, receipts and one-time codes never become tasks. Filtered in place so
  // callers that pair result.tasks with the returned ids stay aligned. The ref index stays the
  // task's original position so a message keeps the same keys on a re-read.
  const kept: Array<{ task: TriageResult["tasks"][number]; i: number }> = [];
  t.tasks.forEach((task, i) => {
    const a = admit({ title: task.title, notes: task.evidence, due_at: cleanDue(task.due_at), source: origin.source, said_at: origin.said_at, sender: origin.sender }, now);
    if (!a.ok) return;
    kept.push({ task: { ...task, title: redactCodes(task.title), evidence: redactCodes(task.evidence ?? ""), due_at: a.due_at }, i });
  });
  t.tasks = kept.map((k) => k.task);
  // Three or more web-form questions from one screen are a form being filled in, not tasks.
  const formBurst = t.tasks.filter((task) => isFormField({ title: task.title, source: origin.source, notes: task.evidence, due_at: task.due_at })).length >= 3;
  const ids = kept.map(({ task, i }) => {
    const incoming = {
      title: task.title,
      due_at: cleanDue(task.due_at),
      source: origin.source,
      source_ref: origin.refBase ? `${origin.refBase}:${i}` : titleRef(origin.source, task.title),
      notes: task.evidence,
      url: origin.url ?? null,
    };
    const noise = formBurst && isFormField({ title: task.title, source: origin.source, notes: task.evidence, due_at: task.due_at });
    return resolveTask(store, incoming, now, { noise });
  });
  // Things the text shows are already handed in: only trusted when the quoted words say so.
  for (const c of t.completed ?? []) {
    if (detectSubmission(c.evidence)) closeOnEvidence(store, c.title, c.evidence, now);
  }
  return ids;
}
