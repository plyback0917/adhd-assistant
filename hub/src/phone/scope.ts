/**
 * What a paired phone (device token) may do: see its day, tick things off, capture, pause.
 * It can't pull raw screen text, speech, the timeline or browser history, or change accounts.
 * The Mac's HUB_TOKEN can do everything; the Shortcuts PHONE_TOKEN can only report.
 */
const APP_ROUTES: Array<[string, RegExp]> = [
  // Main screens (shared web app)
  ["GET", /^\/today$/],
  ["POST", /^\/plan\/refresh$/],
  ["GET", /^\/plan\/today$/],
  ["GET", /^\/tasks$/],
  ["POST", /^\/tasks\/\d+\/(done|reopen|drop|keep)$/],
  ["GET", /^\/priorities$/],
  // Step lists and focus sessions ("Work with me"), so the phone can run them too
  ["GET", /^\/tasks\/\d+\/breakdown$/],
  ["POST", /^\/tasks\/\d+\/steps\/\d+\/(done|split)$/],
  ["DELETE", /^\/tasks\/\d+\/steps\/\d+\/done$/],
  ["POST", /^\/tasks\/\d+\/(stuck|breakdown\/undo)$/],
  ["GET", /^\/focus\/sessions(\/current)?$/],
  ["POST", /^\/focus\/sessions$/],
  ["POST", /^\/focus\/sessions\/\d+\/(checkins|extend|end|resume)$/],
  ["GET", /^\/done$/],
  ["GET", /^\/completions$/],
  ["POST", /^\/completions\/\d+\/(answer|undo)$/],
  ["GET", /^\/guesses$/],
  ["POST", /^\/guesses\/\d+\/answer$/],
  ["DELETE", /^\/guesses\/\d+\/answer$/],
  ["GET", /^\/alerts$/],
  ["POST", /^\/alerts\/\d+\/(seen|unseen)$/],
  ["POST", /^\/alerts\/seen-all$/],
  ["GET", /^\/schedule$/],
  ["GET", /^\/activity\/now$/],
  ["GET", /^\/activity\/summary$/],
  // First-launch learning progress
  ["GET", /^\/bootstrap\/status$/],
  ["POST", /^\/bootstrap\/(pause|resume|restart)$/],
  // What's connected (reading only: connecting happens on the Mac)
  ["GET", /^\/setup\/status$/],
  // Pause and privacy
  ["GET", /^\/capture\/state$/],
  ["POST", /^\/capture\/(pause|resume)$/],
  ["DELETE", /^\/activity$/], // only ?minutes=, checked in allowed()
  // Phone
  ["POST", /^\/captures$/],
  ["GET", /^\/captures$/],
  ["GET", /^\/reminders$/],
  ["POST", /^\/reminders\/\d+\/(done|undone|snooze)$/],
  ["GET", /^\/push\/key$/],
  ["POST", /^\/push\/(subscribe|unsubscribe|test)$/],
  ["POST", /^\/location$/],
  ["POST", /^\/phone\/events$/],
  ["GET", /^\/places$/],
  ["PUT", /^\/places$/],
  ["GET", /^\/phone\/me$/],
  // Life memory: ask what happened, see open promises, "remember this"
  ["POST", /^\/memory\/(recall|note)$/],
  ["GET", /^\/memory\/(search|day)$/],
  ["GET", /^\/commitments$/],
  ["POST", /^\/commitments\/\d+\/done$/],
];

/** Routes the Shortcuts token may use: report what happens, capture, pause. Never read. */
export const SHORTCUT_ROUTES: Array<[string, RegExp]> = [
  ["POST", /^\/phone\/events$/],
  ["POST", /^\/location$/],
  ["POST", /^\/captures$/],
  ["POST", /^\/memory\/note$/],
  ["POST", /^\/capture\/(pause|resume)$/],
  ["GET", /^\/capture\/state$/],
];

const matches = (list: Array<[string, RegExp]>, method: string, path: string) =>
  list.some(([m, re]) => m === method && re.test(path));

export function appAllowed(method: string, url: string): boolean {
  const [path, query = ""] = url.split("?");
  if (!matches(APP_ROUTES, method, path)) return false;
  // The phone may forget the last few minutes, not wipe whole days.
  if (method === "DELETE" && path === "/activity") return new URLSearchParams(query).has("minutes");
  return true;
}

export function shortcutAllowed(method: string, url: string): boolean {
  return matches(SHORTCUT_ROUTES, method, url.split("?")[0]);
}
