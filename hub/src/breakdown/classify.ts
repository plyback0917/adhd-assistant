import type { Task } from "../db.js";
import type { Facts, TaskType } from "./types.js";

/** The brief: QMplus details first, else notes. Whitespace collapsed, at most 6,000 characters. */
export function briefOf(task: Pick<Task, "notes"> & { details?: string | null }): string {
  return (task.details ?? task.notes ?? "").replace(/\s+/g, " ").trim().slice(0, 6000);
}

/** Something to turn up to, not something to hand in: "Attend advisor session", "Seminar 4", "Meeting with Dr Patel". */
const APPOINTMENT = /^(attend|join|go to)\b|\b(advis[oe]r (session|meeting)|office hours|appointment|meeting with|seminar|lecture|webinar|induction|drop-in|1:1|one-to-one)\b/;
/** Words that make it a task after all (booking, preparing or handing something in). */
const NOT_APPOINTMENT = /\b(book|reschedule|cancel|prepare|prep|submit|upload|write|slides|read|quiz|exam|presentation|present)\b/;

export function isAppointment(task: Pick<Task, "title">): boolean {
  const t = task.title.toLowerCase();
  return APPOINTMENT.test(t) && !NOT_APPOINTMENT.test(t);
}

/**
 * An appointment whose time is over (2 hours' grace) needs nothing more from you, so it
 * leaves the open list by itself instead of waiting for a "Mark done".
 */
export function isPastAppointment(task: Pick<Task, "title" | "due_at">, now: Date): boolean {
  return !!task.due_at && isAppointment(task) && Date.parse(task.due_at) + 2 * 3600_000 < now.getTime();
}

const RULES: Array<[TaskType, (s: string, url: string) => boolean]> = [
  ["exam_revision", (s) => /\b(exam|exams|midterm|mid-term|final exam|finals|revision|revise|in-class test)\b/.test(s)],
  ["quiz", (s, u) => /\b(quiz|quizzes|mcq|multiple choice|online test)\b/.test(s) || u.includes("/mod/quiz/")],
  [
    "lab_report",
    (s) => /\b(lab(oratory)? report|design and construction|lab activity|experiment|practical report|circuit|prototype)\b/.test(s),
  ],
  ["presentation", (s) => /\b(presentation|present|slides|poster|pitch|viva|demo)\b/.test(s)],
  ["reading", (s) => /\b(read|reading|chapter|paper|article|pre-reading)\b/.test(s) && !/\b(write|essay|report)\b/.test(s)],
  [
    "essay",
    (s) =>
      /\b(essay|report|dissertation|literature review|write-?up|reflection|reflective|proposal|case study|lab report)\b/.test(s) ||
      /\b\d[\d,]* ?words\b/.test(s),
  ],
  [
    "problem_set",
    (s, u) =>
      /\b(problem (sheet|set)|exercises?|worksheet|lab ?sheet|lab \d+|tutorial sheet|programming|code|example sheet)\b/.test(s),
  ],
  [
    "admin",
    (s) =>
      /\b(form|email|e-mail|reply|pay|payment|fee|fees|invoice|book|register|enrol|renew|apply|application|sign|upload id|ec claim|extension|appointment|return|cancel|council tax|bill)\b/.test(s),
  ],
];

/**
 * Strips what QMplus and screen capture put in front of the real name:
 * "Submit: CWK: Design and ..." -> "Design and ...", "EMS512U 2026/27: CWK: X - Due 23:59 ..." -> "X".
 */
export function cleanTitle(title: string): string {
  let t = title.trim();
  t = t.replace(/\s+-\s+Due\b.*$/i, "");
  for (let i = 0; i < 4; i++) {
    const before = t;
    t = t
      .replace(/^(submit|submission|hand in|turn in|upload)\s*:\s*/i, "")
      .replace(/^[A-Z]{2,4}\d{3,4}[A-Z]?(\s+\d{4}\/\d{2})?\s*:\s*/, "")
      .replace(/^(cwk|coursework|cw\d*|seq\s*\d+)\s*[:\-–]\s*/i, "");
    if (t === before) break;
  }
  return t.trim() || title;
}

/** Words that only say "something to hand in": the brief decides what kind of work it is. */
const WEAK_ASSIGNMENT = /\b(coursework|assignment|homework|cw\d*)\b/;

/** Rules only: the title decides first (it is the clearest signal), then title + brief + link. */
export function classify(task: Pick<Task, "title" | "url" | "notes"> & { details?: string | null }): TaskType {
  const url = (task.url ?? "").toLowerCase();
  const raw = task.title.toLowerCase();
  const title = cleanTitle(task.title).toLowerCase();
  if (isAppointment(task)) return "appointment";
  for (const [type, test] of RULES) if (test(title, url)) return type;
  const all = `${title} ${briefOf(task).slice(0, 400).toLowerCase()}`;
  for (const [type, test] of RULES) if (test(all, url)) return type;
  // "Submit mySkills Task 3": the work mostly exists already; what's left is finishing and handing in.
  if (/^(submit|hand in|turn in|upload|finish|finalise|finalize)\b/.test(raw)) return "submission";
  if (WEAK_ASSIGNMENT.test(all) || url.includes("/mod/assign/")) return "problem_set";
  return "generic";
}

const num = (s: string) => Number(s.replace(/,/g, ""));

/** Facts the brief states plainly, found by rules (no model): they become the done-criteria. */
export function extractFacts(task: Pick<Task, "title" | "url" | "notes" | "source"> & { details?: string | null }): Facts {
  const brief = briefOf(task);
  const s = `${task.title} ${brief}`;
  const low = s.toLowerCase();
  let m: RegExpMatchArray | null;

  let word_count: number | null = null;
  if ((m = s.match(/(\d[\d,]{2,6})\s*(?:(?:-|–|to)\s*(\d[\d,]{2,6})\s*)?words?\b/i))) word_count = num(m[2] ?? m[1]);

  let pages: number | null = null;
  if ((m = s.match(/\bpp?\.\s*(\d+)\s*[-–]\s*(\d+)/i))) pages = Math.max(1, Number(m[2]) - Number(m[1]) + 1);
  else if ((m = s.match(/\b(\d{1,3})\s*pages?\b/i))) pages = Number(m[1]);

  let questions: number | null = null;
  if ((m = s.match(/\b(\d{1,2})\s*(questions|problems|exercises)\b/i))) questions = Number(m[1]);
  else {
    const qs = [...s.matchAll(/\bQ(\d{1,2})\b/g)].map((x) => Number(x[1]));
    if (qs.length) questions = Math.max(...qs);
  }

  let duration_min: number | null = null;
  if (/time limit|duration|lasts|timed/i.test(s)) {
    if ((m = s.match(/(\d{1,3})\s*(?:min|mins|minutes)\b/i))) duration_min = Number(m[1]);
    else if ((m = s.match(/\b(\d)\s*hours?\b/i))) duration_min = Number(m[1]) * 60;
  }

  m = low.match(/\b(pdf|docx?|pptx?|zip|ipynb|\.tex)\b/);
  const format = m ? m[1].replace(/^\./, "").toUpperCase() : null;

  let submit_via: string | null = null;
  if (/turnitin/.test(low)) submit_via = "Turnitin on QMplus";
  else if (/gradescope/.test(low)) submit_via = "Gradescope";
  else if ((m = s.match(/by e-?mail to\s+([^\s,;]+@[^\s,;]+)/i))) submit_via = `email to ${m[1].replace(/[.)]+$/, "")}`;
  else if (/\b(submit|upload)\b/.test(low) && (/qmplus/.test(low) || /\/mod\/(assign|quiz)\//.test(task.url ?? ""))) submit_via = "the QMplus submission page";

  m = low.match(/\b(harvard|apa|ieee|oscola|vancouver|mla)\b/);
  const reference_style = m ? (m[1] === "harvard" || m[1] === "oscola" || m[1] === "vancouver" ? m[1][0].toUpperCase() + m[1].slice(1) : m[1].toUpperCase()) : null;

  let weight_pct: number | null = null;
  if ((m = low.match(/(\d{1,3})\s*%[^.]{0,40}\b(weight|worth|of (?:the|your) (?:module|mark|grade|final))/)) || (m = low.match(/\b(?:weight(?:ing)?|worth)\D{0,12}(\d{1,3})\s*%/)))
    weight_pct = Number(m[1]);
  if (weight_pct != null && weight_pct > 100) weight_pct = null;

  const group = /\b(group|team|in pairs|pair work)\b/.test(low);
  const links = [...new Set([...(task.url ? [task.url] : []), ...(brief.match(/https?:\/\/[^\s)<>"']+/g) ?? [])])].slice(0, 5);

  let course: string | null = null;
  if ((m = task.title.match(/^([A-Z]{2,4}\d{3,4}[A-Z]?)\b\s*[:\-–]?/))) course = m[1];
  else if (task.source === "moodle" && (m = task.title.match(/^([^:]{2,40}):\s/))) course = m[1].trim();

  return { course, word_count, pages, questions, duration_min, format, submit_via, reference_style, weight_pct, group, links };
}

/** The real assignment name: no QMplus prefixes, course code, weight or group list; at most 80 characters. */
export function shortTitle(title: string, course: string | null): string {
  let t = cleanTitle(title);
  if (course && t.startsWith(course)) t = t.slice(course.length).replace(/^\s*[:\-–]\s*/, "");
  // Weights and group lists are shown elsewhere; in a step they only make it harder to read.
  t = t.replace(/\s*\((\d{1,3}\s*%|groups?[^)]*)\)/gi, "").trim() || title;
  if (t.length <= 80) return t;
  const cut = t.slice(0, 80);
  return cut.slice(0, cut.lastIndexOf(" ") > 40 ? cut.lastIndexOf(" ") : 80).trim();
}
