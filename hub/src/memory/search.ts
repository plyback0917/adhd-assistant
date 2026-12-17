import type { Store } from "../db.js";
import { dayBounds, dayIn, localToUtc } from "../tz.js";
import { jaccard } from "./commitments.js";
import { type Embedder, decode, dot } from "./embed.js";
import type { DocKind, Entity } from "./store.js";

export type Intent = "commitments" | "left_off" | "people" | "general";

export interface ParsedQuery {
  from: string | null;
  to: string | null;
  intent: Intent;
  entities: Entity[];
  terms: string[];
}

const STOP = new Set(
  (
    "a an the i me my mine you your we our is am are was were be been do did does done to of in on at for with about from by " +
    "what when where who whom which how why that this these those it its and or but if then so just any all some " +
    "say said tell told talk talked speak spoke mention mentioned remember recall know think thought ever again " +
    "today yesterday tonight week month last this past ago days day morning afternoon evening night " +
    "monday tuesday wednesday thursday friday saturday sunday " +
    "promise promised promises need needed have has had going gonna will would should could can " +
    "leave left off stop stopped meet met see saw with " +
    "뭐 뭐라고 언제 어디 누구 내가 나는 오늘 어제 이번 지난 주 했지 했어 말했 얘기"
  ).split(" "),
);

const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];

function addDays(day: string, n: number): string {
  const [y, m, d] = day.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

function weekday(day: string): number {
  const [y, m, d] = day.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

/** Turns "what did I say about the essay yesterday" into a time range, an intent and search words. No model. */
export function parseQuery(store: Store, q: string, now: Date, tz: string): ParsedQuery {
  const text = q.toLowerCase();
  const today = dayIn(now, tz);
  let fromDay: string | null = null;
  let toDay: string | null = null; // exclusive
  const monday = addDays(today, -((weekday(today) + 6) % 7));
  if (/\btoday\b|\btonight\b|오늘/.test(text)) [fromDay, toDay] = [today, addDays(today, 1)];
  else if (/\byesterday\b|어제/.test(text)) [fromDay, toDay] = [addDays(today, -1), today];
  else if (/\blast week\b|지난\s*주/.test(text)) [fromDay, toDay] = [addDays(monday, -7), monday];
  else if (/\bthis week\b|이번\s*주/.test(text)) [fromDay, toDay] = [monday, addDays(today, 1)];
  else if (/\bthis month\b|이번\s*달/.test(text)) [fromDay, toDay] = [`${today.slice(0, 8)}01`, addDays(today, 1)];
  else {
    const ago = text.match(/\b(\d{1,2}) days? ago\b/);
    const iso = text.match(/\b(\d{4}-\d{2}-\d{2})\b/);
    const wd = WEEKDAYS.findIndex((w) => new RegExp(`\\b(on |last )?${w}\\b`).test(text));
    if (ago) {
      const d = addDays(today, -Number(ago[1]));
      [fromDay, toDay] = [d, addDays(d, 1)];
    } else if (iso) [fromDay, toDay] = [iso[1], addDays(iso[1], 1)];
    else if (wd >= 0) {
      let back = (weekday(today) - wd + 7) % 7;
      if (back === 0) back = 7;
      const d = addDays(today, -back);
      [fromDay, toDay] = [d, addDays(d, 1)];
    }
  }
  const intent: Intent = /\b(promis\w*|said i'?d|i'?ll|need to|owe|commit\w*|to-?do|supposed to)\b|약속|해야/.test(text)
    ? "commitments"
    : /\b(left off|leave off|where was i|pick up|stopped)\b|어디까지/.test(text)
      ? "left_off"
      : /\bwho\b|누구/.test(text)
        ? "people"
        : "general";
  const entities = store.memory.entitiesIn(q);
  const terms = [
    ...new Set(
      text
        .normalize("NFKC")
        .split(/[^\p{L}\p{N}]+/u)
        .filter((w) => w.length >= 2 && !STOP.has(w) && !/^\d{1,2}$/.test(w)),
    ),
  ].slice(0, 12);
  return {
    from: fromDay ? localToUtc(fromDay, 0, 0, tz).toISOString() : null,
    to: toDay ? dayBounds(addDays(toDay, -1), tz)[1] : null,
    intent,
    entities,
    terms,
  };
}

export interface SearchResult {
  id: string; // E12, F40, C7
  kind: DocKind;
  ref_id: number;
  episode_id: number | null;
  at: string;
  title: string;
  snippet: string;
  place: string | null;
  status: string | null;
  score: number;
}

export interface SearchOptions {
  from?: string | null;
  to?: string | null;
  kinds?: DocKind[];
  limit?: number;
  now: Date;
  tz: string;
}

const PREFIX: Record<DocKind, string> = { episode: "E", fact: "F", commitment: "C" };

/** "tok"* OR "tok2"*: quoting neutralises FTS syntax; the prefix copes with Korean particles. */
export function ftsQuery(terms: string[]): string | null {
  const clean = terms.map((t) => t.replace(/"/g, "")).filter(Boolean);
  return clean.length ? clean.map((t) => `"${t}"*`).join(" OR ") : null;
}

/**
 * Hybrid search: keywords (FTS5 bm25), meaning (local embeddings, if available), people/places
 * named in the question, and structured lookups for promises and "where did I leave off".
 * Lists are fused by reciprocal rank and nudged by recency, importance and pins.
 */
export async function searchMemory(
  store: Store,
  embedder: Embedder | null,
  q: string,
  o: SearchOptions,
): Promise<{ mode: "hybrid" | "fts"; parsed: ParsedQuery; results: SearchResult[] }> {
  const parsed = parseQuery(store, q, o.now, o.tz);
  const from = o.from ?? parsed.from;
  const to = o.to ?? parsed.to;
  const db = store.db;
  const range = (col: string) => {
    const w: string[] = [];
    const args: string[] = [];
    if (from) (w.push(`${col} >= ?`), args.push(from));
    if (to) (w.push(`${col} < ?`), args.push(to));
    return { sql: w.length ? ` AND ${w.join(" AND ")}` : "", args };
  };
  const lists: Array<{ w: number; ids: number[] }> = [];

  // 1. keywords
  const match = ftsQuery([...parsed.terms, ...parsed.entities.map((e) => e.name)]);
  if (match) {
    const r = range("d.at");
    try {
      const ids = (
        db
          .prepare(
            `SELECT d.id FROM mem_fts JOIN mem_docs d ON d.id = mem_fts.rowid WHERE mem_fts MATCH ?${r.sql} ORDER BY bm25(mem_fts) LIMIT 40`,
          )
          .all(match, ...r.args) as Array<{ id: number }>
      ).map((x) => x.id);
      lists.push({ w: 1, ids });
    } catch {
      /* odd input: keyword search gives nothing */
    }
  }

  // 2. meaning
  let mode: "hybrid" | "fts" = "fts";
  if (embedder && embedder.available() && (parsed.terms.length || parsed.entities.length)) {
    try {
      const [qv] = await embedder.embed([q], "query", 1500);
      const scored = store.memory
        .embeddedDocs(embedder.model, from ?? undefined, to ?? undefined)
        .map((d) => ({ id: d.id, s: dot(qv, decode(d.embedding)) }))
        .filter((x) => x.s >= 0.25)
        .sort((a, b) => b.s - a.s)
        .slice(0, 40);
      lists.push({ w: 1, ids: scored.map((x) => x.id) });
      mode = "hybrid";
    } catch {
      mode = "fts";
    }
  }

  // 3. people, places and topics named in the question
  if (parsed.entities.length) {
    const r = range("d.at");
    const ids = (
      db
        .prepare(
          `SELECT DISTINCT d.id FROM mem_mentions m JOIN mem_docs d ON d.kind='episode' AND d.ref_id=m.episode_id
           WHERE m.entity_id IN (${parsed.entities.map(() => "?").join(",")})${r.sql} ORDER BY d.at DESC LIMIT 40`,
        )
        .all(...parsed.entities.map((e) => e.id), ...r.args) as Array<{ id: number }>
    ).map((x) => x.id);
    lists.push({ w: 0.7, ids });
  }

  // 4. structured
  if (parsed.intent === "commitments") {
    const cs = store.memory.commitments({ status: "open", from: from ?? undefined, to: to ?? undefined, limit: 40 });
    const terms = parsed.terms.join(" ");
    const ranked = terms ? [...cs].sort((a, b) => jaccard(b.text, terms) - jaccard(a.text, terms)) : cs;
    const ids = ranked
      .map((c) => (db.prepare(`SELECT id FROM mem_docs WHERE kind='commitment' AND ref_id=?`).get(c.id) as { id: number } | undefined)?.id)
      .filter((x): x is number => x != null);
    lists.push({ w: 1.5, ids });
  } else if (parsed.intent === "left_off") {
    const r = range("e.started_at");
    const ids = (
      db
        .prepare(
          `SELECT d.id FROM mem_episodes e JOIN mem_docs d ON d.kind='episode' AND d.ref_id=e.id
           WHERE e.left_off IS NOT NULL${r.sql} ORDER BY e.started_at DESC LIMIT 20`,
        )
        .all(...r.args) as Array<{ id: number }>
    ).map((x) => x.id);
    lists.push({ w: 1.5, ids });
  } else if (parsed.intent === "people") {
    const r = range("d.at");
    const ids = (
      db
        .prepare(
          `SELECT DISTINCT d.id FROM mem_mentions m JOIN mem_entities p ON p.id=m.entity_id AND p.kind='person'
           JOIN mem_docs d ON d.kind='episode' AND d.ref_id=m.episode_id WHERE 1=1${r.sql} ORDER BY d.at DESC LIMIT 30`,
        )
        .all(...r.args) as Array<{ id: number }>
    ).map((x) => x.id);
    lists.push({ w: 1.2, ids });
  }

  // A time-only question ("what did I do yesterday?"): everything in range, most important first.
  if (!lists.some((l) => l.ids.length) && (from || to)) {
    const r = range("e.started_at");
    const ids = (
      db
        .prepare(
          `SELECT d.id FROM mem_episodes e JOIN mem_docs d ON d.kind='episode' AND d.ref_id=e.id
           WHERE e.status != 'forgotten'${r.sql} ORDER BY e.importance DESC, e.started_at LIMIT 40`,
        )
        .all(...r.args) as Array<{ id: number }>
    ).map((x) => x.id);
    lists.push({ w: 1, ids });
  }

  // Fusion
  const score = new Map<number, number>();
  for (const l of lists) l.ids.forEach((id, rank) => score.set(id, (score.get(id) ?? 0) + l.w / (60 + rank)));
  const nowMs = o.now.getTime();
  const byKey = new Map<string, SearchResult>();
  for (const [docId, s] of score) {
    const d = store.memory.getDoc(docId);
    if (!d) continue;
    if (o.kinds?.length && !o.kinds.includes(d.kind)) continue;
    // Facts are shown as the episode they came from.
    const asEpisode = d.kind === "fact" && d.episode_id != null && (!o.kinds?.length || o.kinds.includes("episode"));
    const ep = d.episode_id != null ? store.memory.getEpisode(d.episode_id) : null;
    if (ep?.status === "forgotten") continue;
    const ageDays = Math.max(0, (nowMs - Date.parse(d.at)) / 86400_000);
    const importance = ep?.importance ?? 0.4;
    const final = s * (1 + 0.2 * Math.exp(-ageDays / 30)) * (1 + 0.3 * importance) * (ep?.pinned ? 1.2 : 1);
    const kind: DocKind = asEpisode ? "episode" : d.kind;
    const ref = asEpisode ? d.episode_id! : d.ref_id;
    const key = `${kind}:${ref}`;
    const prev = byKey.get(key);
    if (prev) {
      prev.score += final;
      if (d.kind === "fact") prev.snippet = `${prev.snippet} | ${d.text}`.slice(0, 400);
      continue;
    }
    const epDoc = asEpisode ? (store.db.prepare(`SELECT text FROM mem_docs WHERE kind='episode' AND ref_id=?`).get(ref) as { text: string } | undefined) : undefined;
    byKey.set(key, {
      id: `${PREFIX[kind]}${ref}`,
      kind,
      ref_id: ref,
      episode_id: d.episode_id,
      at: kind === "episode" && ep ? ep.started_at : d.at,
      title: kind === "episode" && ep ? ep.title : d.text.split(". ")[0].slice(0, 120),
      snippet: asEpisode ? `${(epDoc?.text ?? "").slice(0, 300)} | ${d.text}`.slice(0, 400) : d.text.slice(0, 400),
      place: ep?.place ?? null,
      status: kind === "episode" ? (ep?.status ?? null) : kind === "commitment" ? (store.memory.getCommitment(ref)?.status ?? null) : null,
      score: final,
    });
  }
  const results = [...byKey.values()].sort((a, b) => b.score - a.score).slice(0, o.limit ?? 8);
  return { mode, parsed, results };
}
