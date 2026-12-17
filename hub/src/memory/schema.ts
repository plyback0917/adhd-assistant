/**
 * Long-term life memory. Raw capture (screen text, speech) is deleted after RAW_RETENTION_HOURS
 * and the timeline after ACTIVITY_RETENTION_DAYS; before that happens it is distilled into:
 *  - episodes ("memory bubbles"): one stretch of the day, 5-60 minutes, with a title and summary
 *  - facts: things said, decided or learnt, and profile lines
 *  - entities: people, places and topics, linked to the episodes that mention them
 *  - commitments: things Scott promised, or was asked, to do (linked to tasks)
 * Every episode, fact and commitment is one row in mem_docs, indexed by FTS5 and optionally embedded.
 */
export const MEMORY_SCHEMA = `
CREATE TABLE IF NOT EXISTS mem_episodes (
  id INTEGER PRIMARY KEY,
  kind TEXT NOT NULL DEFAULT 'auto',        -- auto (from capture), note (added by hand / phone / another AI)
  status TEXT NOT NULL DEFAULT 'pending',   -- pending, distilled, rules, failed, forgotten
  attempts INTEGER NOT NULL DEFAULT 0,
  started_at TEXT NOT NULL, ended_at TEXT NOT NULL,
  day TEXT NOT NULL,                        -- local YYYY-MM-DD
  title TEXT NOT NULL, summary TEXT NOT NULL DEFAULT '',
  place TEXT, category TEXT, task_id INTEGER, left_off TEXT,
  stats TEXT NOT NULL DEFAULT '{}',
  importance REAL NOT NULL DEFAULT 0.3,
  pinned INTEGER NOT NULL DEFAULT 0,
  origin TEXT NOT NULL DEFAULT 'hub',       -- hub, user, phone, mcp, bootstrap
  model TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  distilled_at TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS mem_ep_auto ON mem_episodes(started_at) WHERE kind='auto';
CREATE INDEX IF NOT EXISTS mem_ep_time ON mem_episodes(started_at, ended_at);
CREATE INDEX IF NOT EXISTS mem_ep_status ON mem_episodes(status, started_at);

CREATE TABLE IF NOT EXISTS mem_facts (
  id INTEGER PRIMARY KEY,
  episode_id INTEGER,
  kind TEXT NOT NULL,                       -- said, decision, fact, preference, profile
  text TEXT NOT NULL, about TEXT,
  at TEXT NOT NULL,
  origin TEXT NOT NULL DEFAULT 'hub',
  ext_key TEXT UNIQUE,                      -- lets importers (first-launch sweep) update instead of duplicate
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS mem_facts_ep ON mem_facts(episode_id);

CREATE TABLE IF NOT EXISTS mem_entities (
  id INTEGER PRIMARY KEY,
  kind TEXT NOT NULL,                       -- person, place, topic
  name TEXT NOT NULL, norm TEXT NOT NULL,
  aliases TEXT NOT NULL DEFAULT '[]',
  detail TEXT,
  first_seen TEXT NOT NULL, last_seen TEXT NOT NULL,
  mentions INTEGER NOT NULL DEFAULT 1,
  UNIQUE(kind, norm)
);
CREATE TABLE IF NOT EXISTS mem_mentions (
  entity_id INTEGER NOT NULL, episode_id INTEGER NOT NULL,
  PRIMARY KEY (entity_id, episode_id)
);
CREATE INDEX IF NOT EXISTS mem_mentions_ep ON mem_mentions(episode_id);

CREATE TABLE IF NOT EXISTS commitments (
  id INTEGER PRIMARY KEY,
  text TEXT NOT NULL, norm_hash TEXT NOT NULL,
  direction TEXT NOT NULL,                  -- promised (Scott said he'd do it), asked (someone asked him)
  who TEXT, due_at TEXT,
  status TEXT NOT NULL DEFAULT 'open',      -- open, done, dropped
  source TEXT NOT NULL,                     -- speech, mail, manual, mcp, bootstrap, memory
  evidence TEXT,
  said_at TEXT NOT NULL,
  episode_id INTEGER, item_id INTEGER, task_id INTEGER,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE UNIQUE INDEX IF NOT EXISTS commitments_open ON commitments(norm_hash) WHERE status='open';
CREATE INDEX IF NOT EXISTS commitments_task ON commitments(task_id);
CREATE TRIGGER IF NOT EXISTS commitments_follow_task AFTER UPDATE OF status ON tasks
BEGIN
  UPDATE commitments SET status=NEW.status, updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
  WHERE task_id=NEW.id AND status='open' AND NEW.status IN ('done','dropped');
END;

CREATE TABLE IF NOT EXISTS mem_docs (
  id INTEGER PRIMARY KEY,
  kind TEXT NOT NULL, ref_id INTEGER NOT NULL,   -- episode, fact, commitment
  episode_id INTEGER,
  at TEXT NOT NULL,
  text TEXT NOT NULL,
  embedding BLOB, embed_model TEXT,              -- Float32, L2-normalised
  UNIQUE(kind, ref_id)
);
CREATE INDEX IF NOT EXISTS mem_docs_at ON mem_docs(at);
CREATE VIRTUAL TABLE IF NOT EXISTS mem_fts USING fts5(
  text, content='mem_docs', content_rowid='id',
  tokenize='unicode61 remove_diacritics 2', prefix='2 3');
CREATE TRIGGER IF NOT EXISTS mem_docs_ai AFTER INSERT ON mem_docs BEGIN
  INSERT INTO mem_fts(rowid, text) VALUES (new.id, new.text); END;
CREATE TRIGGER IF NOT EXISTS mem_docs_ad AFTER DELETE ON mem_docs BEGIN
  INSERT INTO mem_fts(mem_fts, rowid, text) VALUES ('delete', old.id, old.text); END;
CREATE TRIGGER IF NOT EXISTS mem_docs_au AFTER UPDATE OF text ON mem_docs BEGIN
  INSERT INTO mem_fts(mem_fts, rowid, text) VALUES ('delete', old.id, old.text);
  INSERT INTO mem_fts(rowid, text) VALUES (new.id, new.text); END;
`;
