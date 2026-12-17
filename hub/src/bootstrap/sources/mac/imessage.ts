import path from "node:path";
import { type Job, type SweepRecord, Unavailable } from "../../job.js";
import { normPhone } from "../google.js";
import { type MacEnv, columns, openCopy, requireMac } from "./env.js";

/** Messages stores time as seconds (old) or nanoseconds (new) since 2001-01-01 UTC. */
const APPLE_EPOCH_MS = Date.UTC(2001, 0, 1);
export function appleTime(v: number | bigint): Date {
  const n = Number(v);
  const secs = Math.abs(n) > 1e11 ? n / 1e9 : n;
  return new Date(APPLE_EPOCH_MS + secs * 1000);
}
export function toAppleNs(d: Date): number {
  return (d.getTime() - APPLE_EPOCH_MS) * 1e6;
}

/**
 * Newer macOS keeps the text only in attributedBody (an NSArchiver "typedstream"). The string
 * follows the NSString class marker as a length-prefixed UTF-8 run: one byte, or 0x81 + 2 bytes
 * little-endian, or 0x82 + 4 bytes.
 */
export function decodeAttributedBody(buf: Buffer | null | undefined): string | null {
  if (!buf || buf.length < 10) return null;
  const marker = buf.indexOf("NSString");
  if (marker < 0) return null;
  let i = marker + "NSString".length;
  // Skip to the "+" (0x2B) that starts the string run.
  const plus = buf.indexOf(0x2b, i);
  if (plus < 0 || plus - i > 12) return null;
  i = plus + 1;
  let len = buf[i];
  i += 1;
  if (len === 0x81) {
    len = buf.readUInt16LE(i);
    i += 2;
  } else if (len === 0x82) {
    len = buf.readUInt32LE(i);
    i += 4;
  }
  if (i + len > buf.length) return null;
  return buf.subarray(i, i + len).toString("utf8");
}

const QUESTION = /\?|^(can|could|would|will|are|is|do|did|when|what|where|who|how)\b|언제|어디|할래|할까|\?$/i;
const COMMIT_OUT = /\b(i'?ll|i will|i'?m going to|will do|will send|let me|i can do|on it|promise)\b|할게|해줄게|보낼게/i;
const REQUEST_IN = /\b(can you|could you|please|pls|don'?t forget|remember to|send me|let me know|lmk)\b|해줘|부탁|보내줘|알려줘/i;

/** What a message tells us without keeping its words. */
export function messageCues(text: string | null, fromMe: boolean) {
  const t = (text ?? "").trim();
  return {
    len: t.length,
    question: !fromMe && QUESTION.test(t),
    request: !fromMe && REQUEST_IN.test(t),
    commit: fromMe && COMMIT_OUT.test(t),
  };
}

interface Cursor {
  rowid?: number;
  done?: number;
  total?: number | null;
}

/**
 * iMessage and SMS from ~/Library/Messages/chat.db: who, when, which direction, and cues like
 * "asked a question" or "promised something". The text itself is never stored.
 */
export function imessageSweep(env: MacEnv, opts: { months?: number } = {}): Job<Cursor> {
  return {
    id: "imessage",
    label: "Messages (iMessage and SMS)",
    kind: "source",
    async step(ctx, c, mode) {
      requireMac(env);
      const file = path.join(env.home, "Library/Messages/chat.db");
      const { db, close } = openCopy(env, file, "Messages isn't set up on this Mac");
      try {
        const cols = columns(db, "message");
        if (!cols.includes("date") || !cols.includes("handle_id")) throw new Unavailable("Unknown Messages format");
        const since = toAppleNs(new Date(ctx.now().getTime() - (opts.months ?? 12) * 30 * 86400_000));
        const cur: Cursor = { rowid: 0, done: 0, ...c };
        if (cur.total == null) {
          cur.total = (db.prepare(`SELECT COUNT(*) n FROM message WHERE ROWID > ? AND date >= ?`).get(cur.rowid ?? 0, since) as { n: number }).n;
        }
        const hasBody = cols.includes("attributedBody");
        const rows = db
          .prepare(
            `SELECT m.ROWID rowid, m.text, ${hasBody ? "m.attributedBody" : "NULL"} body, m.date, m.is_from_me,
                    h.id handle, cmj.chat_id chat,
                    (SELECT COUNT(*) FROM chat_handle_join chj WHERE chj.chat_id = cmj.chat_id) members,
                    c.display_name chat_name
             FROM message m
             LEFT JOIN handle h ON h.ROWID = m.handle_id
             LEFT JOIN chat_message_join cmj ON cmj.message_id = m.ROWID
             LEFT JOIN chat c ON c.ROWID = cmj.chat_id
             WHERE m.ROWID > ? AND m.date >= ?
             ORDER BY m.ROWID LIMIT ?`,
          )
          .all(cur.rowid ?? 0, since, mode === "full" ? 500 : 150) as Array<{
          rowid: number;
          text: string | null;
          body: Buffer | null;
          date: number;
          is_from_me: number;
          handle: string | null;
          chat: number | null;
          members: number;
          chat_name: string | null;
        }>;
        const records: SweepRecord[] = [];
        for (const r of rows) {
          const text = r.text ?? decodeAttributedBody(r.body);
          const fromMe = r.is_from_me === 1;
          const handle = r.handle ? (r.handle.includes("@") ? r.handle.toLowerCase() : normPhone(r.handle)) : null;
          const group = (r.members ?? 0) > 1;
          records.push({
            source: "imessage",
            kind: "message",
            ref: String(r.rowid),
            at: appleTime(r.date).toISOString(),
            thread: r.chat !== null ? `chat:${r.chat}` : handle ? `handle:${handle}` : null,
            direction: fromMe ? "out" : "in",
            who: group && fromMe ? null : handle,
            title: group ? (r.chat_name || `Group chat (${r.members})`) : null,
            meta: { ...messageCues(text, fromMe), group, members: r.members ?? 1 },
          });
        }
        ctx.stage(records);
        cur.rowid = rows.length ? rows[rows.length - 1].rowid : cur.rowid;
        cur.done = (cur.done ?? 0) + rows.length;
        const finished = rows.length === 0;
        // The cursor (last ROWID) is kept, so the weekly refresh reads only new messages.
        return { cursor: finished ? { rowid: cur.rowid, done: 0, total: null } : cur, done: cur.done ?? 0, total: cur.total, finished };
      } finally {
        close();
      }
    },
  };
}
