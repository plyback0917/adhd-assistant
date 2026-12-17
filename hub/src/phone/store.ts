import { createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import type Database from "better-sqlite3";

export const PHONE_SCHEMA = `
-- Phones (and other browsers) paired with the hub. Only a hash of each token is kept.
CREATE TABLE IF NOT EXISTS devices (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  scope TEXT NOT NULL DEFAULT 'app',
  created_at TEXT NOT NULL,
  last_seen_at TEXT,
  revoked_at TEXT
);
-- One-time codes shown on the Mac to pair a phone.
CREATE TABLE IF NOT EXISTS pairing_codes (
  code_hash TEXT PRIMARY KEY,
  expires_at TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  used_at TEXT
);
-- Web Push subscriptions for Lock Screen notifications.
CREATE TABLE IF NOT EXISTS push_subscriptions (
  id INTEGER PRIMARY KEY,
  device_id INTEGER,
  endpoint TEXT NOT NULL UNIQUE,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_ok_at TEXT,
  fail_count INTEGER NOT NULL DEFAULT 0
);
-- Quick notes and "remind me" from the phone. client_id makes a retried upload harmless.
CREATE TABLE IF NOT EXISTS captures (
  id INTEGER PRIMARY KEY,
  client_id TEXT NOT NULL UNIQUE,
  device_id INTEGER,
  kind TEXT NOT NULL,          -- note | remind
  text TEXT NOT NULL,
  remind_at TEXT,
  occurred_at TEXT NOT NULL,
  event_id INTEGER,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS reminders (
  id INTEGER PRIMARY KEY,
  capture_id INTEGER,
  text TEXT NOT NULL,
  fire_at TEXT NOT NULL,
  fired_at TEXT,
  done_at TEXT
);
CREATE INDEX IF NOT EXISTS reminders_due ON reminders(fired_at, fire_at);
`;

export interface Device {
  id: number;
  name: string;
  scope: string;
  created_at: string;
  last_seen_at: string | null;
  revoked_at: string | null;
}

export interface PushSubscriptionRow {
  id: number;
  device_id: number | null;
  endpoint: string;
  p256dh: string;
  auth: string;
  fail_count: number;
}

export interface Capture {
  id: number;
  client_id: string;
  device_id: number | null;
  kind: "note" | "remind";
  text: string;
  remind_at: string | null;
  occurred_at: string;
  event_id: number | null;
  created_at: string;
}

export interface Reminder {
  id: number;
  capture_id: number | null;
  text: string;
  fire_at: string;
  fired_at: string | null;
  done_at: string | null;
}

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
// No 0/O or 1/I/L, so the code is easy to read off the Mac and type on the phone.
const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
export const PAIR_CODE_MINUTES = 10;
export const PAIR_MAX_ATTEMPTS = 5;

export class PhoneStore {
  constructor(readonly db: Database.Database) {}

  // ---------- pairing ----------

  newPairingCode(now: Date): { code: string; expires_at: string } {
    let code = "";
    for (let i = 0; i < 8; i++) code += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
    const expires_at = new Date(now.getTime() + PAIR_CODE_MINUTES * 60_000).toISOString();
    // Reloading the page (or a background check) must not quietly kill the code already on screen,
    // so the last three unexpired codes all work. Expired and used ones are cleared.
    this.db.prepare("DELETE FROM pairing_codes WHERE expires_at <= ? OR used_at IS NOT NULL").run(now.toISOString());
    this.db
      .prepare("DELETE FROM pairing_codes WHERE code_hash NOT IN (SELECT code_hash FROM pairing_codes ORDER BY expires_at DESC LIMIT 2)")
      .run();
    this.db.prepare("INSERT INTO pairing_codes (code_hash, expires_at) VALUES (?, ?)").run(sha(code), expires_at);
    return { code, expires_at };
  }

  /**
   * Swaps a valid code for a device token (returned once, stored hashed). Every wrong guess
   * counts against the live codes, and after PAIR_MAX_ATTEMPTS they stop working.
   */
  claimPairingCode(code: string, name: string, now: Date): { token: string; device: Device } | null {
    const clean = code.toUpperCase().replace(/[^A-Z0-9]/g, "");
    const live = this.db
      .prepare("SELECT * FROM pairing_codes WHERE used_at IS NULL AND expires_at > ? AND attempts < ?")
      .all(now.toISOString(), PAIR_MAX_ATTEMPTS) as Array<{ code_hash: string; attempts: number }>;
    const a = Buffer.from(sha(clean));
    const hit = live.find((l) => {
      const b = Buffer.from(l.code_hash);
      return a.length === b.length && timingSafeEqual(a, b);
    });
    if (!hit) {
      // A wrong guess counts against every live code, so guessing stays hopeless.
      this.db.prepare("UPDATE pairing_codes SET attempts = attempts + 1 WHERE used_at IS NULL").run();
      return null;
    }
    this.db.prepare("UPDATE pairing_codes SET used_at = ? WHERE code_hash = ?").run(now.toISOString(), hit.code_hash);
    const token = randomBytes(32).toString("base64url");
    const r = this.db
      .prepare("INSERT INTO devices (name, token_hash, created_at) VALUES (?, ?, ?)")
      .run(name.slice(0, 60) || "iPhone", sha(token), now.toISOString());
    return { token, device: this.device(Number(r.lastInsertRowid))! };
  }

  /** The paired device a token belongs to, or null if unknown or unpaired. */
  deviceForToken(token: string, now: Date): Device | null {
    if (!token) return null;
    const d = this.db
      .prepare("SELECT id, name, scope, created_at, last_seen_at, revoked_at FROM devices WHERE token_hash = ? AND revoked_at IS NULL")
      .get(sha(token)) as Device | undefined;
    if (!d) return null;
    // Write last-seen at most once a minute.
    if (!d.last_seen_at || now.getTime() - Date.parse(d.last_seen_at) > 60_000) {
      this.db.prepare("UPDATE devices SET last_seen_at = ? WHERE id = ?").run(now.toISOString(), d.id);
    }
    return d;
  }

  device(id: number): Device | null {
    return (
      (this.db
        .prepare("SELECT id, name, scope, created_at, last_seen_at, revoked_at FROM devices WHERE id = ?")
        .get(id) as Device | undefined) ?? null
    );
  }

  devices(): Device[] {
    return this.db
      .prepare("SELECT id, name, scope, created_at, last_seen_at, revoked_at FROM devices WHERE revoked_at IS NULL ORDER BY id")
      .all() as Device[];
  }

  revokeDevice(id: number, now: Date) {
    this.db.prepare("UPDATE devices SET revoked_at = ? WHERE id = ?").run(now.toISOString(), id);
    this.db.prepare("DELETE FROM push_subscriptions WHERE device_id = ?").run(id);
  }

  // ---------- push ----------

  saveSubscription(deviceId: number | null, s: { endpoint: string; p256dh: string; auth: string }, now: Date) {
    this.db
      .prepare(
        `INSERT INTO push_subscriptions (device_id, endpoint, p256dh, auth, created_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(endpoint) DO UPDATE SET device_id = excluded.device_id, p256dh = excluded.p256dh,
           auth = excluded.auth, fail_count = 0`,
      )
      .run(deviceId, s.endpoint, s.p256dh, s.auth, now.toISOString());
  }

  deleteSubscription(endpoint: string) {
    this.db.prepare("DELETE FROM push_subscriptions WHERE endpoint = ?").run(endpoint);
  }

  subscriptions(deviceId?: number): PushSubscriptionRow[] {
    return (
      deviceId === undefined
        ? this.db.prepare("SELECT * FROM push_subscriptions ORDER BY id").all()
        : this.db.prepare("SELECT * FROM push_subscriptions WHERE device_id = ? ORDER BY id").all(deviceId)
    ) as PushSubscriptionRow[];
  }

  pushOk(id: number, now: Date) {
    this.db.prepare("UPDATE push_subscriptions SET last_ok_at = ?, fail_count = 0 WHERE id = ?").run(now.toISOString(), id);
  }

  pushFailed(id: number) {
    this.db.prepare("UPDATE push_subscriptions SET fail_count = fail_count + 1 WHERE id = ?").run(id);
  }

  // ---------- captures and reminders ----------

  captureByClientId(clientId: string): Capture | null {
    return (this.db.prepare("SELECT * FROM captures WHERE client_id = ?").get(clientId) as Capture | undefined) ?? null;
  }

  addCapture(c: Omit<Capture, "id" | "created_at" | "event_id">, now: Date): Capture {
    const r = this.db
      .prepare(
        `INSERT INTO captures (client_id, device_id, kind, text, remind_at, occurred_at, created_at)
         VALUES (@client_id, @device_id, @kind, @text, @remind_at, @occurred_at, @created_at)`,
      )
      .run({ ...c, created_at: now.toISOString() });
    const id = Number(r.lastInsertRowid);
    if (c.kind === "remind" && c.remind_at) {
      this.db.prepare("INSERT INTO reminders (capture_id, text, fire_at) VALUES (?, ?, ?)").run(id, c.text, c.remind_at);
    }
    return this.db.prepare("SELECT * FROM captures WHERE id = ?").get(id) as Capture;
  }

  setCaptureEvent(id: number, eventId: number) {
    this.db.prepare("UPDATE captures SET event_id = ? WHERE id = ?").run(eventId, id);
  }

  recentCaptures(limit = 20): Capture[] {
    return this.db.prepare("SELECT * FROM captures ORDER BY occurred_at DESC, id DESC LIMIT ?").all(limit) as Capture[];
  }

  /** Reminders not yet done: upcoming ones and ones that already went off. */
  openReminders(limit = 50): Reminder[] {
    return this.db
      .prepare("SELECT * FROM reminders WHERE done_at IS NULL ORDER BY fire_at LIMIT ?")
      .all(limit) as Reminder[];
  }

  dueReminders(now: Date): Reminder[] {
    return this.db
      .prepare("SELECT * FROM reminders WHERE fired_at IS NULL AND done_at IS NULL AND fire_at <= ? ORDER BY fire_at")
      .all(now.toISOString()) as Reminder[];
  }

  markRemindersFired(ids: number[], now: Date) {
    const st = this.db.prepare("UPDATE reminders SET fired_at = ? WHERE id = ?");
    for (const id of ids) st.run(now.toISOString(), id);
  }

  setReminderDone(id: number, done: boolean, now: Date) {
    this.db.prepare("UPDATE reminders SET done_at = ? WHERE id = ?").run(done ? now.toISOString() : null, id);
  }

  /** Push a reminder later; it goes off again. */
  snoozeReminder(id: number, until: Date) {
    this.db.prepare("UPDATE reminders SET fire_at = ?, fired_at = NULL, done_at = NULL WHERE id = ?").run(until.toISOString(), id);
  }
}
