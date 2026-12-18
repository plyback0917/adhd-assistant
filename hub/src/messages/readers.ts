import path from "node:path";
import Database from "better-sqlite3";
import { Unavailable } from "../bootstrap/job.js";
import { type MacEnv, FDA_NOTE, columns, openCopy, requireMac } from "../bootstrap/sources/mac/env.js";
import { appleTime, decodeAttributedBody, toAppleNs } from "../bootstrap/sources/mac/imessage.js";

/** One chat message, held in memory for a single poll. Never written to the hub's database. */
export interface ChatMessage {
  source: "whatsapp" | "imessage";
  /** Row id in the app's own database: the poll cursor. */
  pk: number;
  /** Stable id for evidence and task keys. */
  ref: string;
  chat: string;
  chatName: string;
  group: boolean;
  fromMe: boolean;
  /** Who wrote it (for groups) or who it's with (one-to-one). */
  sender: string | null;
  at: string;
  text: string;
}

export interface ChatReader {
  source: "whatsapp" | "imessage";
  label: string;
  /** The database file; its (and its -wal's) change time decides whether a poll reads anything. */
  file(): string;
  /** Messages after the cursor (oldest first), or from `since` on the first run. */
  read(cursor: number | null, since: Date, limit: number): ChatMessage[];
}

/**
 * Opens an app's database read-only in place for one short query (no copy, so polling every few
 * minutes doesn't churn the disk). If that fails (locked, odd journal mode) it falls back to the
 * private copy the first-launch sweep uses.
 */
function withDb<T>(env: MacEnv, file: string, missing: string, fn: (db: Database.Database) => T): T {
  requireMac(env);
  if (!env.exists(file)) {
    try {
      env.readdir(path.dirname(file));
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code === "EPERM" || code === "EACCES") throw new Unavailable(FDA_NOTE);
    }
    throw new Unavailable(missing);
  }
  let db: Database.Database | null = null;
  try {
    db = new Database(file, { readonly: true, fileMustExist: true, timeout: 2000 });
    return fn(db);
  } catch (err) {
    if (err instanceof Unavailable) throw err;
    db?.close();
    db = null;
    const { db: copy, close } = openCopy(env, file, missing);
    try {
      return fn(copy);
    } finally {
      close();
    }
  } finally {
    db?.close();
  }
}

/** Core Data time: seconds since 2001-01-01 UTC. */
const coreDate = (secs: number) => new Date(Date.UTC(2001, 0, 1) + secs * 1000);
const toCoreDate = (d: Date) => (d.getTime() - Date.UTC(2001, 0, 1)) / 1000;

export const WHATSAPP_DB = "Library/Group Containers/group.net.whatsapp.WhatsApp.shared/ChatStorage.sqlite";

/**
 * The WhatsApp Mac app's own message store. Private chats (session type 0) and groups (1);
 * broadcast lists and status updates are skipped. The schema drifts between releases, so the
 * columns are checked first.
 */
export function whatsappReader(env: MacEnv): ChatReader {
  const file = () => path.join(env.home, WHATSAPP_DB);
  return {
    source: "whatsapp",
    label: "WhatsApp",
    file,
    read(cursor, since, limit) {
      return withDb(env, file(), "WhatsApp isn't installed on this Mac", (db) => {
        const m = columns(db, "ZWAMESSAGE");
        const s = columns(db, "ZWACHATSESSION");
        const need = ["Z_PK", "ZTEXT", "ZISFROMME", "ZMESSAGEDATE", "ZCHATSESSION"];
        if (!need.every((c) => m.includes(c)) || !["Z_PK", "ZPARTNERNAME", "ZSESSIONTYPE"].every((c) => s.includes(c))) {
          throw new Unavailable("Unknown WhatsApp format");
        }
        const hasMember = columns(db, "ZWAGROUPMEMBER").includes("ZCONTACTNAME") && m.includes("ZGROUPMEMBER");
        const stanza = m.includes("ZSTANZAID") ? "m.ZSTANZAID" : "NULL";
        const push = m.includes("ZPUSHNAME") ? "m.ZPUSHNAME" : "NULL";
        const where = cursor === null ? "m.ZMESSAGEDATE >= ?" : "m.Z_PK > ?";
        const rows = db
          .prepare(
            `SELECT m.Z_PK pk, m.ZTEXT text, m.ZISFROMME me, m.ZMESSAGEDATE at, ${stanza} stanza, ${push} push,
                    s.Z_PK chat, s.ZPARTNERNAME partner, s.ZSESSIONTYPE type
                    ${hasMember ? ", gm.ZCONTACTNAME member" : ", NULL member"}
             FROM ZWAMESSAGE m JOIN ZWACHATSESSION s ON s.Z_PK = m.ZCHATSESSION
             ${hasMember ? "LEFT JOIN ZWAGROUPMEMBER gm ON gm.Z_PK = m.ZGROUPMEMBER" : ""}
             WHERE ${where} AND s.ZSESSIONTYPE IN (0, 1) AND m.ZTEXT IS NOT NULL AND m.ZTEXT != ''
             ORDER BY m.Z_PK LIMIT ?`,
          )
          .all(cursor === null ? toCoreDate(since) : cursor, limit) as Array<{
          pk: number;
          text: string;
          me: number;
          at: number;
          stanza: string | null;
          push: string | null;
          chat: number;
          partner: string | null;
          type: number;
          member: string | null;
        }>;
        return rows.map((r) => {
          const group = r.type === 1;
          const chatName = r.partner || (group ? "a group" : "someone");
          return {
            source: "whatsapp" as const,
            pk: r.pk,
            ref: `whatsapp:${r.stanza ?? r.pk}`,
            chat: `whatsapp:${r.chat}`,
            chatName,
            group,
            fromMe: r.me === 1,
            sender: r.me === 1 ? null : group ? (r.member || r.push || null) : chatName,
            at: coreDate(r.at).toISOString(),
            text: r.text,
          };
        });
      });
    },
  };
}

/** Messages (iMessage and SMS) as it arrives, with its own cursor (the first-launch sweep keeps another). */
export function imessageReader(env: MacEnv, names: (handle: string) => string | null = () => null): ChatReader {
  const file = () => path.join(env.home, "Library/Messages/chat.db");
  return {
    source: "imessage",
    label: "Messages",
    file,
    read(cursor, since, limit) {
      return withDb(env, file(), "Messages isn't set up on this Mac", (db) => {
        const cols = columns(db, "message");
        if (!cols.includes("date") || !cols.includes("handle_id")) throw new Unavailable("Unknown Messages format");
        const hasBody = cols.includes("attributedBody");
        const where = cursor === null ? "m.date >= ?" : "m.ROWID > ?";
        const rows = db
          .prepare(
            `SELECT m.ROWID pk, m.guid guid, m.text, ${hasBody ? "m.attributedBody" : "NULL"} body, m.date, m.is_from_me me,
                    h.id handle, cmj.chat_id chat, c.display_name chat_name,
                    (SELECT COUNT(*) FROM chat_handle_join chj WHERE chj.chat_id = cmj.chat_id) members
             FROM message m
             LEFT JOIN handle h ON h.ROWID = m.handle_id
             LEFT JOIN chat_message_join cmj ON cmj.message_id = m.ROWID
             LEFT JOIN chat c ON c.ROWID = cmj.chat_id
             WHERE ${where} ORDER BY m.ROWID LIMIT ?`,
          )
          .all(cursor === null ? toAppleNs(since) : cursor, limit) as Array<{
          pk: number;
          guid: string | null;
          text: string | null;
          body: Buffer | null;
          date: number;
          me: number;
          handle: string | null;
          chat: number | null;
          chat_name: string | null;
          members: number;
        }>;
        const out: ChatMessage[] = [];
        for (const r of rows) {
          const text = r.text ?? decodeAttributedBody(r.body);
          if (!text?.trim()) continue;
          const group = (r.members ?? 0) > 1;
          const who = r.handle ? (names(r.handle) ?? r.handle) : null;
          out.push({
            source: "imessage",
            pk: r.pk,
            ref: `imessage:${r.guid ?? r.pk}`,
            chat: `imessage:${r.chat ?? r.handle ?? r.pk}`,
            chatName: group ? r.chat_name || "a group chat" : (who ?? "someone"),
            group,
            fromMe: r.me === 1,
            sender: r.me === 1 ? null : who,
            at: appleTime(r.date).toISOString(),
            text,
          });
        }
        // Keep the cursor moving past rows with no text (reactions, attachments).
        if (rows.length && (!out.length || out[out.length - 1].pk !== rows[rows.length - 1].pk)) {
          out.push({ ...(out[out.length - 1] ?? EMPTY), pk: rows[rows.length - 1].pk, text: "", ref: `imessage:skip:${rows[rows.length - 1].pk}` });
        }
        return out;
      });
    },
  };
}

const EMPTY: ChatMessage = { source: "imessage", pk: 0, ref: "", chat: "", chatName: "", group: false, fromMe: false, sender: null, at: new Date(0).toISOString(), text: "" };
