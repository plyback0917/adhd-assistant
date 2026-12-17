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

/** Offset of a time zone from UTC at an instant, in minutes (e.g. +540 for Seoul). */
export function offsetMinutes(date: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(date);
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value);
  const asUtc = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second"));
  return Math.round((asUtc - Math.floor(date.getTime() / 1000) * 1000) / 60_000);
}

/** The UTC instant at which a local wall-clock time happens in a time zone. */
export function localToUtc(day: string, hour: number, minute: number, timeZone: string): Date {
  const [y, m, d] = day.split("-").map(Number);
  const guess = Date.UTC(y, m - 1, d, hour, minute);
  // Two passes settle DST changes (the offset at the guess may differ from the answer's).
  let t = guess - offsetMinutes(new Date(guess), timeZone) * 60_000;
  t = guess - offsetMinutes(new Date(t), timeZone) * 60_000;
  return new Date(t);
}

/** [start, end) of a local calendar day as UTC ISO strings; 23 or 25 hours long on DST days. */
export function dayBounds(day: string, timeZone: string): [string, string] {
  const [y, m, d] = day.split("-").map(Number);
  const tomorrow = new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10);
  return [localToUtc(day, 0, 0, timeZone).toISOString(), localToUtc(tomorrow, 0, 0, timeZone).toISOString()];
}

/** Minutes since local midnight. */
export function minutesIn(date: Date, timeZone: string): number {
  const p = new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(date);
  return Number(p.find((x) => x.type === "hour")?.value) * 60 + Number(p.find((x) => x.type === "minute")?.value);
}
