import type { GoogleAuth } from "./auth.js";
import type { Connector } from "../types.js";
import type { GmailMessage } from "./gmail.js";
import { fulfilSent } from "../../completion/sent.js";

const API = "https://gmail.googleapis.com/gmail/v1/users/me";
const PER_POLL = 40;

interface Part {
  filename?: string;
  parts?: Part[];
}

function header(msg: GmailMessage, name: string): string {
  return msg.payload?.headers?.find((h) => h.name.toLowerCase() === name.toLowerCase())?.value ?? "";
}

/** "Sam Lee <sam@x.com>, jo@y.com" -> ["Sam Lee <sam@x.com>", "jo@y.com"] */
export function splitRecipients(v: string): string[] {
  return v
    .split(/,(?=(?:[^"]*"[^"]*")*[^"]*$)/)
    .map((s) => s.trim())
    .filter(Boolean);
}

export function attachmentNames(msg: GmailMessage): string[] {
  const out: string[] = [];
  const walk = (p: Part | undefined) => {
    if (!p) return;
    if (p.filename) out.push(p.filename);
    p.parts?.forEach(walk);
  };
  walk(msg.payload as Part | undefined);
  return out;
}

/**
 * Reads what Scott sent (headers, snippet and attachment names only; nothing is stored) and
 * marks the promises and "reply to …" tasks those emails fulfil. Read-only like the inbox reader.
 */
export function gmailSentConnector(
  auth: GoogleAuth,
  opts: { intervalMs: number; tz?: () => string },
): Connector {
  return {
    id: "google.gmail.sent",
    intervalMs: opts.intervalMs,
    enabled: () => auth.connected,
    async poll(ctx) {
      const { store } = ctx;
      // Start 3 days back on first run; afterwards from the newest sent mail seen (seconds).
      const since = Number(store.getState("gmail.sent.after") ?? Math.floor(ctx.now().getTime() / 1000 - 3 * 86400));
      const u = new URL(`${API}/messages`);
      u.search = new URLSearchParams({ q: `in:sent after:${since}`, maxResults: String(PER_POLL) }).toString();
      const page = await auth.fetchJson<{ messages?: Array<{ id: string }> }>(u);
      const ids = (page.messages ?? []).map((m) => m.id).reverse(); // oldest first
      let newest = since;
      let matched = 0;
      for (const id of ids) {
        if (store.getState(`gmail.sent.seen:${id}`)) continue;
        const msg = await auth.fetchJson<GmailMessage>(
          `${API}/messages/${id}?format=full&fields=id,threadId,snippet,internalDate,payload(headers,filename,parts(filename,parts(filename)))`,
        );
        const at = new Date(Number(msg.internalDate ?? Date.now()));
        newest = Math.max(newest, Math.floor(at.getTime() / 1000));
        const hit = fulfilSent(
          store,
          ctx.alerts,
          {
            source: "gmail.sent",
            ref: `gmail:${msg.id}`,
            to: [...splitRecipients(header(msg, "To")), ...splitRecipients(header(msg, "Cc"))],
            subject: header(msg, "Subject"),
            text: msg.snippet ?? "",
            attachments: attachmentNames(msg),
            threadId: msg.threadId,
            at: at.toISOString(),
            url: `https://mail.google.com/mail/u/0/#sent/${msg.threadId}`,
          },
          ctx.now(),
          { tz: opts.tz?.() },
        );
        if (hit) matched++;
        store.setState(`gmail.sent.seen:${id}`, "1");
      }
      store.setState("gmail.sent.after", String(newest));
      return `${ids.length} sent message(s) checked, ${matched} matched a promise or reply`;
    },
  };
}
