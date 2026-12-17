/**
 * Tables for the first-launch sweep. Raw metadata goes to sweep_records (never message bodies),
 * what the assistant concludes goes to profile_entities with evidence pointers back to it.
 */
export const BOOTSTRAP_SCHEMA = `
CREATE TABLE IF NOT EXISTS bootstrap_jobs (
  id TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  state TEXT NOT NULL,             -- pending, running, blocked, done, error
  cursor TEXT NOT NULL DEFAULT '{}',
  done INTEGER NOT NULL DEFAULT 0,
  total INTEGER,
  note TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_at TEXT,
  run INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL
);

-- Metadata only: who, when, subject or title, a short snippet for mail (cleared after use).
CREATE TABLE IF NOT EXISTS sweep_records (
  id INTEGER PRIMARY KEY,
  source TEXT NOT NULL,            -- gmail, calendar, drive, gtasks, gcontacts, moodle, files, browser, imessage, notes, contacts, apps, screenpipe
  kind TEXT NOT NULL,              -- mail, event, file, task, contact, message, note, visit_day, app, screen_day
  ref TEXT NOT NULL,
  at TEXT NOT NULL,
  thread TEXT,
  direction TEXT,                  -- in, out
  who TEXT,
  title TEXT,
  snippet TEXT,
  meta TEXT,
  UNIQUE(source, ref)
);
CREATE INDEX IF NOT EXISTS sweep_kind_at ON sweep_records(kind, at);
CREATE INDEX IF NOT EXISTS sweep_who ON sweep_records(who, at);
CREATE INDEX IF NOT EXISTS sweep_thread ON sweep_records(source, thread, at);

CREATE TABLE IF NOT EXISTS profile_entities (
  id INTEGER PRIMARY KEY,
  kind TEXT NOT NULL,              -- person, commitment, course, deadline, routine, place, project, open_loop, preference, service
  key TEXT NOT NULL,
  title TEXT NOT NULL,
  detail TEXT,
  attrs TEXT NOT NULL DEFAULT '{}',
  at TEXT,                         -- when it happens or is due, if it has a time
  confidence REAL NOT NULL,
  derived_by TEXT NOT NULL,        -- rules, model
  origin TEXT NOT NULL DEFAULT 'bootstrap',
  status TEXT NOT NULL DEFAULT 'active',
  first_seen TEXT, last_seen TEXT,
  updated_at TEXT NOT NULL,
  UNIQUE(kind, key)
);
CREATE INDEX IF NOT EXISTS profile_kind ON profile_entities(kind, confidence DESC);

CREATE TABLE IF NOT EXISTS profile_evidence (
  id INTEGER PRIMARY KEY,
  entity_id INTEGER NOT NULL REFERENCES profile_entities(id) ON DELETE CASCADE,
  source TEXT NOT NULL,
  ref TEXT NOT NULL,
  at TEXT NOT NULL,
  note TEXT,
  UNIQUE(entity_id, source, ref)
);
CREATE INDEX IF NOT EXISTS evidence_entity ON profile_evidence(entity_id, at DESC);
`;
