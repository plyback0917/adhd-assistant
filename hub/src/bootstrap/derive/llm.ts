import { z } from "zod";
import type Database from "better-sqlite3";
import type { JobContext } from "../job.js";
import type { Fact } from "../sink.js";

/**
 * The only part of the sweep that uses the local model, and only for things rules can't tell:
 * how Scott knows his top people, and whether an email thread really waits on him. Each call is
 * one small prompt; the runner caps calls per hour and runs them only while the Mac is idle.
 */

const PersonOut = z.object({
  relationship: z.string().max(60),
  note: z.string().max(200),
  confidence: z.number().min(0).max(1),
});

const LoopOut = z.object({
  still_open: z.boolean(),
  who_owes: z.enum(["me", "them", "nobody"]),
  what: z.string().max(160),
  due: z.string().nullable(),
  confidence: z.number().min(0).max(1),
});

const PERSON_SYSTEM =
  "You help a personal assistant understand who someone is to its user (a UK university student). " +
  "From counts and recent email subjects, guess the relationship in a few words (e.g. 'coursemate', 'lecturer', " +
  "'mum', 'landlord', 'friend from Korea', 'recruiter') and one short factual note. Don't invent details. " +
  "If unsure, say 'contact' with low confidence.";

const LOOP_SYSTEM =
  "You help a personal assistant find things its user (a student) still owes people. Given the newest email in a " +
  "thread, decide if it still needs something from the user, describe what in under 15 words, and give a due date " +
  "(ISO) only if one is stated. Newsletters, automated notices and FYIs are not open.";

interface Row {
  id: number;
  kind: string;
  key: string;
  title: string;
  detail: string | null;
  attrs: string;
  confidence: number;
}

export interface LlmCursor {
  phase?: "people" | "loops";
  offset?: number;
  done?: number;
}

/** Runs at most one model call per step. Returns null when there's nothing left. */
export async function llmStep(ctx: JobContext, c: LlmCursor): Promise<{ cursor: LlmCursor; finished: boolean; note: string | null }> {
  const cur: LlmCursor = { phase: "people", offset: 0, done: 0, ...c };
  if (!ctx.modelEnabled) return { cursor: cur, finished: true, note: "Skipped (no local model)" };
  if (!ctx.modelAllowed()) return { cursor: cur, finished: false, note: "Waiting for the Mac to be idle to think it over" };
  const db: Database.Database = ctx.db;
  if (cur.phase === "people") {
    const row = db
      .prepare(
        `SELECT * FROM profile_entities WHERE kind='person' AND derived_by='rules' AND status='active'
         ORDER BY json_extract(attrs,'$.score') DESC LIMIT 1 OFFSET ?`,
      )
      .get(cur.offset ?? 0) as Row | undefined;
    if (!row || (cur.offset ?? 0) >= 20) return { cursor: { phase: "loops", offset: 0, done: cur.done }, finished: false, note: null };
    const a = JSON.parse(row.attrs) as Record<string, unknown>;
    ctx.useModel();
    const res = await ctx.llm.json(
      PERSON_SYSTEM,
      JSON.stringify({
        name: row.title,
        handles: a.handles,
        rule_guess: a.relationship,
        emails_in: a.mail_in,
        emails_out: a.mail_out,
        messages_in: a.msg_in,
        messages_out: a.msg_out,
        meetings: a.meetings,
        late_night_messages: a.late_night,
        recent_subjects: a.subjects,
      }).slice(0, 1500),
      PersonOut,
    );
    if (res && res.confidence >= 0.4) {
      await ctx.sink.remember({
        kind: "person",
        key: row.key,
        title: row.title,
        detail: `${res.relationship}. ${res.note}`.slice(0, 300),
        confidence: Math.min(0.8, Math.max(row.confidence, res.confidence)),
        sources: [],
        attrs: { relationship: res.relationship, note: res.note },
        derivedBy: "model",
      } satisfies Fact);
    }
    return { cursor: { ...cur, offset: (cur.offset ?? 0) + 1, done: (cur.done ?? 0) + 1 }, finished: false, note: `Getting to know people (${(cur.offset ?? 0) + 1})` };
  }
  const row = db
    .prepare(
      `SELECT * FROM profile_entities WHERE kind='open_loop' AND derived_by='rules' AND status='active'
       AND json_extract(attrs,'$.channel')='gmail' ORDER BY at DESC LIMIT 1 OFFSET ?`,
    )
    .get(cur.offset ?? 0) as Row | undefined;
  if (!row || (cur.offset ?? 0) >= 40) return { cursor: { ...cur }, finished: true, note: null };
  const a = JSON.parse(row.attrs) as { subject?: string; snippet?: string; days_waiting?: number; who?: string };
  ctx.useModel();
  const res = await ctx.llm.json(
    LOOP_SYSTEM,
    JSON.stringify({ from: a.who, subject: a.subject, snippet: a.snippet, days_since: a.days_waiting, today: ctx.now().toISOString().slice(0, 10) }).slice(0, 1500),
    LoopOut,
  );
  if (res) {
    if (!res.still_open || res.who_owes !== "me") {
      db.prepare(`UPDATE profile_entities SET status='dismissed', derived_by='model', updated_at=? WHERE id=?`).run(ctx.now().toISOString(), row.id);
    } else {
      await ctx.sink.remember({
        kind: "open_loop",
        key: row.key,
        title: res.what || row.title,
        detail: row.detail ?? undefined,
        when: res.due ?? undefined,
        confidence: Math.min(0.8, res.confidence),
        sources: [],
        attrs: { checked: true, due: res.due },
        derivedBy: "model",
      });
    }
  }
  return { cursor: { ...cur, offset: (cur.offset ?? 0) + 1, done: (cur.done ?? 0) + 1 }, finished: false, note: `Checking what's waiting on you (${(cur.offset ?? 0) + 1})` };
}
