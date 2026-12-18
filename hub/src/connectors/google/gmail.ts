import type { GoogleAuth } from "./auth.js";
import type { Connector, SyncContext } from "../types.js";
import { type MailFacts, prefilterMail, RULE_LABEL, ruleSeverity, type UrgentRule } from "../../sync/prefilter.js";

const API = "https://gmail.googleapis.com/gmail/v1/users/me";
const BACKFILL_QUERY = "in:inbox newer_than:14d";
const BACKFILL_MAX = 200;
const FETCH_PER_POLL = 100;
const BODY_CHARS = 2000;
/** Mail older than this is stored and triaged, but never pops up a notification. */
const NOTIFY_WINDOW_MS = 48 * 3600_000;

interface Header {
  name: string;
  value: string;
}
interface Part {
  mimeType?: string;
  body?: { data?: string; size?: number };
  parts?: Part[];
  headers?: Header[];
}
export interface GmailMessage {
  id: string;
  threadId: string;
  labelIds?: string[];
  snippet?: string;
  internalDate?: string;
  payload?: Part;
}

function header(msg: GmailMessage, name: string): string {
  return msg.payload?.headers?.find((h) => h.name.toLowerCase() === name.toLowerCase())?.value ?? "";
}

function decode(data: string): string {
  return Buffer.from(data.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
}

export function htmlToText(html: string): string {
  return html
    .replace(/<(style|script)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<br\s*\/?>|<\/(p|div|tr|li|h\d)>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]+/g, " ")
    .replace(/\n\s*\n+/g, "\n")
    .trim();
}

/** Plain-text body of a message: text/plain if present, otherwise stripped HTML. */
export function extractBody(payload: Part | undefined): string {
  let plain = "";
  let html = "";
  const walk = (p: Part | undefined) => {
    if (!p) return;
    if (p.mimeType === "text/plain" && p.body?.data && !plain) plain = decode(p.body.data);
    else if (p.mimeType === "text/html" && p.body?.data && !html) html = decode(p.body.data);
    p.parts?.forEach(walk);
  };
  walk(payload);
  const text = plain.trim() ? plain : htmlToText(html);
  return text.replace(/\r/g, "").replace(/\n{3,}/g, "\n\n").trim().slice(0, BODY_CHARS);
}

function addresses(v: string): string[] {
  return (v.match(/[^\s<>,;"]+@[^\s<>,;"]+/g) ?? []).map((a) => a.toLowerCase());
}

export function mailFacts(msg: GmailMessage): MailFacts {
  return {
    from: header(msg, "From"),
    to: addresses(header(msg, "To")),
    subject: header(msg, "Subject"),
    snippet: msg.snippet ?? "",
    labels: msg.labelIds ?? [],
    listUnsubscribe: header(msg, "List-Unsubscribe") !== "",
    precedenceBulk: /bulk|list/i.test(header(msg, "Precedence")),
  };
}

export function gmailConnector(
  auth: GoogleAuth,
  opts: { intervalMs: number; universityDomains: string[] },
): Connector {
  return {
    id: "google.gmail",
    intervalMs: opts.intervalMs,
    enabled: () => auth.connected,
    async poll(ctx) {
      const { store } = ctx;
      let owner = store.getState("gmail.owner") ?? "";
      const startId = store.getState("gmail.historyId");
      let ids: string[] = [];
      let nextHistoryId: string | null = null;
      let mode = "incremental";

      if (startId) {
        try {
          let pageToken: string | undefined;
          do {
            const u = new URL(`${API}/history`);
            u.search = new URLSearchParams({
              startHistoryId: startId,
              historyTypes: "messageAdded",
              labelId: "INBOX",
              maxResults: "500",
              ...(pageToken ? { pageToken } : {}),
            }).toString();
            const page = await auth.fetchJson<{
              history?: Array<{ messagesAdded?: Array<{ message: { id: string } }> }>;
              historyId?: string;
              nextPageToken?: string;
            }>(u);
            for (const h of page.history ?? []) for (const a of h.messagesAdded ?? []) ids.push(a.message.id);
            nextHistoryId = page.historyId ?? nextHistoryId;
            pageToken = page.nextPageToken;
          } while (pageToken);
        } catch (err) {
          // History ids expire after about a week offline; fall back to a fresh backfill.
          if ((err as { status?: number }).status !== 404) throw err;
          ids = [];
          store.deleteState("gmail.historyId");
          mode = "backfill (history expired)";
        }
      }

      if (!store.getState("gmail.historyId")) {
        if (mode === "incremental") mode = "backfill";
        const profile = await auth.fetchJson<{ emailAddress: string; historyId: string }>(`${API}/profile`);
        owner = profile.emailAddress.toLowerCase();
        store.setState("gmail.owner", owner);
        nextHistoryId = profile.historyId;
        let pageToken: string | undefined;
        do {
          const u = new URL(`${API}/messages`);
          u.search = new URLSearchParams({
            q: BACKFILL_QUERY,
            maxResults: "100",
            ...(pageToken ? { pageToken } : {}),
          }).toString();
          const page = await auth.fetchJson<{ messages?: Array<{ id: string }>; nextPageToken?: string }>(u);
          ids.push(...(page.messages ?? []).map((m) => m.id));
          pageToken = ids.length < BACKFILL_MAX ? page.nextPageToken : undefined;
        } while (pageToken);
      }

      const fresh = [...new Set(ids)].filter((id) => !store.getItem("google", "mail", id));
      const batch = fresh.slice(0, FETCH_PER_POLL);
      let urgent = 0;
      for (const id of batch) {
        const msg = await auth.fetchJson<GmailMessage>(`${API}/messages/${id}?format=full`);
        if (ingestMessage(ctx, msg, owner, opts.universityDomains)) urgent++;
      }
      // Only move the cursor once everything up to it is stored; leftovers come next poll.
      if (nextHistoryId && fresh.length <= FETCH_PER_POLL) store.setState("gmail.historyId", nextHistoryId);
      return `${mode}: ${batch.length} new message(s), ${urgent} urgent, ${fresh.length - batch.length} left for next poll`;
    },
  };
}

/** Stores one message, runs the pre-filter and raises an alert for urgent mail. Returns true if urgent. */
export function ingestMessage(ctx: SyncContext, msg: GmailMessage, owner: string, universityDomains: string[]): boolean {
  const facts = mailFacts(msg);
  const pf = prefilterMail(facts, owner, universityDomains);
  const occurredAt = new Date(Number(msg.internalDate ?? Date.now())).toISOString();
  const url = `https://mail.google.com/mail/u/0/#all/${msg.threadId}`;
  const { item } = ctx.store.upsertItem({
    provider: "google",
    kind: "mail",
    ext_id: msg.id,
    thread_id: msg.threadId,
    title: facts.subject || "(no subject)",
    sender: facts.from,
    snippet: facts.snippet,
    body: pf.verdict === "skip" ? null : extractBody(msg.payload),
    url,
    occurred_at: occurredAt,
    labels: facts.labels,
    verdict: pf.verdict,
    rule: pf.rule,
  });
  if (pf.verdict !== "urgent" || !pf.rule) return false;
  const rule = pf.rule as UrgentRule;
  const old = ctx.now().getTime() - new Date(occurredAt).getTime() > NOTIFY_WINDOW_MS;
  ctx.alerts.raise({
    kind: rule,
    severity: ruleSeverity(rule),
    title: `${RULE_LABEL[rule]}: ${facts.subject || "(no subject)"}`.slice(0, 160),
    body: `${senderName(facts.from)} - ${facts.snippet}`.slice(0, 300),
    url,
    item_id: item.id,
    dedupe_key: `mail:${msg.threadId}:${rule}`,
    silent: old,
  });
  return true;
}

function senderName(from: string): string {
  const m = from.match(/^\s*"?([^"<]+?)"?\s*</);
  return (m?.[1] ?? from).trim();
}
