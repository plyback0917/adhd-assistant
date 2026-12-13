import fs from "node:fs";

/**
 * The Mac's current time zone, read fresh on every call. Node fixes its own zone when the
 * process starts, so a hub left running would keep London time after a flight to Seoul.
 * TZ_NAME, if set, always wins.
 */
export function localTimezone(readlink: (p: string) => string = fs.readlinkSync): string {
  if (process.env.TZ_NAME) return process.env.TZ_NAME;
  try {
    const target = readlink("/etc/localtime");
    const m = target.match(/zoneinfo\/(.+)$/);
    if (m) return m[1];
  } catch {
    // Not a symlink (Linux containers); fall through.
  }
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "Europe/London";
}

/** Hour of day (0-23) in a time zone. */
export function hourIn(date: Date, timeZone: string): number {
  return Number(new Intl.DateTimeFormat("en-GB", { timeZone, hour: "numeric", hour12: false }).format(date)) % 24;
}

/** YYYY-MM-DD in a time zone. */
export function dayIn(date: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(date);
}
