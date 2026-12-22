import { admit } from "../tasks/intake.js";
import { cleanDue, normaliseTitle, titleRef } from "../agent/apply-triage.js";
import type { Store } from "../db.js";
import type { Alerts } from "../sync/alerts.js";
import { dayIn, hourIn } from "../tz.js";
import { type CommitmentInput, normName } from "./store.js";

/**
 * Commitments are "things Scott said he'd do" (promised) and "things someone asked of him"
 * (asked). Every one is linked to a task, so the plan, due-today alerts and nudges already cover
 * it; this module never creates a second task for the same thing.
 */

const tokens = (s: string) => new Set(normaliseTitle(s).split(" ").filter((w) => w.length >= 2));

export function jaccard(a: string, b: string): number {
  const x = tokens(a);
  const y = tokens(b);
  if (!x.size || !y.size) return 0;
  let both = 0;
  for (const w of x) if (y.has(w)) both++;
  return both / (x.size + y.size - both);
}

/**
 * Called where triage already turned speech or mail into tasks: records each task as a
 * commitment linked to that task. No model call, no new task.
 */
export function recordCommitments(
  store: Store,
  tasks: Array<{ title: string; due_at: string | null; evidence: string }>,
  taskIds: number[],
  o: { source: string; direction: "promised" | "asked"; said_at: string; item_id?: number | null; who?: string | null },
): number[] {
  return tasks.map((t, i) => {
    // The same task re-read from a chat: one open commitment per task and direction is enough.
    const existing = taskIds[i]
      ? (store.db.prepare(`SELECT id FROM commitments WHERE task_id=? AND direction=? AND status='open' LIMIT 1`).get(taskIds[i], o.direction) as { id: number } | undefined)
      : undefined;
    if (existing) return existing.id;
    return store.memory.addCommitment({
      text: t.title,
      direction: o.direction,
      who: o.who ?? null,
      due_at: cleanDue(t.due_at),
      source: o.source,
      evidence: t.evidence?.slice(0, 400) ?? null,
      said_at: o.said_at,
      item_id: o.item_id ?? null,
      task_id: taskIds[i] ?? null,
    }).id;
  });
}

/**
 * A commitment found later (by the memory distiller or the first-launch sweep). If the same
 * thing is already open (same words, or mostly the same words within two weeks) it is only
 * linked; otherwise a task is made with the same key the speech triage uses, then the commitment.
 */
export function linkOrCreate(store: Store, c: CommitmentInput, taskSource = "mac.speech"): { id: number; created: boolean } {
  const since = new Date(Date.parse(c.said_at) - 14 * 86400_000).toISOString();
  const open = store.memory.commitments({ status: "open", limit: 500 }).filter((x) => x.said_at >= since);
  const same = open.find((x) => jaccard(x.text, c.text) >= 0.6);
  if (same) {
    store.memory.linkCommitment(same.id, { episode_id: c.episode_id ?? null, task_id: c.task_id ?? null });
    return { id: same.id, created: false };
  }
  // A task with nearly the same title may exist without a commitment (e.g. from screen capture).
  let taskId = c.task_id ?? null;
  if (!taskId && c.source !== "manual") {
    // Old, scam or report-only: remember the commitment, but it makes no task.
    const src = c.source === "mail" ? "gmail" : c.source === "sweep" ? "bootstrap" : c.source;
    const a = admit({ title: c.text, notes: c.evidence ?? null, due_at: cleanDue(c.due_at), source: src, said_at: c.said_at, sender: c.who ?? null }, new Date());
    if (!a.ok) return store.memory.addCommitment({ ...c, due_at: cleanDue(c.due_at), task_id: null });
  }
  if (!taskId) {
    const t = store.openTasks().find((x) => jaccard(x.title, c.text) >= 0.6);
    taskId =
      t?.id ??
      store.upsertTask({
        title: c.text,
        due_at: cleanDue(c.due_at),
        source: taskSource,
        source_ref: titleRef(taskSource, c.text),
        notes: c.evidence ?? null,
      });
  }
  return store.memory.addCommitment({ ...c, due_at: cleanDue(c.due_at), task_id: taskId });
}

/**
 * Nudges that only commitments can give (dated ones are already covered by due-today alerts):
 *  - one digest a day at 10:00 of promises with no date that have been open 2+ days
 *  - on arriving somewhere, open commitments that mention that place or people seen there
 */
export function checkCommitmentNudges(store: Store, alerts: Alerts, now: Date, tz: string, arrivedAt?: string | null) {
  const today = dayIn(now, tz);
  if (hourIn(now, tz) >= 10 && hourIn(now, tz) < 21) {
    const cutoff = new Date(now.getTime() - 2 * 86400_000).toISOString();
    const stale = store.memory
      .commitments({ status: "open", direction: "promised" })
      .filter((c) => !c.due_at && c.said_at < cutoff)
      .slice(0, 5);
    if (stale.length) {
      alerts.raise({
        kind: "commitment",
        severity: "normal",
        title: stale.length === 1 ? `You said you'd: ${stale[0].text}`.slice(0, 160) : `${stale.length} things you said you'd do`,
        body: stale.map((c) => `• ${c.text}${c.who ? ` (${c.who})` : ""}`).join("\n").slice(0, 600),
        dedupe_key: `commit:digest:${today}`,
      });
    }
  }
  if (arrivedAt) {
    const place = normName(arrivedAt);
    const ent = store.memory.entities({ kind: "place" }).find((e) => e.norm === place);
    const people = ent
      ? (store.db
          .prepare(
            `SELECT DISTINCT p.norm FROM mem_mentions a JOIN mem_mentions b ON a.episode_id=b.episode_id
             JOIN mem_entities p ON p.id=b.entity_id WHERE a.entity_id=? AND p.kind='person'`,
          )
          .all(ent.id) as Array<{ norm: string }>).map((r) => r.norm)
      : [];
    const hits = store.memory.commitments({ status: "open" }).filter((c) => {
      const t = ` ${normName(`${c.text} ${c.who ?? ""}`)} `;
      return t.includes(` ${place} `) || people.some((p) => t.includes(` ${p} `));
    });
    if (hits.length) {
      alerts.raise({
        kind: "commitment",
        severity: "normal",
        title: `At ${arrivedAt}: ${hits[0].text}`.slice(0, 160),
        body: hits.slice(0, 5).map((c) => `• ${c.text}`).join("\n"),
        dedupe_key: `commit:place:${place}:${today}`,
      });
    }
  }
}
