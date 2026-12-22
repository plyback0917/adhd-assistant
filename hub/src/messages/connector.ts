import type { Llm } from "../agent/llm.js";
import { applyTriage } from "../agent/apply-triage.js";
import type { Connector, SyncContext } from "../connectors/types.js";
import { Unavailable } from "../bootstrap/job.js";
import { messageCues } from "../bootstrap/sources/mac/imessage.js";
import { fulfilSent } from "../completion/sent.js";
import { recordCommitments } from "../memory/commitments.js";
import type { MacEnv } from "../bootstrap/sources/mac/env.js";
import type { ChatMessage, ChatReader } from "./readers.js";

const BATCH = 300;
const MAX_CALLS_PER_POLL = 6;
const TRANSCRIPT_MESSAGES = 12;
const FIRST_RUN_DAYS = 3;
/** Only messages this recent can make a task; older ones are context for the model only. */
const FRESH_MS = 72 * 3600_000;
const QUOTE = 160;

/** Times, days and dates: "at 7", "tomorrow", "Fri", "12/1", "내일". */
const WHEN = /\b(\d{1,2}(:\d{2})?\s?(am|pm)|at \d{1,2}\b|tonight|tomorrow|today|this (morning|afternoon|evening|week(end)?)|next (week|mon|tue|wed|thu|fri|sat|sun)\w*|mon(day)?|tue(sday)?|wed(nesday)?|thu(rsday)?|fri(day)?|sat(urday)?|sun(day)?|\d{1,2}[/.]\d{1,2}|deadline|due)\b|내일|오늘|모레|시에/i;
const LINK = /https?:\/\/\S+/i;

/** Worth the model's time: someone asks or requests something, he promises something, or a time or link comes up. */
export function hasCue(m: ChatMessage): boolean {
  const c = messageCues(m.text, m.fromMe);
  return c.question || c.request || c.commit || WHEN.test(m.text) || LINK.test(m.text);
}

export interface MessagesDeps {
  llm: Llm;
  env: MacEnv;
  intervalMs: number;
  enabled: () => boolean;
  llmPerHour: () => number;
  tz: () => string;
  /** Owner's first name as the model should see it ("Me" otherwise). */
  me?: string;
}

/** How many model calls this source made in the last hour (kept in sync_state). */
function budget(ctx: SyncContext, key: string, perHour: number) {
  const now = ctx.now().getTime();
  const raw = ctx.store.getState(key);
  const calls = (raw ? (JSON.parse(raw) as number[]) : []).filter((t) => now - t < 3600_000);
  return {
    left: () => Math.max(0, perHour - calls.length),
    use: () => {
      calls.push(now);
      ctx.store.setState(key, JSON.stringify(calls));
    },
  };
}

/**
 * Reads new chat messages (WhatsApp or Messages) every few minutes and:
 * - turns requests to Scott, his own promises and plans with a time into tasks and commitments,
 * - treats what he sent as proof that a promise or "reply to …" task is done.
 * Read-only: no write path to the app, no network. Message text lives in memory for one poll; only
 * tasks (with a quote of at most 160 characters) are kept. The cursor moves only after a batch is
 * handled, so if the model is down the app's own database is the retry queue.
 */
export function messagesConnector(reader: ChatReader, d: MessagesDeps): Connector {
  const id = `mac.${reader.source}`;
  const cursorKey = `${id}.cursor`;
  const statKey = `${id}.stat`;
  const doneKey = `${id}.done`;
  return {
    id,
    intervalMs: d.intervalMs,
    enabled: () => d.enabled() && d.env.platform === "darwin",
    async poll(ctx) {
      const { store } = ctx;
      // Nothing changed in the app's database since last time: no need to open it.
      const stat = [reader.file(), `${reader.file()}-wal`]
        .map((f) => {
          try {
            return d.env.exists(f) ? String(d.env.stat(f).mtimeMs) : "-";
          } catch {
            return "?";
          }
        })
        .join("|");
      if (store.getState(statKey) === stat && store.getState(cursorKey)) return "no new messages";

      const raw = store.getState(cursorKey);
      const cursor = raw ? Number(raw) : null;
      const since = new Date(ctx.now().getTime() - FIRST_RUN_DAYS * 86400_000);
      let msgs: ChatMessage[];
      try {
        msgs = reader.read(cursor, since, BATCH);
      } catch (err) {
        if (err instanceof Unavailable) return `not available: ${err.message}`;
        throw err;
      }
      if (!msgs.length) {
        if (cursor === null) store.setState(cursorKey, "0");
        store.setState(statKey, stat);
        return "no new messages";
      }
      const real = msgs.filter((m) => m.text);

      // 1. What he sent: proof for promises and replies (no model needed).
      let fulfilled = 0;
      for (const m of real.filter((x) => x.fromMe)) {
        const hit = fulfilSent(
          store,
          ctx.alerts,
          { source: `${reader.source}.sent` as "whatsapp.sent" | "imessage.sent", ref: m.ref, to: m.group ? [m.chatName] : [m.chatName], text: m.text, at: m.at },
          ctx.now(),
          { tz: d.tz() },
        );
        if (hit) fulfilled++;
      }

      // 2. Chats with something in them for the model, newest activity first.
      const byChat = new Map<string, ChatMessage[]>();
      for (const m of real) {
        if (!byChat.has(m.chat)) byChat.set(m.chat, []);
        byChat.get(m.chat)!.push(m);
      }
      const recentCutoff = ctx.now().getTime() - 3 * 86400_000;
      // Last message already read by the model, per chat, so a chat is never read twice for the
      // same messages (before this, stopping early re-read the same newest chats every poll).
      const done: Record<string, number> = JSON.parse(store.getState(doneKey) ?? "{}");
      const fresh = (m: ChatMessage) => ctx.now().getTime() - Date.parse(m.at) <= FRESH_MS;
      const chats = [...byChat.values()]
        // Something new, recent and worth reading: old rows that turn up late (history sync) are skipped.
        .filter((list) => list.some((m) => m.pk > (done[m.chat] ?? -1) && fresh(m) && hasCue(m)))
        // In groups, only when he took part or someone talked to him.
        .filter((list) => !list[0].group || list.some((m) => m.fromMe || (d.me && m.text.toLowerCase().includes(d.me.toLowerCase()))))
        .sort((a, b) => b[b.length - 1].at.localeCompare(a[a.length - 1].at));
      const b = budget(ctx, `${id}.llm`, d.llmPerHour());
      let calls = 0;
      let tasks = 0;
      let lastDone = cursor ?? 0;
      let stopped = false;
      const handled = new Set<string>();
      for (const list of chats) {
        if (calls >= MAX_CALLS_PER_POLL || b.left() <= 0) {
          stopped = true;
          break;
        }
        const recent = list.slice(-TRANSCRIPT_MESSAGES);
        const last = recent[recent.length - 1];
        const me = d.me ?? "Me";
        const text = recent.map((m) => `${m.fromMe ? me : (m.sender ?? m.chatName)}: ${m.text.slice(0, 600)}`).join("\n");
        calls++;
        b.use();
        let result;
        try {
          result = await d.llm.triage(
            { source: reader.source, occurred_at: last.at, app: reader.label, window: `${reader.label} chat with ${last.chatName}`, url: null, text },
            // Relative times ("tomorrow", "at 4") mean from when it was said.
            last.at,
          );
        } catch (err) {
          // Model down: leave the cursor before this chat so it's read again next time.
          ctx.log.warn({ err }, `${reader.label} triage failed`);
          stopped = true;
          break;
        }
        handled.add(last.chat);
        done[last.chat] = last.pk;
        store.setState(doneKey, JSON.stringify(done));
        if (!result || !result.tasks.length) continue;
        // A task quoting an old message in the transcript (context only) is not made.
        const saidAt = (q: string) => recent.find((m) => q && m.text.includes(q.slice(0, 40)))?.at ?? last.at;
        result.tasks = result.tasks
          .filter((t) => fresh({ at: saidAt(t.evidence) } as ChatMessage))
          .map((t) => ({ ...t, evidence: t.evidence.slice(0, QUOTE) }));
        if (!result.tasks.length) continue;
        const ids = applyTriage(store, result, { source: reader.source, refBase: last.ref, now: ctx.now(), said_at: last.at, sender: last.sender ?? last.chatName });
        tasks += ids.length;
        // Whose words made the task: his own ("I'll send it") is a promise, anyone else's is a request.
        const mine = (q: string) => recent.some((m) => m.fromMe && q && m.text.includes(q.slice(0, 40)));
        for (const dir of ["promised", "asked"] as const) {
          const pick = result.tasks.map((t, i) => ({ t, id: ids[i] })).filter((x) => (dir === "promised") === mine(x.t.evidence));
          if (!pick.length) continue;
          recordCommitments(store, pick.map((x) => x.t), pick.map((x) => x.id), {
            source: reader.source,
            direction: dir,
            said_at: last.at,
            who: last.chatName,
          });
        }
        if (result.category === "needs_you_today" && Date.parse(last.at) >= recentCutoff) {
          ctx.alerts.raise({
            kind: "triage",
            severity: "normal",
            title: (result.tasks[0]?.title ?? `${last.chatName} needs you`).slice(0, 160),
            body: `${reader.label}, ${last.chatName}: ${result.reason}`.slice(0, 300),
            url: null,
            dedupe_key: `${last.chat}:triage:${last.at.slice(0, 10)}`,
          });
        }
      }

      // Move the cursor past everything handled. If we stopped early, stop just before the first
      // message of the first chat we didn't get to, so it's read again next poll.
      if (stopped) {
        const pending = chats.filter((l) => !handled.has(l[0].chat)).map((l) => l[0].pk);
        const firstPending = pending.length ? Math.min(...pending) : null;
        lastDone = firstPending !== null ? firstPending - 1 : msgs[msgs.length - 1].pk;
        if (cursor !== null) lastDone = Math.max(lastDone, cursor);
      } else {
        lastDone = msgs[msgs.length - 1].pk;
        if (msgs.length < BATCH) store.setState(statKey, stat);
      }
      store.setState(cursorKey, String(lastDone));
      return `${msgs.length} message(s), ${calls} chat(s) read by the model, ${tasks} task(s), ${fulfilled} sent message(s) matched${stopped ? ", rest next time" : ""}`;
    },
  };
}
