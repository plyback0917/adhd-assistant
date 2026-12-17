import type Database from "better-sqlite3";

export type FactKind =
  | "person"
  | "commitment"
  | "course"
  | "deadline"
  | "routine"
  | "place"
  | "project"
  | "open_loop"
  | "preference"
  | "service";

export interface FactSource {
  source: string; // gmail, imessage, calendar, ...
  ref: string; // message id, event id, path, ...
  at: string; // ISO time of the evidence
  note?: string;
}

/** One thing the assistant believes about Scott's life, with where it came from. */
export interface Fact {
  kind: FactKind;
  key: string; // stable id within the kind, e.g. "email:sam@x.com" or "thread:gmail:123"
  title: string;
  detail?: string;
  when?: string; // due date or time of the thing, if any
  confidence: number; // 0..1
  sources: FactSource[];
  attrs?: Record<string, unknown>;
  derivedBy?: "rules" | "model";
}

/**
 * Where the sweep's conclusions go. The default writes our own profile tables; the life-memory
 * store (hub/src/memory) provides its own sink with the same shape.
 */
export interface MemorySink {
  remember(fact: Fact): void | Promise<void>;
}

/** Fans a fact out to several sinks (our profile tables plus the life memory). */
export function teeSink(...sinks: MemorySink[]): MemorySink {
  return {
    async remember(f) {
      for (const s of sinks) await s.remember(f);
    },
  };
}

const MAX_EVIDENCE = 20;

export function sqliteSink(db: Database.Database): MemorySink {
  const upsert = db.prepare(
    `INSERT INTO profile_entities (kind, key, title, detail, attrs, at, confidence, derived_by, first_seen, last_seen, updated_at)
     VALUES (@kind, @key, @title, @detail, @attrs, @at, @confidence, @derived_by, @first, @last, @now)
     ON CONFLICT(kind, key) DO UPDATE SET
       title=excluded.title,
       detail=COALESCE(excluded.detail, profile_entities.detail),
       attrs=json_patch(profile_entities.attrs, excluded.attrs),
       at=COALESCE(excluded.at, profile_entities.at),
       confidence=CASE WHEN excluded.derived_by='model' THEN excluded.confidence
                       ELSE MAX(profile_entities.confidence, excluded.confidence) END,
       derived_by=CASE WHEN excluded.derived_by='model' THEN 'model' ELSE profile_entities.derived_by END,
       first_seen=MIN(COALESCE(profile_entities.first_seen, excluded.first_seen), COALESCE(excluded.first_seen, profile_entities.first_seen)),
       last_seen=MAX(COALESCE(profile_entities.last_seen, excluded.last_seen), COALESCE(excluded.last_seen, profile_entities.last_seen)),
       status='active',
       updated_at=excluded.updated_at
     RETURNING id`,
  );
  const addEvidence = db.prepare(
    `INSERT OR IGNORE INTO profile_evidence (entity_id, source, ref, at, note) VALUES (?, ?, ?, ?, ?)`,
  );
  const trim = db.prepare(
    `DELETE FROM profile_evidence WHERE entity_id=? AND id NOT IN
       (SELECT id FROM profile_evidence WHERE entity_id=? ORDER BY at DESC LIMIT ${MAX_EVIDENCE})`,
  );
  const write = db.transaction((f: Fact) => {
    const times = f.sources.map((s) => s.at).filter(Boolean).sort();
    const row = upsert.get({
      kind: f.kind,
      key: f.key,
      title: f.title.slice(0, 300),
      detail: f.detail?.slice(0, 1000) ?? null,
      attrs: JSON.stringify(f.attrs ?? {}),
      at: f.when ?? null,
      confidence: Math.max(0, Math.min(1, f.confidence)),
      derived_by: f.derivedBy ?? "rules",
      first: times[0] ?? null,
      last: times[times.length - 1] ?? null,
      now: new Date().toISOString(),
    }) as { id: number };
    for (const s of f.sources.slice(-MAX_EVIDENCE)) addEvidence.run(row.id, s.source, s.ref, s.at, s.note ?? null);
    trim.run(row.id, row.id);
  });
  return { remember: (f) => write(f) };
}
