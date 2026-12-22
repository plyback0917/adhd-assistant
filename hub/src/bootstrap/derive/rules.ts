import { noiseKind, scamScore } from "../../tasks/noise.js";
import type Database from "better-sqlite3";
import { hourIn, minutesIn, dayIn } from "../../tz.js";
import type { Fact, FactSource } from "../sink.js";
import { ACCOUNT_MAIL, SERVICES, baseDomain, serviceDomainFromSender, serviceForApp, serviceForDomain } from "../services.js";

export interface DeriveOptions {
  now: Date;
  timezone: string;
  universityDomains: string[];
  owner: string | null; // Scott's own Gmail address
  googleConnected: boolean;
}

interface Rec {
  id: number;
  source: string;
  kind: string;
  ref: string;
  at: string;
  thread: string | null;
  direction: "in" | "out" | null;
  who: string | null;
  title: string | null;
  snippet: string | null;
  meta: string | null;
}

const meta = <T = Record<string, unknown>>(r: { meta: string | null }): T => {
  try {
    return (r.meta ? JSON.parse(r.meta) : {}) as T;
  } catch {
    return {} as T;
  }
};
const DAY = 86400_000;
const ago = (now: Date, iso: string) => (now.getTime() - Date.parse(iso)) / DAY;
const src = (r: Rec, note?: string): FactSource => ({ source: r.source, ref: r.ref, at: r.at, ...(note ? { note } : {}) });
const clamp = (x: number, lo = 0.05, hi = 0.95) => Math.max(lo, Math.min(hi, x));
const recs = (db: Database.Database, where: string, ...args: unknown[]) =>
  db.prepare(`SELECT * FROM sweep_records WHERE ${where}`).all(...args) as Rec[];

// ---------------------------------------------------------------- people

export interface Identity {
  key: string;
  name: string | null;
  saved: boolean;
  org: string | null;
  relation: string | null;
  birthday: string | null;
}

/** Maps every email and phone number to one person, using Google and Mac contacts. */
export function identityIndex(db: Database.Database): Map<string, Identity> {
  const idx = new Map<string, Identity>();
  for (const r of recs(db, `kind='contact'`)) {
    const m = meta<{ emails?: string[]; phones?: string[]; org?: string | null; relation?: string | null; birthday?: string | null; saved?: boolean }>(r);
    const name = r.title?.trim() || null;
    const handles = [...(m.emails ?? []), ...(m.phones ?? [])].filter(Boolean);
    if (!handles.length) continue;
    // A person already known under another handle keeps that key.
    const existing = handles.map((h) => idx.get(h)).find(Boolean);
    const key = existing?.key ?? (name && m.saved ? `name:${name.toLowerCase()}` : handles[0].includes("@") ? `email:${handles[0]}` : `phone:${handles[0]}`);
    const id: Identity = {
      key,
      name: existing?.name ?? name,
      saved: Boolean(existing?.saved || m.saved),
      org: existing?.org ?? m.org ?? null,
      relation: existing?.relation ?? m.relation ?? null,
      birthday: existing?.birthday ?? m.birthday ?? null,
    };
    for (const h of handles) if (!idx.get(h)?.saved || m.saved) idx.set(h, id);
  }
  return idx;
}

export function people(db: Database.Database, o: DeriveOptions): Fact[] {
  const idx = identityIndex(db);
  type P = {
    key: string;
    name: string | null;
    handles: Set<string>;
    mailIn: number;
    mailOut: number;
    msgIn: number;
    msgOut: number;
    meetings: number;
    late: number;
    last: string;
    first: string;
    sources: FactSource[];
    subjects: string[];
    ident?: Identity;
  };
  const map = new Map<string, P>();
  const get = (handle: string, fallbackName: string | null, at: string) => {
    const id = idx.get(handle);
    const key = id?.key ?? (handle.includes("@") ? `email:${handle}` : `phone:${handle}`);
    let p = map.get(key);
    if (!p) {
      p = { key, name: id?.name ?? fallbackName, handles: new Set(), mailIn: 0, mailOut: 0, msgIn: 0, msgOut: 0, meetings: 0, late: 0, last: at, first: at, sources: [], subjects: [], ident: id };
      map.set(key, p);
    }
    if (!p.name && fallbackName) p.name = fallbackName;
    p.handles.add(handle);
    if (at > p.last) p.last = at;
    if (at < p.first) p.first = at;
    return p;
  };
  const owner = o.owner?.toLowerCase() ?? "";
  for (const r of recs(db, `kind='mail' AND who IS NOT NULL`)) {
    const m = meta<{ bulk?: boolean; name?: string | null; to?: string[] }>(r);
    if (m.bulk || r.who === owner || /no-?reply|notifications?@|mailer-daemon/i.test(r.who!)) continue;
    const p = get(r.who!, m.name ?? null, r.at);
    if (r.direction === "out") p.mailOut++;
    else p.mailIn++;
    if (p.sources.length < 30) p.sources.push(src(r));
    if (r.title && p.subjects.length < 8) p.subjects.push(r.title);
  }
  for (const r of recs(db, `kind='message' AND who IS NOT NULL`)) {
    const p = get(r.who!, null, r.at);
    if (r.direction === "out") p.msgOut++;
    else p.msgIn++;
    const h = hourIn(new Date(r.at), o.timezone);
    if (h >= 22 || h < 5) p.late++;
    if (p.sources.length < 30) p.sources.push(src(r));
  }
  for (const r of recs(db, `kind='event' AND at < ?`, o.now.toISOString())) {
    for (const a of meta<{ attendees?: Array<{ email: string; name: string | null }> }>(r).attendees ?? []) {
      if (a.email === owner || /resource\.calendar|group\.calendar/.test(a.email)) continue;
      const p = get(a.email, a.name, r.at);
      p.meetings++;
    }
  }
  const out: Fact[] = [];
  for (const p of map.values()) {
    const two = (p.mailIn > 0 && p.mailOut > 0) || (p.msgIn > 0 && p.msgOut > 0) || p.meetings >= 2;
    const total = p.mailIn + p.mailOut + p.msgIn + p.msgOut + p.meetings * 3;
    if (!two || total < 3) continue;
    const domains = [...p.handles].filter((h) => h.includes("@")).map((h) => h.split("@")[1]);
    const uni = domains.some((d) => o.universityDomains.some((u) => d === u || d.endsWith(`.${u}`)));
    const msgs = p.msgIn + p.msgOut;
    const mail = p.mailIn + p.mailOut;
    let relationship = "contact";
    if (p.ident?.relation) relationship = p.ident.relation;
    else if (uni && /staff|lecturer|professor|admin|office|team|support/i.test(p.name ?? "")) relationship = "university staff";
    else if (uni) relationship = "university";
    else if (msgs >= 50 && p.late >= 10) relationship = "close (friend, partner or family)";
    else if (msgs >= 20) relationship = "friend or family";
    else if (p.ident?.org) relationship = `work (${p.ident.org})`;
    else if (mail > msgs) relationship = "email contact";
    const recency = Math.max(0, 1 - ago(o.now, p.last) / 365);
    const score = Math.log10(total + 1) * (0.4 + 0.6 * recency);
    out.push({
      kind: "person",
      key: p.key,
      title: p.name ?? [...p.handles][0],
      detail: `${relationship}. ${[mail && `${mail} emails`, msgs && `${msgs} messages`, p.meetings && `${p.meetings} meetings`].filter(Boolean).join(", ")}; last in touch ${p.last.slice(0, 10)}.`,
      confidence: clamp(0.35 + Math.min(0.45, score / 5)),
      sources: p.sources.slice(-20),
      attrs: {
        handles: [...p.handles].slice(0, 8),
        relationship,
        mail_in: p.mailIn,
        mail_out: p.mailOut,
        msg_in: p.msgIn,
        msg_out: p.msgOut,
        meetings: p.meetings,
        late_night: p.late,
        score: Math.round(score * 100) / 100,
        saved: Boolean(p.ident?.saved),
        birthday: p.ident?.birthday ?? null,
        subjects: p.subjects.slice(0, 6),
      },
    });
  }
  return out.sort((a, b) => Number(b.attrs!.score) - Number(a.attrs!.score)).slice(0, 300);
}

// ---------------------------------------------------------------- open loops and commitments

const ASK = /\?|\b(can you|could you|would you|please|let me know|lmk|reminder|follow(ing)? up|action required|response required|reply by|asap|rsvp|confirm)\b|부탁|확인|회신/i;
const PROMISE = /\b(i'?ll|i will|i'?m going to|will send|will get back|let me check|i can do|i'll do|by (monday|tuesday|wednesday|thursday|friday|tomorrow|tonight|next week))\b|할게|드릴게|보내드/i;

export function loopsAndCommitments(db: Database.Database, o: DeriveOptions): Fact[] {
  const idx = identityIndex(db);
  const nameFor = (h: string | null) => (h ? (idx.get(h)?.name ?? h) : "someone");
  const out: Fact[] = [];
  // Mail: newest message per thread.
  const threads = db
    .prepare(
      `SELECT r.* FROM sweep_records r JOIN (
         SELECT thread, MAX(at) at FROM sweep_records WHERE source='gmail' GROUP BY thread
       ) t ON t.thread = r.thread AND t.at = r.at WHERE r.source='gmail'`,
    )
    .all() as Rec[];
  for (const r of threads) {
    const m = meta<{ bulk?: boolean; to_me?: boolean; name?: string | null; rule?: string | null }>(r);
    const days = ago(o.now, r.at);
    if (m.bulk) continue;
    const text = `${r.title ?? ""} ${r.snippet ?? ""}`;
    // Deliveries, receipts, codes, statements and no-reply senders never wait on a reply.
    const noReply = /(no-?reply|do-?not-?reply|notifications?@|mailer@|info@|news@)/i.test(r.who ?? "");
    if (r.direction === "in" && m.to_me && days >= 1 && days <= 21 && ASK.test(text) && !noReply && !noiseKind(text) && scamScore(text, r.who) < 3) {
      const repliedBefore = (db.prepare(`SELECT COUNT(*) n FROM sweep_records WHERE source='gmail' AND thread=? AND direction='out'`).get(r.thread) as { n: number }).n > 0;
      out.push({
        kind: "open_loop",
        key: `gmail:${r.thread}`,
        title: `Reply to ${m.name ?? nameFor(r.who)}: ${r.title ?? "(no subject)"}`,
        detail: `Their email from ${r.at.slice(0, 10)} looks like it's waiting on you.`,
        when: r.at,
        confidence: clamp(0.45 + (repliedBefore ? 0.15 : 0) - days / 300),
        sources: [src(r)],
        attrs: { who: r.who, thread: r.thread, channel: "gmail", days_waiting: Math.round(days), subject: r.title, snippet: r.snippet },
      });
    }
    if (r.direction === "out" && days <= 30 && PROMISE.test(text)) {
      out.push({
        kind: "commitment",
        key: `gmail:${r.thread}`,
        title: `You said you'd follow up with ${nameFor(r.who)}: ${r.title ?? ""}`.trim(),
        detail: `In your email on ${r.at.slice(0, 10)}.`,
        when: r.at,
        confidence: 0.4,
        sources: [src(r)],
        attrs: { who: r.who, thread: r.thread, channel: "gmail", direction: "promised", subject: r.title, snippet: r.snippet },
      });
    }
  }
  // Messages: newest message per chat.
  const chats = db
    .prepare(
      `SELECT r.* FROM sweep_records r JOIN (
         SELECT thread, MAX(CAST(ref AS INTEGER)) ref FROM sweep_records WHERE source='imessage' GROUP BY thread
       ) t ON t.thread = r.thread AND CAST(r.ref AS INTEGER) = t.ref WHERE r.source='imessage'`,
    )
    .all() as Rec[];
  for (const r of chats) {
    const m = meta<{ question?: boolean; request?: boolean; commit?: boolean; group?: boolean }>(r);
    const days = ago(o.now, r.at);
    const who = r.title ?? nameFor(r.who);
    if (r.direction === "in" && (m.question || m.request) && days >= 0.25 && days <= 30) {
      out.push({
        kind: "open_loop",
        key: `imessage:${r.thread}`,
        title: `${who} ${m.request ? "asked you for something" : "asked you a question"} in Messages`,
        detail: `Unanswered since ${r.at.slice(0, 10)}.`,
        when: r.at,
        confidence: clamp((m.group ? 0.3 : 0.5) - days / 200),
        sources: [src(r)],
        attrs: { who: r.who, thread: r.thread, channel: "imessage", days_waiting: Math.round(days * 10) / 10, group: Boolean(m.group) },
      });
    }
  }
  // Promises in recent sent messages (any position in the chat), newest per chat.
  const promised = db
    .prepare(
      `SELECT * FROM sweep_records WHERE source='imessage' AND direction='out' AND json_extract(meta,'$.commit')=1 AND at >= ? ORDER BY at DESC`,
    )
    .all(new Date(o.now.getTime() - 14 * DAY).toISOString()) as Rec[];
  const seen = new Set<string>();
  for (const r of promised) {
    if (seen.has(r.thread ?? "")) continue;
    seen.add(r.thread ?? "");
    out.push({
      kind: "commitment",
      key: `imessage:${r.thread}:${r.ref}`,
      title: `You told ${r.title ?? nameFor(r.who)} you'd do something`,
      detail: `In Messages on ${r.at.slice(0, 10)}.`,
      when: r.at,
      confidence: 0.35,
      sources: [src(r)],
      attrs: { who: r.who, thread: r.thread, channel: "imessage", direction: "promised" },
    });
  }
  // Google Tasks he wrote himself are commitments with high confidence.
  for (const r of recs(db, `source='gtasks'`)) {
    const m = meta<{ due?: string | null; list?: string }>(r);
    out.push({
      kind: "commitment",
      key: `gtasks:${r.ref}`,
      title: r.title ?? "Task",
      detail: `On your Google Tasks list "${m.list ?? ""}".`,
      when: m.due ?? undefined,
      confidence: 0.85,
      sources: [src(r)],
      attrs: { channel: "gtasks", direction: "own" },
    });
  }
  // Documents he worked on several times recently but stopped touching.
  for (const r of recs(db, `kind='file' AND source IN ('files','drive')`)) {
    const m = meta<{ uses?: number | null; edited_by_me?: string | null; mime?: string }>(r);
    const days = ago(o.now, r.at);
    const draft = /draft|essay|report|coursework|assignment|cv|resume|cover letter|application|untitled|proposal|dissertation|thesis/i.test(r.title ?? "");
    const worked = (m.uses ?? 0) >= 3 || Boolean(m.edited_by_me);
    if (draft && worked && days >= 3 && days <= 45) {
      out.push({
        kind: "open_loop",
        key: `doc:${r.source}:${r.ref}`,
        title: `Unfinished: ${r.title}`,
        detail: `Last worked on ${r.at.slice(0, 10)}.`,
        when: r.at,
        confidence: 0.4,
        sources: [src(r)],
        attrs: { channel: r.source, path: r.ref },
      });
    }
  }
  return out;
}

// ---------------------------------------------------------------- courses and deadlines

const MODULE_CODE = /\b([A-Z]{3,4}\d{3,4}[A-Z]?)\b/;

export function coursesAndDeadlines(db: Database.Database, o: DeriveOptions): Fact[] {
  const courses = new Map<string, { title: string; sources: FactSource[]; signals: Set<string> }>();
  const add = (code: string, title: string, r: Rec, signal: string) => {
    const c = courses.get(code) ?? { title, sources: [], signals: new Set() };
    if (title.length > c.title.length && title.length < 80) c.title = title;
    if (c.sources.length < 20) c.sources.push(src(r));
    c.signals.add(signal);
    courses.set(code, c);
  };
  const out: Fact[] = [];
  for (const r of recs(db, `source='moodle'`)) {
    const m = meta<{ due?: string | null; status?: string; course?: string | null; url?: string | null }>(r);
    const course = m.course ?? null;
    if (course) add(course.match(MODULE_CODE)?.[1] ?? course, course, r, "qmplus");
    if (m.due && m.status === "open" && Date.parse(m.due) > o.now.getTime() - DAY) {
      out.push({
        kind: "deadline",
        key: `moodle:${r.ref}`,
        title: r.title ?? "Deadline",
        when: m.due,
        confidence: 0.95,
        sources: [src(r)],
        attrs: { course, url: m.url ?? null },
      });
    }
  }
  for (const r of recs(db, `kind='event'`)) {
    const code = r.title?.match(MODULE_CODE)?.[1];
    if (code) add(code, r.title!.replace(/\s*[-–(].*$/, "").trim() || code, r, "calendar");
    if (/deadline|due|submission|submit|exam|test|quiz|presentation/i.test(r.title ?? "") && Date.parse(r.at) > o.now.getTime()) {
      out.push({ kind: "deadline", key: `calendar:${r.ref}`, title: r.title!, when: r.at, confidence: 0.75, sources: [src(r)], attrs: { calendar: meta<{ calendar?: string }>(r).calendar } });
    }
  }
  for (const r of recs(db, `kind='mail' AND direction='in'`)) {
    const m = meta<{ from_domain?: string | null; bulk?: boolean }>(r);
    const uni = m.from_domain && o.universityDomains.some((u) => m.from_domain === u || m.from_domain!.endsWith(`.${u}`));
    const code = uni ? r.title?.match(MODULE_CODE)?.[1] : undefined;
    if (code) add(code, code, r, "email");
  }
  for (const r of recs(db, `kind='visit_day' AND who LIKE '%qmplus%'`)) {
    for (const t of meta<{ titles?: string[] }>(r).titles ?? []) {
      const code = t.match(MODULE_CODE)?.[1];
      if (code) add(code, t.replace(/^Course:\s*/i, "").split("|")[0].trim(), r, "qmplus site");
    }
  }
  for (const [code, c] of courses) {
    if (c.sources.length < 2 && c.signals.size < 2) continue;
    out.push({
      kind: "course",
      key: code.toLowerCase(),
      title: c.title,
      detail: `Seen in ${[...c.signals].join(", ")}.`,
      confidence: clamp(0.5 + 0.15 * c.signals.size),
      sources: c.sources,
      attrs: { code, signals: [...c.signals] },
    });
  }
  return out;
}

// ---------------------------------------------------------------- routines

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const median = (xs: number[]) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
};
const hhmm = (mins: number) => {
  const m = ((Math.round(mins) % 1440) + 1440) % 1440;
  return `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
};

export function routines(db: Database.Database, o: DeriveOptions): Fact[] {
  const out: Fact[] = [];
  // Recurring calendar events in the past half year.
  const groups = new Map<string, Rec[]>();
  for (const r of recs(db, `kind='event' AND at >= ? AND at < ?`, new Date(o.now.getTime() - 180 * DAY).toISOString(), new Date(o.now.getTime() + 60 * DAY).toISOString())) {
    if (meta<{ all_day?: boolean }>(r).all_day) continue;
    const d = new Date(r.at);
    const k = r.thread ?? `${(r.title ?? "").toLowerCase()}|${WEEKDAYS[new Date(d.getTime() + 0).getUTCDay()]}|${hhmm(minutesIn(d, o.timezone))}`;
    groups.set(k, [...(groups.get(k) ?? []), r]);
  }
  for (const [k, rs] of groups) {
    if (rs.length < 3) continue;
    const d = new Date(rs[rs.length - 1].at);
    const day = WEEKDAYS[new Date(`${dayIn(d, o.timezone)}T12:00:00Z`).getUTCDay()];
    const time = hhmm(minutesIn(d, o.timezone));
    const loc = meta<{ location?: string | null }>(rs[0]).location;
    out.push({
      kind: "routine",
      key: `event:${k}`.slice(0, 200),
      title: `${rs[0].title} on ${day}s at ${time}`,
      detail: `${rs.length} times in your calendar${loc ? `, at ${loc}` : ""}.`,
      confidence: clamp(0.5 + rs.length / 40),
      sources: rs.slice(-10).map((r) => src(r)),
      attrs: { weekday: day, time, count: rs.length, location: loc ?? null },
    });
  }
  // Sleep and wake: the last and first thing he did each day (messages and mail sent, browsing, screen).
  const activity = db
    .prepare(
      `SELECT at, meta, kind FROM sweep_records WHERE at >= ? AND (
         (kind IN ('message','mail') AND direction='out') OR kind IN ('visit_day','screen_day'))`,
    )
    .all(new Date(o.now.getTime() - 60 * DAY).toISOString()) as Array<{ at: string; meta: string | null; kind: string }>;
  // "Day" starts at 05:00 local so a 2 am message counts as the night before.
  const days = new Map<string, { first: number; last: number }>();
  const push = (iso: string) => {
    const d = new Date(iso);
    let mins = minutesIn(d, o.timezone);
    const shifted = new Date(d.getTime() - 5 * 3600_000);
    const day = dayIn(shifted, o.timezone);
    if (mins < 300) mins += 1440;
    const cur = days.get(day) ?? { first: Infinity, last: -Infinity };
    cur.first = Math.min(cur.first, mins);
    cur.last = Math.max(cur.last, mins);
    days.set(day, cur);
  };
  for (const a of activity) {
    push(a.at);
    if (a.kind === "visit_day") {
      const last = meta<{ last?: string }>(a).last;
      if (last) push(last);
    }
  }
  const full = [...days.values()].filter((d) => d.last - d.first > 240);
  if (full.length >= 7) {
    const wake = median(full.map((d) => d.first))!;
    const sleep = median(full.map((d) => d.last))!;
    out.push({
      kind: "routine",
      key: "wake",
      title: `Usually starts the day around ${hhmm(wake)}`,
      detail: `First activity on a typical day over ${full.length} days.`,
      confidence: clamp(0.4 + full.length / 100, 0.4, 0.75),
      sources: [],
      attrs: { time: hhmm(wake), days: full.length },
    });
    out.push({
      kind: "routine",
      key: "sleep",
      title: `Usually winds down around ${hhmm(sleep)}`,
      detail: `Last activity on a typical night over ${full.length} days.`,
      confidence: clamp(0.4 + full.length / 100, 0.4, 0.75),
      sources: [],
      attrs: { time: hhmm(sleep), late_nights: full.filter((d) => d.last >= 1440 + 60).length, days: full.length },
    });
  }
  return out;
}

// ---------------------------------------------------------------- places

export function places(db: Database.Database): Fact[] {
  const counts = new Map<string, { name: string; rs: Rec[] }>();
  for (const r of recs(db, `kind='event'`)) {
    const loc = meta<{ location?: string | null }>(r).location?.trim();
    if (!loc || /^https?:|zoom\.us|meet\.google|teams\.microsoft/i.test(loc)) continue;
    const name = loc.split(",")[0].trim().slice(0, 120);
    const k = name.toLowerCase();
    const c = counts.get(k) ?? { name, rs: [] };
    c.rs.push(r);
    counts.set(k, c);
  }
  const out: Fact[] = [];
  for (const [k, c] of counts) {
    if (c.rs.length < 2) continue;
    out.push({
      kind: "place",
      key: `calendar:${k}`,
      title: c.name,
      detail: `${c.rs.length} calendar events here.`,
      confidence: clamp(0.4 + c.rs.length / 30),
      sources: c.rs.slice(-10).map((r) => src(r)),
      attrs: { count: c.rs.length, full: meta<{ location?: string }>(c.rs[0]).location },
    });
  }
  try {
    for (const p of db.prepare(`SELECT label, lat, lon FROM places`).all() as Array<{ label: string; lat: number; lon: number }>) {
      out.push({ kind: "place", key: `named:${p.label.toLowerCase()}`, title: p.label, confidence: 0.9, sources: [], attrs: { lat: p.lat, lon: p.lon } });
    }
  } catch {
    /* no places table */
  }
  return out;
}

// ---------------------------------------------------------------- projects

export function projects(db: Database.Database, o: DeriveOptions): Fact[] {
  const out: Fact[] = [];
  const since = new Date(o.now.getTime() - 120 * DAY).toISOString();
  const folderNames = new Map(
    (db.prepare(`SELECT ref, title FROM sweep_records WHERE source='drive' AND kind='folder'`).all() as Array<{ ref: string; title: string }>).map((r) => [
      r.ref.replace(/^folder:/, ""),
      r.title,
    ]),
  );
  const groups = db
    .prepare(
      `SELECT source, thread, COUNT(*) n, MAX(at) last, MIN(at) first FROM sweep_records
       WHERE kind IN ('file','note') AND thread IS NOT NULL AND at >= ? GROUP BY source, thread HAVING n >= 3 ORDER BY n DESC LIMIT 60`,
    )
    .all(since) as Array<{ source: string; thread: string; n: number; last: string; first: string }>;
  for (const g of groups) {
    const name =
      g.source === "drive" ? (folderNames.get(g.thread) ?? null) : g.source === "files" ? g.thread.split("/").pop() || null : g.thread;
    if (!name || /^(Downloads|Desktop|Documents|Screenshots|Notes|My Drive|Recently Deleted)$/i.test(name) || name === ".") continue;
    const samples = db
      .prepare(`SELECT * FROM sweep_records WHERE source=? AND thread=? ORDER BY at DESC LIMIT 6`)
      .all(g.source, g.thread) as Rec[];
    out.push({
      kind: "project",
      key: `${g.source}:${g.thread}`.slice(0, 200),
      title: name,
      detail: `${g.n} ${g.source === "notes" ? "notes" : "files"} touched since ${g.first.slice(0, 10)}, last on ${g.last.slice(0, 10)}.`,
      confidence: clamp(0.35 + g.n / 40, 0.35, 0.7),
      sources: samples.map((r) => src(r)),
      attrs: { where: g.source, folder: g.thread, files: samples.map((r) => r.title), last: g.last },
    });
  }
  return out;
}

// ---------------------------------------------------------------- services

export function services(db: Database.Database, o: DeriveOptions): Fact[] {
  type S = { id: string; name: string; category: string; connect: string; gives?: string; signals: Set<string>; mail: number; visits: number; days: number; sources: FactSource[]; last: string };
  const found = new Map<string, S>();
  const note = (id: string, def: { name: string; category: string; connect: string; gives?: string }, signal: string, r: Rec | null, at: string) => {
    const s = found.get(id) ?? { id, ...def, signals: new Set(), mail: 0, visits: 0, days: 0, sources: [], last: at };
    s.signals.add(signal);
    if (r && s.sources.length < 10) s.sources.push(src(r));
    if (at > s.last) s.last = at;
    found.set(id, s);
    return s;
  };
  for (const r of recs(db, `kind='mail' AND direction='in'`)) {
    const m = meta<{ from_domain?: string | null }>(r);
    if (!m.from_domain) continue;
    const def = serviceForDomain(m.from_domain);
    const dom = serviceDomainFromSender(m.from_domain);
    if (def) {
      note(def.id, def, "email", r, r.at).mail++;
    } else if (dom && ACCOUNT_MAIL.test(r.title ?? "")) {
      note(`domain:${dom}`, { name: dom, category: "other", connect: "browser" }, "account email", r, r.at).mail++;
    }
  }
  for (const r of recs(db, `kind='visit_day'`)) {
    const def = serviceForDomain(r.who ?? "");
    const visits = meta<{ visits?: number }>(r).visits ?? 1;
    if (def) {
      const s = note(def.id, def, "browser", r, r.at);
      s.visits += visits;
      s.days++;
    } else if (r.who) {
      const dom = baseDomain(r.who);
      const s = found.get(`domain:${dom}`);
      if (s) {
        s.signals.add("browser");
        s.visits += visits;
        s.days++;
      }
    }
  }
  for (const r of recs(db, `kind='app'`)) {
    const def = serviceForApp(r.title ?? "");
    if (def) note(def.id, def, "Mac app", r, r.at);
  }
  const out: Fact[] = [];
  for (const s of found.values()) {
    const unknown = s.id.startsWith("domain:");
    // Unknown sites need both an account email and repeat visits to count.
    if (unknown && !(s.mail >= 1 && s.days >= 3) && s.mail < 3) continue;
    if (!unknown && s.signals.size === 1 && s.signals.has("browser") && s.days < 3) continue;
    const connected = s.connect === "google" ? o.googleConnected : s.connect === "local" || s.id === "qmplus";
    out.push({
      kind: "service",
      key: s.id,
      title: s.name,
      detail: `Seen in ${[...s.signals].join(", ")}${s.visits ? `; ${s.visits} visits on ${s.days} days` : ""}${s.mail ? `; ${s.mail} emails` : ""}.`,
      confidence: clamp(0.4 + 0.15 * s.signals.size + Math.min(0.2, s.days / 50)),
      sources: s.sources,
      attrs: { category: s.category, connect: s.connect, gives: s.gives ?? null, signals: [...s.signals], visits: s.visits, days: s.days, mail: s.mail, connected, last: s.last },
    });
  }
  return out;
}

export const KNOWN_SERVICES = SERVICES.length;
