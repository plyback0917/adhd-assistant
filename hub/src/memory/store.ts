import crypto from "node:crypto";
import type Database from "better-sqlite3";
import { normaliseTitle } from "../agent/apply-triage.js";

export type EpisodeStatus = "pending" | "distilled" | "rules" | "failed" | "forgotten";
export type FactKind = "said" | "decision" | "fact" | "preference" | "profile";
export type EntityKind = "person" | "place" | "topic";
export type DocKind = "episode" | "fact" | "commitment";

export interface Episode {
  id: number;
  kind: "auto" | "note";
  status: EpisodeStatus;
  attempts: number;
  started_at: string;
  ended_at: string;
  day: string;
  title: string;
  summary: string;
  place: string | null;
  category: string | null;
  task_id: number | null;
  left_off: string | null;
  stats: string;
  importance: number;
  pinned: number;
  origin: string;
  model: string | null;
  created_at: string;
  distilled_at: string | null;
}

export interface Fact {
  id: number;
  episode_id: number | null;
  kind: FactKind;
  text: string;
  about: string | null;
  at: string;
  origin: string;
  ext_key: string | null;
}

export interface Entity {
  id: number;
  kind: EntityKind;
  name: string;
  norm: string;
  aliases: string;
  detail: string | null;
  first_seen: string;
  last_seen: string;
  mentions: number;
}

export interface Commitment {
  id: number;
  text: string;
  norm_hash: string;
  direction: "promised" | "asked";
  who: string | null;
  due_at: string | null;
  status: "open" | "done" | "dropped";
  source: string;
  evidence: string | null;
  said_at: string;
  episode_id: number | null;
  item_id: number | null;
  task_id: number | null;
  created_at: string;
  updated_at: string;
}

export interface CommitmentInput {
  text: string;
  direction: "promised" | "asked";
  who?: string | null;
  due_at?: string | null;
  source: string;
  evidence?: string | null;
  said_at: string;
  episode_id?: number | null;
  item_id?: number | null;
  task_id?: number | null;
}

export interface Doc {
  id: number;
  kind: DocKind;
  ref_id: number;
  episode_id: number | null;
  at: string;
  text: string;
  embedding: Buffer | null;
  embed_model: string | null;
}

export const normName = (s: string) =>
  s
    .toLowerCase()
    .normalize("NFKC")
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();

export const commitmentHash = (text: string) =>
  crypto.createHash("sha1").update(normaliseTitle(text)).digest("hex").slice(0, 16);

const nowIso = () => new Date().toISOString();

export class MemoryStore {
  constructor(readonly db: Database.Database) {
    // Scrub forgotten text out of the FTS index too (SQLite 3.42+; harmless if unsupported).
    try {
      db.prepare(`INSERT INTO mem_fts(mem_fts, rank) VALUES('secure-delete', 1)`).run();
    } catch {
      /* older SQLite */
    }
  }

  // ---------- episodes ----------

  /** Adds an episode cut from the timeline. Returns null if one already starts at that time. */
  addAutoEpisode(e: {
    started_at: string;
    ended_at: string;
    day: string;
    title: string;
    summary: string;
    place?: string | null;
    category?: string | null;
    task_id?: number | null;
    stats?: unknown;
    importance?: number;
    status?: EpisodeStatus;
  }): number | null {
    const r = this.db
      .prepare(
        `INSERT INTO mem_episodes (kind, status, started_at, ended_at, day, title, summary, place, category, task_id, stats, importance)
         VALUES ('auto', @status, @started_at, @ended_at, @day, @title, @summary, @place, @category, @task_id, @stats, @importance)
         ON CONFLICT DO NOTHING`,
      )
      .run({
        status: e.status ?? "pending",
        started_at: e.started_at,
        ended_at: e.ended_at,
        day: e.day,
        title: e.title,
        summary: e.summary,
        place: e.place ?? null,
        category: e.category ?? null,
        task_id: e.task_id ?? null,
        stats: JSON.stringify(e.stats ?? {}),
        importance: e.importance ?? 0.3,
      });
    if (!r.changes) return null;
    const id = Number(r.lastInsertRowid);
    this.refreshEpisodeDoc(id);
    return id;
  }

  /** A memory written by hand, by the phone or by another AI app. Searchable at once. */
  addNote(n: {
    text: string;
    at: string;
    day: string;
    origin: string;
    title?: string | null;
    place?: string | null;
    people?: string[];
    topics?: string[];
    importance?: number;
  }): number {
    const title = n.title?.trim() || n.text.split(/\s+/).slice(0, 8).join(" ");
    const r = this.db
      .prepare(
        `INSERT INTO mem_episodes (kind, status, started_at, ended_at, day, title, summary, place, importance, origin, distilled_at)
         VALUES ('note', 'distilled', @at, @at, @day, @title, @text, @place, @importance, @origin, @at)`,
      )
      .run({ at: n.at, day: n.day, title, text: n.text, place: n.place ?? null, importance: n.importance ?? 0.6, origin: n.origin });
    const id = Number(r.lastInsertRowid);
    for (const p of n.people ?? []) this.mention(this.upsertEntity("person", p, n.at), id);
    for (const t of n.topics ?? []) this.mention(this.upsertEntity("topic", t, n.at), id);
    if (n.place) this.mention(this.upsertEntity("place", n.place, n.at), id);
    this.refreshEpisodeDoc(id);
    return id;
  }

  getEpisode(id: number): Episode | null {
    return (this.db.prepare(`SELECT * FROM mem_episodes WHERE id=?`).get(id) as Episode | undefined) ?? null;
  }

  updateEpisode(id: number, patch: Partial<Omit<Episode, "id" | "kind" | "stats">> & { stats?: unknown }) {
    const keys = Object.keys(patch) as Array<keyof typeof patch>;
    if (!keys.length) return;
    const row: Record<string, unknown> = { id };
    for (const k of keys) row[k] = k === "stats" ? JSON.stringify(patch.stats) : patch[k];
    this.db.prepare(`UPDATE mem_episodes SET ${keys.map((k) => `${k}=@${k}`).join(", ")} WHERE id=@id`).run(row);
    this.refreshEpisodeDoc(id);
  }

  episodes(q: { from?: string; to?: string; entityId?: number; limit?: number; before?: string; status?: EpisodeStatus } = {}): Episode[] {
    const where = [`e.status != 'forgotten'`];
    const args: unknown[] = [];
    if (q.from) (where.push(`e.ended_at > ?`), args.push(q.from));
    if (q.to) (where.push(`e.started_at < ?`), args.push(q.to));
    if (q.before) (where.push(`e.started_at < ?`), args.push(q.before));
    if (q.status) (where.push(`e.status = ?`), args.push(q.status));
    if (q.entityId) (where.push(`e.id IN (SELECT episode_id FROM mem_mentions WHERE entity_id=?)`), args.push(q.entityId));
    return this.db
      .prepare(`SELECT e.* FROM mem_episodes e WHERE ${where.join(" AND ")} ORDER BY e.started_at DESC LIMIT ?`)
      .all(...args, q.limit ?? 50) as Episode[];
  }

  /** Episodes waiting for the model, oldest first (they expire first). */
  pendingEpisodes(limit: number): Episode[] {
    return this.db
      .prepare(`SELECT * FROM mem_episodes WHERE status='pending' ORDER BY started_at LIMIT ?`)
      .all(limit) as Episode[];
  }

  countByStatus(): Record<string, number> {
    const rows = this.db.prepare(`SELECT status, COUNT(*) n FROM mem_episodes GROUP BY status`).all() as Array<{ status: string; n: number }>;
    return Object.fromEntries(rows.map((r) => [r.status, r.n]));
  }

  // ---------- facts ----------

  addFact(f: { episode_id?: number | null; kind: FactKind; text: string; about?: string | null; at: string; origin?: string; ext_key?: string | null }): number {
    const row = { episode_id: null, about: null, origin: "hub", ext_key: null, ...f };
    if (row.ext_key) {
      const existing = this.db.prepare(`SELECT id FROM mem_facts WHERE ext_key=?`).get(row.ext_key) as { id: number } | undefined;
      if (existing) {
        this.db.prepare(`UPDATE mem_facts SET kind=@kind, text=@text, about=@about, at=@at WHERE id=@id`).run({ ...row, id: existing.id });
        this.refreshFactDoc(existing.id);
        return existing.id;
      }
    }
    const r = this.db
      .prepare(
        `INSERT INTO mem_facts (episode_id, kind, text, about, at, origin, ext_key) VALUES (@episode_id, @kind, @text, @about, @at, @origin, @ext_key)`,
      )
      .run(row);
    const id = Number(r.lastInsertRowid);
    this.refreshFactDoc(id);
    return id;
  }

  getFact(id: number): Fact | null {
    return (this.db.prepare(`SELECT * FROM mem_facts WHERE id=?`).get(id) as Fact | undefined) ?? null;
  }

  factsFor(episodeId: number): Fact[] {
    return this.db.prepare(`SELECT * FROM mem_facts WHERE episode_id=? ORDER BY id`).all(episodeId) as Fact[];
  }

  profile(): Fact[] {
    return this.db
      .prepare(`SELECT * FROM mem_facts WHERE kind IN ('profile','preference') ORDER BY at DESC LIMIT 100`)
      .all() as Fact[];
  }

  deleteFact(id: number): boolean {
    return this.db.transaction(() => {
      this.db.prepare(`DELETE FROM mem_docs WHERE kind='fact' AND ref_id=?`).run(id);
      return this.db.prepare(`DELETE FROM mem_facts WHERE id=?`).run(id).changes > 0;
    })();
  }

  // ---------- entities ----------

  upsertEntity(kind: EntityKind, name: string, at: string, detail?: string | null): number {
    const clean = name.trim().slice(0, 120);
    const norm = normName(clean);
    const existing = this.db.prepare(`SELECT id, first_seen, last_seen FROM mem_entities WHERE kind=? AND norm=?`).get(kind, norm) as
      | { id: number; first_seen: string; last_seen: string }
      | undefined;
    if (existing) {
      this.db
        .prepare(
          `UPDATE mem_entities SET first_seen=MIN(first_seen, @at), last_seen=MAX(last_seen, @at), detail=COALESCE(@detail, detail) WHERE id=@id`,
        )
        .run({ at, detail: detail ?? null, id: existing.id });
      return existing.id;
    }
    const r = this.db
      .prepare(
        `INSERT INTO mem_entities (kind, name, norm, detail, first_seen, last_seen, mentions) VALUES (?, ?, ?, ?, ?, ?, 0)`,
      )
      .run(kind, clean, norm, detail ?? null, at, at);
    return Number(r.lastInsertRowid);
  }

  mention(entityId: number, episodeId: number) {
    const r = this.db.prepare(`INSERT OR IGNORE INTO mem_mentions (entity_id, episode_id) VALUES (?, ?)`).run(entityId, episodeId);
    if (r.changes) this.db.prepare(`UPDATE mem_entities SET mentions = mentions + 1 WHERE id=?`).run(entityId);
  }

  entities(q: { kind?: EntityKind; q?: string; limit?: number } = {}): Entity[] {
    const where: string[] = [];
    const args: unknown[] = [];
    if (q.kind) (where.push(`kind=?`), args.push(q.kind));
    if (q.q) (where.push(`norm LIKE ?`), args.push(`%${normName(q.q)}%`));
    return this.db
      .prepare(
        `SELECT * FROM mem_entities ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY last_seen DESC LIMIT ?`,
      )
      .all(...args, q.limit ?? 100) as Entity[];
  }

  getEntity(id: number): Entity | null {
    return (this.db.prepare(`SELECT * FROM mem_entities WHERE id=?`).get(id) as Entity | undefined) ?? null;
  }

  entitiesFor(episodeId: number): Entity[] {
    return this.db
      .prepare(`SELECT e.* FROM mem_entities e JOIN mem_mentions m ON m.entity_id=e.id WHERE m.episode_id=? ORDER BY e.kind, e.name`)
      .all(episodeId) as Entity[];
  }

  /** Every entity whose name appears in the text, longest names first. */
  entitiesIn(text: string): Entity[] {
    const t = ` ${normName(text)} `;
    const all = this.db.prepare(`SELECT * FROM mem_entities WHERE length(norm) >= 2 ORDER BY length(norm) DESC LIMIT 2000`).all() as Entity[];
    return all.filter((e) => {
      if (t.includes(` ${e.norm} `) || (e.norm.length >= 4 && t.includes(e.norm))) return true;
      const aliases = JSON.parse(e.aliases) as string[];
      return aliases.some((a) => t.includes(` ${normName(a)} `));
    });
  }

  // ---------- commitments ----------

  /** Adds an open commitment unless an identical one is already open; returns the id either way. */
  addCommitment(c: CommitmentInput): { id: number; created: boolean } {
    const norm_hash = commitmentHash(c.text);
    const row = { who: null, due_at: null, evidence: null, episode_id: null, item_id: null, task_id: null, ...c, norm_hash };
    const r = this.db
      .prepare(
        `INSERT INTO commitments (text, norm_hash, direction, who, due_at, source, evidence, said_at, episode_id, item_id, task_id)
         VALUES (@text, @norm_hash, @direction, @who, @due_at, @source, @evidence, @said_at, @episode_id, @item_id, @task_id)
         ON CONFLICT DO NOTHING`,
      )
      .run(row);
    if (r.changes) {
      const id = Number(r.lastInsertRowid);
      this.refreshCommitmentDoc(id);
      return { id, created: true };
    }
    const existing = this.db.prepare(`SELECT id FROM commitments WHERE norm_hash=? AND status='open'`).get(norm_hash) as { id: number };
    // Fill in links the first sighting did not have.
    this.db
      .prepare(
        `UPDATE commitments SET task_id=COALESCE(task_id, @task_id), episode_id=COALESCE(episode_id, @episode_id),
           item_id=COALESCE(item_id, @item_id), due_at=COALESCE(due_at, @due_at), who=COALESCE(who, @who) WHERE id=@id`,
      )
      .run({ ...row, id: existing.id });
    return { id: existing.id, created: false };
  }

  getCommitment(id: number): Commitment | null {
    return (this.db.prepare(`SELECT * FROM commitments WHERE id=?`).get(id) as Commitment | undefined) ?? null;
  }

  linkCommitment(id: number, patch: { episode_id?: number | null; task_id?: number | null }) {
    this.db
      .prepare(`UPDATE commitments SET episode_id=COALESCE(@episode_id, episode_id), task_id=COALESCE(@task_id, task_id) WHERE id=@id`)
      .run({ episode_id: null, task_id: null, ...patch, id });
  }

  commitments(q: { status?: "open" | "done" | "dropped" | "all"; from?: string; to?: string; direction?: string; limit?: number } = {}): Commitment[] {
    const where: string[] = [];
    const args: unknown[] = [];
    if (q.status && q.status !== "all") (where.push(`status=?`), args.push(q.status));
    if (q.direction) (where.push(`direction=?`), args.push(q.direction));
    if (q.from) (where.push(`(said_at >= ? OR due_at >= ?)`), args.push(q.from, q.from));
    if (q.to) (where.push(`(said_at < ? OR (due_at IS NOT NULL AND due_at < ?))`), args.push(q.to, q.to));
    return this.db
      .prepare(
        `SELECT * FROM commitments ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
         ORDER BY status='open' DESC, due_at IS NULL, due_at, said_at DESC LIMIT ?`,
      )
      .all(...args, q.limit ?? 200) as Commitment[];
  }

  setCommitmentStatus(id: number, status: "open" | "done" | "dropped") {
    this.db.prepare(`UPDATE commitments SET status=?, updated_at=? WHERE id=?`).run(status, nowIso(), id);
  }

  // ---------- search docs ----------

  private upsertDoc(kind: DocKind, refId: number, episodeId: number | null, at: string, text: string) {
    const existing = this.db.prepare(`SELECT id, text FROM mem_docs WHERE kind=? AND ref_id=?`).get(kind, refId) as
      | { id: number; text: string }
      | undefined;
    if (existing) {
      if (existing.text === text) return;
      // New text needs a new embedding.
      this.db.prepare(`UPDATE mem_docs SET text=?, at=?, episode_id=?, embedding=NULL, embed_model=NULL WHERE id=?`).run(text, at, episodeId, existing.id);
      return;
    }
    this.db.prepare(`INSERT INTO mem_docs (kind, ref_id, episode_id, at, text) VALUES (?, ?, ?, ?, ?)`).run(kind, refId, episodeId, at, text);
  }

  refreshEpisodeDoc(id: number) {
    const e = this.getEpisode(id);
    if (!e) return;
    if (e.status === "forgotten") {
      this.db.prepare(`DELETE FROM mem_docs WHERE kind='episode' AND ref_id=?`).run(id);
      return;
    }
    const ents = this.entitiesFor(id);
    const names = (k: EntityKind) => ents.filter((x) => x.kind === k).map((x) => x.name);
    const parts = [
      `${e.title}.`,
      e.summary,
      e.place ? `Place: ${e.place}.` : "",
      names("person").length ? `People: ${names("person").join(", ")}.` : "",
      names("topic").length ? `Topics: ${names("topic").join(", ")}.` : "",
      e.left_off ? `Left off: ${e.left_off}.` : "",
    ];
    this.upsertDoc("episode", id, id, e.started_at, parts.filter(Boolean).join(" "));
  }

  private refreshFactDoc(id: number) {
    const f = this.getFact(id);
    if (!f) return;
    this.upsertDoc("fact", id, f.episode_id, f.at, f.about ? `${f.text} (about ${f.about})` : f.text);
  }

  refreshCommitmentDoc(id: number) {
    const c = this.getCommitment(id);
    if (!c) return;
    const lead = c.direction === "promised" ? "Promised" : "Asked to";
    const text = `${lead}: ${c.text}${c.who ? ` (${c.direction === "promised" ? "to" : "by"} ${c.who})` : ""}${c.evidence ? `. "${c.evidence}"` : ""}`;
    this.upsertDoc("commitment", id, c.episode_id, c.said_at, text);
  }

  getDoc(id: number): Doc | null {
    return (this.db.prepare(`SELECT * FROM mem_docs WHERE id=?`).get(id) as Doc | undefined) ?? null;
  }

  docsMissingEmbedding(model: string, limit: number): Array<{ id: number; text: string }> {
    return this.db
      .prepare(`SELECT id, text FROM mem_docs WHERE embedding IS NULL OR embed_model != ? ORDER BY at DESC LIMIT ?`)
      .all(model, limit) as Array<{ id: number; text: string }>;
  }

  setEmbedding(docId: number, vec: Float32Array, model: string) {
    this.db.prepare(`UPDATE mem_docs SET embedding=?, embed_model=? WHERE id=?`).run(Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength), model, docId);
  }

  embeddedDocs(model: string, from?: string, to?: string): Array<{ id: number; embedding: Buffer }> {
    const where = [`embed_model = ?`, `embedding IS NOT NULL`];
    const args: unknown[] = [model];
    if (from) (where.push(`at >= ?`), args.push(from));
    if (to) (where.push(`at < ?`), args.push(to));
    return this.db.prepare(`SELECT id, embedding FROM mem_docs WHERE ${where.join(" AND ")}`).all(...args) as Array<{ id: number; embedding: Buffer }>;
  }

  // ---------- forgetting ----------

  /**
   * Forgets an episode with its facts, links and search entries. An automatic episode leaves a
   * blank tombstone (times only) so it is not cut again from raw data that still exists.
   */
  forgetEpisode(id: number): boolean {
    const e = this.getEpisode(id);
    if (!e) return false;
    this.db.transaction(() => {
      const factIds = this.db.prepare(`SELECT id FROM mem_facts WHERE episode_id=?`).all(id) as Array<{ id: number }>;
      for (const f of factIds) this.db.prepare(`DELETE FROM mem_docs WHERE kind='fact' AND ref_id=?`).run(f.id);
      this.db.prepare(`DELETE FROM mem_facts WHERE episode_id=?`).run(id);
      const ents = this.db.prepare(`SELECT entity_id FROM mem_mentions WHERE episode_id=?`).all(id) as Array<{ entity_id: number }>;
      this.db.prepare(`DELETE FROM mem_mentions WHERE episode_id=?`).run(id);
      for (const x of ents) this.db.prepare(`UPDATE mem_entities SET mentions = MAX(0, mentions - 1) WHERE id=?`).run(x.entity_id);
      this.db.prepare(`DELETE FROM mem_docs WHERE kind='episode' AND ref_id=?`).run(id);
      // Commitments keep living as tasks, but lose the link and their quoted words.
      const cs = this.db.prepare(`SELECT id FROM commitments WHERE episode_id=?`).all(id) as Array<{ id: number }>;
      this.db.prepare(`UPDATE commitments SET episode_id=NULL, evidence=NULL WHERE episode_id=?`).run(id);
      for (const c of cs) this.refreshCommitmentDoc(c.id);
      if (e.kind === "auto") {
        this.db
          .prepare(
            `UPDATE mem_episodes SET status='forgotten', title='', summary='', place=NULL, category=NULL, task_id=NULL, left_off=NULL, stats='{}', model=NULL WHERE id=?`,
          )
          .run(id);
      } else {
        this.db.prepare(`DELETE FROM mem_episodes WHERE id=?`).run(id);
      }
    })();
    return true;
  }

  /** Forgets every episode overlapping [from, to), and facts and commitments made in it. */
  forgetRange(fromIso: string, toIso: string): number {
    const ids = this.db
      .prepare(`SELECT id FROM mem_episodes WHERE started_at < ? AND ended_at > ? AND status != 'forgotten'`)
      .all(toIso, fromIso) as Array<{ id: number }>;
    // Notes are a single instant, so started_at == ended_at.
    const notes = this.db
      .prepare(`SELECT id FROM mem_episodes WHERE kind='note' AND started_at >= ? AND started_at < ?`)
      .all(fromIso, toIso) as Array<{ id: number }>;
    const all = new Set([...ids, ...notes].map((r) => r.id));
    for (const id of all) this.forgetEpisode(id);
    this.db.transaction(() => {
      const loose = this.db.prepare(`SELECT id FROM mem_facts WHERE episode_id IS NULL AND at >= ? AND at < ?`).all(fromIso, toIso) as Array<{ id: number }>;
      for (const f of loose) this.deleteFact(f.id);
      const cs = this.db.prepare(`SELECT id FROM commitments WHERE said_at >= ? AND said_at < ? AND evidence IS NOT NULL`).all(fromIso, toIso) as Array<{ id: number }>;
      this.db.prepare(`UPDATE commitments SET evidence=NULL WHERE said_at >= ? AND said_at < ?`).run(fromIso, toIso);
      for (const c of cs) this.refreshCommitmentDoc(c.id);
    })();
    this.db.pragma("wal_checkpoint(TRUNCATE)");
    return all.size;
  }

  /** Forgets a person, place or topic: the entity and every episode that mentions it. */
  forgetEntity(id: number): number {
    const eps = this.db.prepare(`SELECT episode_id FROM mem_mentions WHERE entity_id=?`).all(id) as Array<{ episode_id: number }>;
    for (const e of eps) this.forgetEpisode(e.episode_id);
    const ent = this.getEntity(id);
    if (ent) {
      const facts = this.db.prepare(`SELECT id FROM mem_facts WHERE about IS NOT NULL`).all() as Array<{ id: number }>;
      for (const f of facts) {
        const fact = this.getFact(f.id);
        if (fact?.about && normName(fact.about) === ent.norm) this.deleteFact(f.id);
      }
      this.db.prepare(`DELETE FROM mem_entities WHERE id=?`).run(id);
    }
    this.db.pragma("wal_checkpoint(TRUNCATE)");
    return eps.length;
  }

  /**
   * Hourly upkeep: drop tombstones once the raw data they guard is gone, and (only if
   * MEMORY_RETENTION_DAYS is set) memories older than that. Pinned memories are always kept.
   */
  prune(now: Date, rawHours: number, retentionDays: number) {
    const raw = new Date(now.getTime() - (rawHours + 1) * 3600_000).toISOString();
    let old = 0;
    this.db.prepare(`DELETE FROM mem_episodes WHERE status='forgotten' AND ended_at < ?`).run(raw);
    if (retentionDays > 0) {
      const cutoff = new Date(now.getTime() - retentionDays * 86400_000).toISOString();
      const ids = this.db
        .prepare(`SELECT id FROM mem_episodes WHERE pinned=0 AND ended_at < ? AND status != 'forgotten'`)
        .all(cutoff) as Array<{ id: number }>;
      for (const r of ids) this.forgetEpisode(r.id);
      this.db.prepare(`DELETE FROM mem_episodes WHERE status='forgotten' AND ended_at < ?`).run(cutoff);
      old = ids.length;
    }
    return { expired: old };
  }
}
