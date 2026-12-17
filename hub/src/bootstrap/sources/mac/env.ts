import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { Unavailable } from "../../job.js";

/** Everything the Mac readers touch, so tests can point them at fixtures. */
export interface MacEnv {
  home: string;
  tmpDir: string;
  platform: string;
  exec(cmd: string, args: string[], timeoutMs?: number): Promise<string>;
  exists(p: string): boolean;
  readdir(p: string): string[];
  stat(p: string): fs.Stats;
}

export function realMacEnv(dataDir: string): MacEnv {
  return {
    home: os.homedir(),
    tmpDir: path.join(dataDir, "tmp"),
    platform: process.platform,
    exec: (cmd, args, timeoutMs = 60_000) =>
      new Promise((resolve, reject) =>
        // Low priority, so the sweep never competes with what Scott is doing.
        execFile("/usr/bin/nice", ["-n", "15", cmd, ...args], { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 }, (err, out) =>
          err ? reject(err) : resolve(out),
        ),
      ),
    exists: (p) => fs.existsSync(p),
    readdir: (p) => fs.readdirSync(p),
    stat: (p) => fs.statSync(p),
  };
}

export const FDA_NOTE = "Needs Full Disk Access for the assistant";

const isPermission = (err: unknown) => {
  const code = (err as { code?: string }).code ?? "";
  const msg = String((err as Error).message ?? "");
  return code === "EPERM" || code === "EACCES" || /SQLITE_CANTOPEN|unable to open|authorization denied|not authorized/i.test(code + msg);
};

const COPY_LIMIT = 150 * 1024 * 1024;
const KEEP_OPEN_MS = 2 * 60_000;
const cache = new Map<string, { db: Database.Database; dest: string | null; mtimeMs: number; timer: NodeJS.Timeout | null }>();

function release(file: string) {
  const c = cache.get(file);
  if (!c) return;
  cache.delete(file);
  try {
    c.db.close();
  } finally {
    if (c.dest) cleanup(c.dest);
  }
}

/** Closes every database the sweep has open (e.g. on shutdown). */
export function closeAll() {
  for (const f of [...cache.keys()]) release(f);
}

/**
 * Opens a Mac app's SQLite database without ever locking or changing it: copies the file (and
 * its -wal) into a private temp folder and opens the copy read-only. Very large files (a big
 * Messages or Screenpipe database) are opened read-only in place instead of copied. The handle is
 * kept for a couple of minutes so consecutive steps don't copy again. Protected files (Messages,
 * Notes, Safari) throw Unavailable until Full Disk Access is granted.
 */
export function openCopy(env: MacEnv, file: string, onMissing = "Not found on this Mac"): { db: Database.Database; close(): void } {
  if (!env.exists(file)) {
    // A protected folder can hide its files entirely; check whether we can list the folder.
    try {
      env.readdir(path.dirname(file));
    } catch (err) {
      if (isPermission(err)) throw new Unavailable(FDA_NOTE);
    }
    throw new Unavailable(onMissing);
  }
  let st: fs.Stats;
  try {
    st = env.stat(file);
  } catch (err) {
    if (isPermission(err)) throw new Unavailable(FDA_NOTE);
    throw err;
  }
  const hit = cache.get(file);
  if (hit && (hit.dest === null || hit.mtimeMs === st.mtimeMs)) {
    if (hit.timer) clearTimeout(hit.timer);
    hit.timer = null;
  } else {
    if (hit) release(file);
    let dest: string | null = null;
    let db: Database.Database;
    try {
      if (st.size > COPY_LIMIT) {
        db = new Database(file, { readonly: true, fileMustExist: true });
      } else {
        fs.mkdirSync(env.tmpDir, { recursive: true, mode: 0o700 });
        dest = path.join(env.tmpDir, `${path.basename(file)}.${process.pid}.${Date.now()}`);
        fs.copyFileSync(file, dest);
        for (const ext of ["-wal", "-shm"]) if (env.exists(file + ext)) fs.copyFileSync(file + ext, dest + ext);
        fs.chmodSync(dest, 0o600);
        db = new Database(dest, { readonly: true, fileMustExist: true });
      }
      db.prepare("SELECT 1 FROM sqlite_master LIMIT 1").get();
    } catch (err) {
      if (dest) cleanup(dest);
      if (isPermission(err)) throw new Unavailable(FDA_NOTE);
      throw err;
    }
    cache.set(file, { db, dest, mtimeMs: st.mtimeMs, timer: null });
  }
  const entry = cache.get(file)!;
  return {
    db: entry.db,
    close() {
      if (entry.timer) clearTimeout(entry.timer);
      entry.timer = setTimeout(() => release(file), KEEP_OPEN_MS);
      entry.timer.unref?.();
    },
  };
}

function cleanup(dest: string) {
  for (const ext of ["", "-wal", "-shm"]) {
    try {
      fs.rmSync(dest + ext, { force: true });
    } catch {
      /* ignore */
    }
  }
}

export function requireMac(env: MacEnv) {
  if (env.platform !== "darwin") throw new Unavailable("Only on a Mac");
}

export const columns = (db: Database.Database, table: string): string[] =>
  (db.prepare(`PRAGMA table_info(${JSON.stringify(table)})`).all() as Array<{ name: string }>).map((c) => c.name);

export const tables = (db: Database.Database): string[] =>
  (db.prepare(`SELECT name FROM sqlite_master WHERE type='table'`).all() as Array<{ name: string }>).map((r) => r.name);

export { isPermission };
