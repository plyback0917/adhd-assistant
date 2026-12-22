import fs from "node:fs";
import path from "node:path";

/**
 * Settings the app works out for itself while you connect things (the Tailscale address, Web Push
 * keys), kept in a 0600 file next to the database so nobody edits hub/.env by hand. Values in the
 * environment always win, so existing setups keep working.
 */
export interface LocalSettings {
  publicUrl?: string;
  tailscaleLogin?: string;
  vapidPublicKey?: string;
  vapidPrivateKey?: string;
}

let file = process.env.HUB_SETUP_PATH ?? "./data/setup.json";
let cache: { at: number; value: LocalSettings } | null = null;

/** Tests point this at a temp file. */
export function setLocalSettingsPath(p: string) {
  file = p;
  cache = null;
}

export function readLocalSettings(): LocalSettings {
  if (cache && Date.now() - cache.at < 2000) return cache.value;
  let value: LocalSettings = {};
  try {
    value = JSON.parse(fs.readFileSync(file, "utf8")) as LocalSettings;
  } catch {
    value = {};
  }
  cache = { at: Date.now(), value };
  return value;
}

export function writeLocalSettings(patch: LocalSettings): LocalSettings {
  const next = { ...readLocalSettings(), ...patch };
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
  fs.chmodSync(file, 0o600);
  cache = { at: Date.now(), value: next };
  return next;
}

/** The env value if set, else what the app saved. */
export const envOrLocal = (env: string | undefined, key: keyof LocalSettings): string => env || readLocalSettings()[key] || "";
