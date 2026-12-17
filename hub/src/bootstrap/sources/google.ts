import type { GoogleAuth } from "../../connectors/google/auth.js";
import { type GmailMessage, mailFacts } from "../../connectors/google/gmail.js";
import { prefilterMail } from "../../sync/prefilter.js";
import { type Job, type SweepRecord, Unavailable } from "../job.js";

const GMAIL = "https://gmail.googleapis.com/gmail/v1/users/me";
const CAL = "https://www.googleapis.com/calendar/v3";
const DRIVE = "https://www.googleapis.com/drive/v3";
const PEOPLE = "https://people.googleapis.com/v1";
const TASKS = "https://tasks.googleapis.com/tasks/v1";

export const SCOPE = {
  contacts: "https://www.googleapis.com/auth/contacts.readonly",
  otherContacts: "https://www.googleapis.com/auth/contacts.other.readonly",
  tasks: "https://www.googleapis.com/auth/tasks.readonly",
};

function need(auth: GoogleAuth, scope?: string) {
  if (!auth.configured) throw new Unavailable("Google isn't set up on this Mac yet");
  if (!auth.connected) throw new Unavailable(auth.status() === "reauth" ? "Reconnect Google" : "Connect Google");
  if (scope) {
    const g = auth.grantedScopes();
    if (g && !g.includes(scope)) throw new Unavailable("Reconnect Google once to add this");
  }
}

/** API errors that mean "not allowed" (scope or API not enabled) rather than "try again". */
function permissionError(err: unknown, what: string): never {
  const status = (err as { status?: number }).status;
  const msg = String((err as Error).message ?? "");
  if (status === 403 && /has not been used|is disabled|SERVICE_DISABLED|accessNotConfigured/i.test(msg)) {
    throw new Unavailable(`${what} API is off in the Google Cloud project`);
  }
  if (status === 403 && /insufficient|scope/i.test(msg)) throw new Unavailable("Reconnect Google once to add this");
  throw err;
}

const addr = (v: string) => (v.match(/[^\s<>,;"]+@[^\s<>,;"]+/g) ?? []).map((a) => a.toLowerCase());
const nameOf = (v: string) => v.replace(/<[^>]*>/, "").replace(/"/g, "").trim() || null;
const iso = (d: Date) => d.toISOString();
const monthsAgo = (now: Date, m: number) => new Date(now.getTime() - m * 30 * 86400_000);

async function pool<T, R>(items: T[], n: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let i = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, items.length) }, async () => {
      while (i < items.length) {
        const k = i++;
        out[k] = await fn(items[k]);
      }
    }),
  );
  return out;
}

// ---------------- Gmail: 12 months, headers and snippet only ----------------

export interface GmailCursor {
  pageToken?: string | null;
  pending?: string[];
  listed?: number;
  fetched?: number;
  listDone?: boolean;
  owner?: string;
  since?: number; // epoch seconds of the newest message seen (for the weekly refresh)
  newest?: number;
}

export function gmailSweep(auth: GoogleAuth, opts: { universityDomains: string[]; max?: number; months?: number }): Job<GmailCursor> {
  const max = opts.max ?? 15000;
  return {
    id: "gmail",
    label: "Gmail (last 12 months)",
    kind: "source",
    async step(ctx, c, mode) {
      need(auth);
      const cur: GmailCursor = { pending: [], listed: 0, fetched: 0, ...c };
      if (!cur.owner) {
        const p = await auth.fetchJson<{ emailAddress: string; messagesTotal?: number }>(`${GMAIL}/profile`);
        cur.owner = p.emailAddress.toLowerCase();
        ctx.store.setState("gmail.owner", cur.owner);
      }
      // List ids page by page, then fetch metadata in small batches.
      if (!cur.listDone && (cur.pending?.length ?? 0) < 200) {
        const after = ctx.incremental && cur.newest ? ` after:${cur.newest}` : ` newer_than:${opts.months ?? 12}m`;
        const u = new URL(`${GMAIL}/messages`);
        u.search = new URLSearchParams({
          q: `${after.trim()} -category:promotions -category:social -in:chats -in:spam -in:trash`,
          maxResults: "500",
          includeSpamTrash: "false",
          ...(cur.pageToken ? { pageToken: cur.pageToken } : {}),
        }).toString();
        let page: { messages?: Array<{ id: string }>; nextPageToken?: string; resultSizeEstimate?: number };
        try {
          page = await auth.fetchJson(u);
        } catch (err) {
          if ((err as { status?: number }).status === 400 && cur.pageToken) {
            cur.pageToken = null; // stale page token: list again, upserts make it safe
            return { cursor: cur, done: cur.fetched ?? 0, finished: false };
          }
          throw err;
        }
        const ids = (page.messages ?? []).map((m) => m.id);
        cur.pending = [...(cur.pending ?? []), ...ids];
        cur.listed = (cur.listed ?? 0) + ids.length;
        cur.pageToken = page.nextPageToken ?? null;
        if (!page.nextPageToken || (cur.listed ?? 0) >= max) cur.listDone = true;
      }
      const batch = (cur.pending ?? []).slice(0, mode === "full" ? 25 : 8);
      const msgs = await pool(batch, 4, (id) => {
        const u = new URL(`${GMAIL}/messages/${id}`);
        u.searchParams.set("format", "metadata");
        for (const h of ["From", "To", "Cc", "Subject", "Date", "List-Unsubscribe", "Precedence", "In-Reply-To"]) {
          u.searchParams.append("metadataHeaders", h);
        }
        return auth.fetchJson<GmailMessage>(u).catch((err) => {
          if ((err as { status?: number }).status === 404) return null; // deleted since listing
          throw err;
        });
      });
      const records: SweepRecord[] = [];
      for (const m of msgs) {
        if (!m) continue;
        const f = mailFacts(m);
        const out = (m.labelIds ?? []).includes("SENT");
        const pre = prefilterMail(f, cur.owner ?? "", opts.universityDomains);
        const bulk = pre.verdict === "skip" || f.listUnsubscribe || f.precedenceBulk;
        const at = m.internalDate ? iso(new Date(Number(m.internalDate))) : iso(ctx.now());
        const toAll = [...f.to, ...addr(headerOf(m, "Cc"))];
        cur.newest = Math.max(cur.newest ?? 0, Math.floor(Date.parse(at) / 1000));
        records.push({
          source: "gmail",
          kind: "mail",
          ref: m.id,
          at,
          thread: m.threadId,
          direction: out ? "out" : "in",
          who: out ? (toAll[0] ?? null) : (addr(f.from)[0] ?? null),
          title: f.subject,
          // Snippets are only kept until the sweep finishes, and only for personal mail.
          snippet: bulk ? null : f.snippet,
          meta: {
            name: out ? null : nameOf(f.from),
            to: toAll.slice(0, 10),
            to_me: !out && toAll.includes(cur.owner ?? ""),
            labels: m.labelIds ?? [],
            bulk,
            rule: pre.rule ?? null,
            from_domain: (addr(f.from)[0] ?? "").split("@")[1] ?? null,
          },
        });
      }
      ctx.stage(records);
      cur.pending = (cur.pending ?? []).slice(batch.length);
      cur.fetched = (cur.fetched ?? 0) + batch.length;
      const finished = Boolean(cur.listDone) && (cur.pending?.length ?? 0) === 0;
      const fetched = cur.fetched ?? 0;
      const listed = cur.listed ?? null;
      if (finished) {
        // Next (weekly) run only looks at mail newer than this one.
        cur.listDone = false;
        cur.pageToken = null;
        cur.listed = 0;
        cur.fetched = 0;
      }
      return {
        cursor: cur,
        done: fetched,
        total: finished ? fetched : cur.listDone ? listed : null,
        finished,
      };
    },
  };
}

function headerOf(m: GmailMessage, name: string) {
  return m.payload?.headers?.find((h) => h.name.toLowerCase() === name.toLowerCase())?.value ?? "";
}

// ---------------- Calendar: 6 months back, 6 months ahead ----------------

interface CalCursor {
  calendars?: Array<{ id: string; summary: string; primary?: boolean }>;
  idx?: number;
  pageToken?: string | null;
  done?: number;
  updatedMin?: string;
}

interface GEvent {
  id: string;
  status?: string;
  summary?: string;
  location?: string;
  start?: { dateTime?: string; date?: string };
  end?: { dateTime?: string; date?: string };
  recurringEventId?: string;
  organizer?: { email?: string; self?: boolean };
  attendees?: Array<{ email?: string; displayName?: string; self?: boolean; responseStatus?: string }>;
  updated?: string;
}

export function calendarSweep(auth: GoogleAuth): Job<CalCursor> {
  return {
    id: "calendar",
    label: "Google Calendar (6 months back and ahead)",
    kind: "source",
    async step(ctx, c) {
      need(auth);
      const cur: CalCursor = { idx: 0, done: 0, ...c };
      const now = ctx.now();
      if (!cur.calendars) {
        const list = await auth.fetchJson<{ items?: Array<{ id: string; summary?: string; primary?: boolean; accessRole?: string }> }>(
          `${CAL}/users/me/calendarList?minAccessRole=reader&maxResults=250`,
        );
        cur.calendars = (list.items ?? [])
          // Holiday and birthday calendars add noise, not routines.
          .filter((x) => !/#holiday@|#contacts@|addressbook#/.test(x.id))
          .map((x) => ({ id: x.id, summary: x.summary ?? x.id, primary: x.primary }));
        cur.idx = 0;
      }
      const cal = cur.calendars[cur.idx ?? 0];
      if (!cal) {
        const next: CalCursor = { updatedMin: iso(now), done: 0 };
        return { cursor: next, done: cur.done ?? 0, total: cur.done ?? 0, finished: true };
      }
      const u = new URL(`${CAL}/calendars/${encodeURIComponent(cal.id)}/events`);
      u.search = new URLSearchParams({
        singleEvents: "true",
        maxResults: "250",
        timeMin: iso(new Date(now.getTime() - 180 * 86400_000)),
        timeMax: iso(new Date(now.getTime() + 180 * 86400_000)),
        fields:
          "nextPageToken,items(id,status,summary,location,start,end,recurringEventId,organizer(email,self),attendees(email,displayName,self,responseStatus),updated)",
        ...(ctx.incremental && cur.updatedMin ? { updatedMin: cur.updatedMin } : {}),
        ...(cur.pageToken ? { pageToken: cur.pageToken } : {}),
      }).toString();
      const page = await auth.fetchJson<{ items?: GEvent[]; nextPageToken?: string }>(u);
      const records: SweepRecord[] = [];
      for (const e of page.items ?? []) {
        if (e.status === "cancelled") continue;
        const start = e.start?.dateTime ?? (e.start?.date ? `${e.start.date}T00:00:00Z` : null);
        if (!start) continue;
        const mine = e.attendees?.find((a) => a.self);
        if (mine?.responseStatus === "declined") continue;
        records.push({
          source: "calendar",
          kind: "event",
          ref: `${cal.id}:${e.id}`,
          at: new Date(start).toISOString(),
          thread: e.recurringEventId ?? null,
          who: e.organizer?.self ? null : (e.organizer?.email?.toLowerCase() ?? null),
          title: e.summary ?? "(no title)",
          meta: {
            calendar: cal.summary,
            all_day: Boolean(e.start?.date),
            end: e.end?.dateTime ?? e.end?.date ?? null,
            local_start: e.start?.dateTime ?? e.start?.date ?? null,
            location: e.location ?? null,
            attendees: (e.attendees ?? []).filter((a) => !a.self && a.email).slice(0, 15).map((a) => ({ email: a.email!.toLowerCase(), name: a.displayName ?? null })),
          },
        });
      }
      ctx.stage(records);
      cur.done = (cur.done ?? 0) + records.length;
      if (page.nextPageToken) cur.pageToken = page.nextPageToken;
      else {
        cur.pageToken = null;
        cur.idx = (cur.idx ?? 0) + 1;
      }
      return { cursor: cur, done: cur.done, total: null, finished: false, note: `${cur.idx}/${cur.calendars.length} calendars` };
    },
  };
}

// ---------------- Drive: file list, 12 months ----------------

interface DriveCursor {
  pageToken?: string | null;
  done?: number;
  since?: string;
  parents?: string[];
  phase?: "files" | "parents";
}

interface DFile {
  id: string;
  name: string;
  mimeType: string;
  parents?: string[];
  modifiedTime?: string;
  modifiedByMeTime?: string;
  viewedByMeTime?: string;
  shared?: boolean;
  webViewLink?: string;
  owners?: Array<{ emailAddress?: string; displayName?: string; me?: boolean }>;
  sharingUser?: { emailAddress?: string; displayName?: string };
}

export function driveSweep(auth: GoogleAuth, opts: { max?: number } = {}): Job<DriveCursor> {
  const max = opts.max ?? 3000;
  return {
    id: "drive",
    label: "Google Drive files",
    kind: "source",
    async step(ctx, c) {
      need(auth);
      const cur: DriveCursor = { done: 0, phase: "files", parents: [], ...c };
      const now = ctx.now();
      if (cur.phase === "parents") {
        // Folder names group files into projects. A few at a time.
        const ids = (cur.parents ?? []).slice(0, 20);
        const folders = await pool(ids, 4, (id) =>
          auth.fetchJson<{ id: string; name: string }>(`${DRIVE}/files/${encodeURIComponent(id)}?fields=id,name`).catch(() => null),
        );
        ctx.stage(
          folders.filter((f): f is { id: string; name: string } => Boolean(f)).map((f) => ({
            source: "drive",
            kind: "folder",
            ref: `folder:${f.id}`,
            at: iso(now),
            title: f.name,
          })),
        );
        cur.parents = (cur.parents ?? []).slice(ids.length);
        const finished = cur.parents.length === 0;
        if (finished) return { cursor: { since: iso(now), done: 0, phase: "files" }, done: cur.done ?? 0, total: cur.done ?? 0, finished };
        return { cursor: cur, done: cur.done ?? 0, finished: false, note: "Reading folder names" };
      }
      const since = ctx.incremental && cur.since ? cur.since : iso(monthsAgo(now, 12));
      const u = new URL(`${DRIVE}/files`);
      u.search = new URLSearchParams({
        q: `trashed = false and modifiedTime > '${since}'`,
        orderBy: "modifiedTime desc",
        pageSize: "200",
        fields:
          "nextPageToken,files(id,name,mimeType,parents,modifiedTime,modifiedByMeTime,viewedByMeTime,shared,webViewLink,owners(emailAddress,displayName,me),sharingUser(emailAddress,displayName))",
        ...(cur.pageToken ? { pageToken: cur.pageToken } : {}),
      }).toString();
      const page = await auth.fetchJson<{ files?: DFile[]; nextPageToken?: string }>(u);
      const files = (page.files ?? []).filter((f) => f.mimeType !== "application/vnd.google-apps.folder");
      const parentSet = new Set(cur.parents);
      ctx.stage(
        files.map((f) => {
          for (const p of f.parents ?? []) if (parentSet.size < 300) parentSet.add(p);
          const mine = f.owners?.some((o) => o.me) ?? false;
          return {
            source: "drive",
            kind: "file",
            ref: f.id,
            at: f.modifiedByMeTime ?? f.viewedByMeTime ?? f.modifiedTime ?? iso(now),
            thread: f.parents?.[0] ?? null,
            who: mine ? null : (f.sharingUser?.emailAddress ?? f.owners?.[0]?.emailAddress ?? null)?.toLowerCase() ?? null,
            title: f.name,
            meta: {
              mime: f.mimeType,
              edited_by_me: f.modifiedByMeTime ?? null,
              viewed_by_me: f.viewedByMeTime ?? null,
              shared: Boolean(f.shared),
              url: f.webViewLink ?? null,
            },
          } satisfies SweepRecord;
        }),
      );
      cur.parents = [...parentSet];
      cur.done = (cur.done ?? 0) + files.length;
      cur.pageToken = page.nextPageToken ?? null;
      if (!page.nextPageToken || (cur.done ?? 0) >= max) cur.phase = "parents";
      return { cursor: cur, done: cur.done ?? 0, finished: false };
    },
  };
}

// ---------------- Google Contacts (saved + "other contacts") ----------------

interface ContactsCursor {
  phase?: "connections" | "other";
  pageToken?: string | null;
  done?: number;
}

interface Person {
  resourceName: string;
  names?: Array<{ displayName?: string }>;
  emailAddresses?: Array<{ value?: string }>;
  phoneNumbers?: Array<{ canonicalForm?: string; value?: string }>;
  organizations?: Array<{ name?: string; title?: string }>;
  relations?: Array<{ person?: string; type?: string }>;
  birthdays?: Array<{ date?: { month?: number; day?: number } }>;
}

export function contactsSweep(auth: GoogleAuth): Job<ContactsCursor> {
  return {
    id: "gcontacts",
    label: "Google Contacts",
    kind: "source",
    async step(ctx, c) {
      need(auth, SCOPE.contacts);
      const cur: ContactsCursor = { phase: "connections", done: 0, ...c };
      const u =
        cur.phase === "connections"
          ? new URL(`${PEOPLE}/people/me/connections`)
          : new URL(`${PEOPLE}/otherContacts`);
      u.search = new URLSearchParams({
        pageSize: "500",
        ...(cur.phase === "connections"
          ? { personFields: "names,emailAddresses,phoneNumbers,organizations,relations,birthdays" }
          : { readMask: "names,emailAddresses,phoneNumbers" }),
        ...(cur.pageToken ? { pageToken: cur.pageToken } : {}),
      }).toString();
      let page: { connections?: Person[]; otherContacts?: Person[]; nextPageToken?: string };
      try {
        page = await auth.fetchJson(u);
      } catch (err) {
        if (cur.phase === "other" && (err as { status?: number }).status === 403) {
          return { cursor: { done: cur.done }, done: cur.done ?? 0, total: cur.done, finished: true };
        }
        permissionError(err, "People");
      }
      const people = page.connections ?? page.otherContacts ?? [];
      ctx.stage(
        people
          .filter((p) => p.names?.[0]?.displayName || p.emailAddresses?.length)
          .map((p) => ({
            source: "gcontacts",
            kind: "contact",
            ref: p.resourceName,
            at: iso(ctx.now()),
            who: p.emailAddresses?.[0]?.value?.toLowerCase() ?? null,
            title: p.names?.[0]?.displayName ?? p.emailAddresses?.[0]?.value ?? "",
            meta: {
              saved: cur.phase === "connections",
              emails: (p.emailAddresses ?? []).map((e) => e.value?.toLowerCase()).filter(Boolean),
              phones: (p.phoneNumbers ?? []).map((n) => normPhone(n.canonicalForm ?? n.value ?? "")).filter(Boolean),
              org: p.organizations?.[0]?.name ?? null,
              relation: p.relations?.[0]?.type ?? null,
              birthday: p.birthdays?.[0]?.date?.month ? `${p.birthdays[0].date.month}-${p.birthdays[0].date.day}` : null,
            },
          })),
      );
      cur.done = (cur.done ?? 0) + people.length;
      if (page.nextPageToken) return { cursor: { ...cur, pageToken: page.nextPageToken }, done: cur.done, finished: false };
      if (cur.phase === "connections") return { cursor: { phase: "other", done: cur.done }, done: cur.done, finished: false };
      return { cursor: { done: 0 }, done: cur.done, total: cur.done, finished: true };
    },
  };
}

export function normPhone(p: string): string {
  const digits = p.replace(/[^\d+]/g, "");
  if (!digits) return "";
  if (digits.startsWith("+")) return digits;
  if (digits.startsWith("00")) return `+${digits.slice(2)}`;
  if (digits.startsWith("07") && digits.length === 11) return `+44${digits.slice(1)}`; // UK mobile
  if (digits.startsWith("010") && digits.length === 11) return `+82${digits.slice(1)}`; // Korean mobile
  return digits;
}

// ---------------- Google Tasks ----------------

export function tasksSweep(auth: GoogleAuth): Job<{ lists?: string[]; idx?: number; pageToken?: string | null; done?: number }> {
  return {
    id: "gtasks",
    label: "Google Tasks",
    kind: "source",
    async step(ctx, c) {
      need(auth, SCOPE.tasks);
      const cur = { idx: 0, done: 0, ...c };
      try {
        if (!cur.lists) {
          const l = await auth.fetchJson<{ items?: Array<{ id: string; title: string }> }>(`${TASKS}/users/@me/lists?maxResults=100`);
          cur.lists = (l.items ?? []).map((x) => `${x.id}\t${x.title}`);
        }
        const entry = cur.lists[cur.idx ?? 0];
        if (!entry) return { cursor: {}, done: cur.done ?? 0, total: cur.done, finished: true };
        const [listId, listTitle] = entry.split("\t");
        const u = new URL(`${TASKS}/lists/${encodeURIComponent(listId)}/tasks`);
        u.search = new URLSearchParams({ maxResults: "100", showCompleted: "false", ...(cur.pageToken ? { pageToken: cur.pageToken } : {}) }).toString();
        const page = await auth.fetchJson<{ items?: Array<{ id: string; title?: string; notes?: string; due?: string; updated?: string; status?: string }>; nextPageToken?: string }>(u);
        ctx.stage(
          (page.items ?? [])
            .filter((t) => t.title && t.status !== "completed")
            .map((t) => ({
              source: "gtasks",
              kind: "task",
              ref: t.id,
              at: t.updated ?? iso(ctx.now()),
              title: t.title!,
              meta: { list: listTitle, due: t.due ?? null },
            })),
        );
        cur.done = (cur.done ?? 0) + (page.items?.length ?? 0);
        if (page.nextPageToken) cur.pageToken = page.nextPageToken;
        else {
          cur.pageToken = null;
          cur.idx = (cur.idx ?? 0) + 1;
        }
        return { cursor: cur, done: cur.done, finished: false };
      } catch (err) {
        permissionError(err, "Tasks");
      }
    },
  };
}
