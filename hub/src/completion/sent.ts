import type { Store, Task } from "../db.js";
import type { Alerts } from "../sync/alerts.js";
import { jaccard } from "../memory/commitments.js";
import { normaliseTitle } from "../agent/apply-triage.js";
import { propose } from "./store.js";

/** Something Scott sent: an email, a WhatsApp message, an iMessage. The text is only used here, never stored. */
export interface SentThing {
  source: "gmail.sent" | "whatsapp.sent" | "imessage.sent";
  /** Stable id of the message in its source. */
  ref: string;
  /** Who it went to: names and/or addresses. */
  to: string[];
  subject?: string | null;
  text?: string | null;
  attachments?: string[];
  /** Gmail thread, to recognise "reply to …" tasks that came from the same conversation. */
  threadId?: string | null;
  at: string;
  url?: string | null;
}

/** Tasks that are done by sending something. */
const SEND_VERB = /^(send|reply|respond|answer|email|e-mail|message|text|whatsapp|forward|share|return|get back|tell|let|confirm|update|ask|follow up|chase|submit .* to)\b/i;
const STOP = new Set(["send", "reply", "respond", "answer", "email", "message", "text", "whatsapp", "forward", "share", "return", "get", "back", "tell", "let", "know", "confirm", "update", "ask", "follow", "up", "to", "about", "re", "fw", "fwd", "with", "for", "and", "on", "of", "in", "me", "him", "her", "them", "at", "by", "it", "is", "be", "do", "go", "my", "we", "us", "an", "or", "so", "no", "if", "the", "you", "your"]);

/** Names and address local parts, lower case (names from 2 letters, like "Jo"). */
export function recipientKeys(to: string[]): Set<string> {
  const out = new Set<string>();
  for (const raw of to) {
    const s = raw.toLowerCase();
    const addr = s.match(/([a-z0-9._%+-]+)@/);
    if (addr) for (const p of addr[1].split(/[._+-]/)) if (p.length >= 3 && !/^\d+$/.test(p)) out.add(p);
    const name = s.replace(/<[^>]*>|"|[^\p{L}\s]/gu, " ").trim();
    for (const w of name.split(/\s+/)) if (w.length >= 2 && !STOP.has(w)) out.add(w);
  }
  return out;
}

const words = (s: string) => normaliseTitle(s).split(" ").filter((w) => w.length >= 2 && !STOP.has(w));

function whoMatches(task: Task, who: string | null, keys: Set<string>): boolean {
  const hay = new Set([...words(task.title), ...(who ? words(who) : [])]);
  for (const k of keys) if (hay.has(k)) return true;
  return false;
}

interface Candidate {
  task: Task;
  commitmentId: number | null;
  confidence: number;
  why: string;
}

/**
 * Closes (or asks about) the promise or "reply to …" task that a sent message fulfils.
 * - Same Gmail thread as the mail that created a reply task: sure.
 * - Right person and the content matches (subject, attachment names, words): sure.
 * - Right person only: asks.
 */
export function fulfilSent(store: Store, alerts: Alerts | null, s: SentThing, now: Date, opts: { tz?: string } = {}): number | null {
  const keys = recipientKeys(s.to);
  const content = [s.subject ?? "", ...(s.attachments ?? []), (s.text ?? "").slice(0, 400)].join(" ");
  const commitments = new Map<number, { id: number; who: string | null }>();
  try {
    for (const c of store.memory.commitments({ status: "open", limit: 500 })) if (c.task_id) commitments.set(c.task_id, { id: c.id, who: c.who });
  } catch {
    // life memory not set up (older database or tests)
  }
  const cands: Candidate[] = [];
  for (const t of store.openTasks()) {
    const c = commitments.get(t.id) ?? null;
    const sendy = SEND_VERB.test(t.title.trim());
    if (!sendy && !c) continue;
    const sameThread = Boolean(s.threadId && t.url?.endsWith(`/${s.threadId}`));
    if (sameThread && /^(reply|respond|answer|get back|confirm)/i.test(t.title.trim())) {
      cands.push({ task: t, commitmentId: c?.id ?? null, confidence: 0.92, why: "same conversation" });
      continue;
    }
    if (!whoMatches(t, c?.who ?? null, keys)) continue;
    const rest = words(t.title).filter((w) => !keys.has(w)).join(" ");
    const overlap = rest ? jaccard(rest, content) : 0;
    const fileHit = (s.attachments ?? []).some((a) => words(a).some((w) => rest.split(" ").includes(w)));
    if (overlap >= 0.34 || fileHit) cands.push({ task: t, commitmentId: c?.id ?? null, confidence: 0.9, why: fileHit ? "attachment" : "content" });
    else if (sendy) cands.push({ task: t, commitmentId: c?.id ?? null, confidence: 0.6, why: "recipient" });
  }
  if (!cands.length) return null;
  cands.sort((a, b) => b.confidence - a.confidence);
  const top = cands[0];
  // Two equally good matches: ask about the first rather than close either.
  const tie = cands.length > 1 && cands[1].confidence === top.confidence;
  const confidence = tie ? Math.min(top.confidence, 0.6) : top.confidence;
  const quote = s.subject ? `You sent "${s.subject.slice(0, 100)}" to ${s.to[0] ?? "them"}` : `You messaged ${s.to[0] ?? "them"}: "${(s.text ?? "").slice(0, 100)}"`;
  propose(
    store,
    alerts,
    { task_id: top.task.id, commitment_id: top.commitmentId, source: s.source, kind: "sent", quote, url: s.url ?? null, ref: s.ref, confidence },
    now,
    { tz: opts.tz },
  );
  return top.task.id;
}
