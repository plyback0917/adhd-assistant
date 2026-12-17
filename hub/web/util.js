// Small helpers shared by every screen. No framework: screens return HTML strings and
// handle clicks through data-action attributes.

/** Escapes text for HTML. Every value from the hub goes through this. */
export function esc(v) {
  return String(v ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

let zone;
export function setTimeZone(tz) {
  zone = tz || undefined;
}

const fmt = (d, o) => new Intl.DateTimeFormat("en-GB", { timeZone: zone, ...o }).format(new Date(d));

/** "13:08" */
export const hm = (d) => fmt(d, { hour: "2-digit", minute: "2-digit", hour12: false });
/** "Wednesday 17 December" */
export const longDay = (d) => fmt(d, { weekday: "long", day: "numeric", month: "long" });
/** "Wed 17 Dec" */
export const shortDay = (d) => fmt(d, { weekday: "short", day: "numeric", month: "short" });

/** "42 min", "2 h 10", "3 days" */
export function dur(minutes) {
  const m = Math.max(0, Math.round(minutes));
  if (m < 60) return `${m} min`;
  if (m < 48 * 60) {
    const h = Math.floor(m / 60);
    const r = m % 60;
    return r ? `${h} h ${String(r).padStart(2, "0")}` : `${h} h`;
  }
  return `${Math.round(m / 1440)} days`;
}

/** "Due Friday 17:00, 2 days left", without guilt when it has passed. */
export function dueText(dueAt, now = new Date()) {
  if (!dueAt) return "";
  const mins = (Date.parse(dueAt) - now.getTime()) / 60000;
  const when = mins < 7 * 1440 ? `${fmt(dueAt, { weekday: "long" })} ${hm(dueAt)}` : `${shortDay(dueAt)} ${hm(dueAt)}`;
  if (mins < 0) return `Was due ${when}`;
  if (mins < 60) return `Due ${hm(dueAt)}, in ${dur(mins)}`;
  if (mins < 18 * 60 && fmt(dueAt, { day: "numeric" }) === fmt(now, { day: "numeric" })) return `Due today ${hm(dueAt)}, ${dur(mins)} left`;
  return `Due ${when}, ${dur(mins)} left`;
}

export function sureness(c) {
  if (c >= 0.85) return "sure";
  if (c >= 0.6) return "fairly sure";
  return "not sure";
}

export const CATEGORY_LABEL = {
  study: "Study",
  work: "Work",
  comms: "Messages",
  social: "Social",
  video: "Video",
  games: "Games",
  shopping: "Shopping",
  news: "News",
  admin: "Admin",
  other: "Other",
};
export const catColor = (c) => `var(--c-${CATEGORY_LABEL[c] ? c : "other"})`;
export const catLabel = (c) => CATEGORY_LABEL[c] ?? "Other";

/** "finish question 3b" -> "Finish question 3b" */
export const cap = (s) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s);
