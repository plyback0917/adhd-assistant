import { cleanDue, normaliseTitle } from "../agent/apply-triage.js";

/**
 * Deciding whether two task titles are the same piece of work. Pure string work, no model,
 * so it runs on every triage result and over the whole task list in milliseconds.
 *
 * Screen capture sees the same assignment many times and the model words it differently each
 * time ("Submit SEQ001 - CWK - Python ... (40%)", "Submit SEQ001 Python report"), so exact
 * titles are useless. Instead each title is reduced to features: course code, SEQ number,
 * numbered parts ("Task 3", "Session 2"), weight ("40%") and distinctive words. Clear
 * differences (another course, another SEQ, Task 2 vs Task 3) veto a merge; strong shared
 * keys merge even when the dates disagree; otherwise only very similar wording with nearby
 * dates merges.
 */

export interface TaskLike {
  id?: number;
  title: string;
  source: string;
  due_at?: string | null;
  notes?: string | null;
}

export interface Features {
  courses: Set<string>;
  seq: number | null;
  numbered: Map<string, string>;
  weight: number | null;
  tokens: Set<string>;
  org: Set<string>;
  application: boolean;
  evidence: string;
  /** What kind of action the title starts with (read, make, hand in, meet, talk), if any. */
  action: string | null;
  /** Mentions an after-the-fact follow-up (penalty, extension, appeal, feedback...). */
  followUp: boolean;
}

const LABELS = [
  "task",
  "session",
  "week",
  "lab",
  "part",
  "section",
  "sections",
  "quiz",
  "test",
  "tutorial",
  "lecture",
  "exercise",
  "sheet",
  "question",
  "problem",
  "chapter",
  "unit",
  "milestone",
  "level",
  "coursework",
];
const STOP = new Set(
  "for of on in and with from at by is the a an to my your this that it its as or be via about regarding before after into".split(" "),
);
const VERBS = new Set(
  "submit submission complete finish upload verify check review do start continue prepare write work read download send reply ask get confirm clarify enter apply answer fill make".split(
    " ",
  ),
);
const GENERIC = new Set(
  "cwk coursework assignment link file format due deadline today tomorrow urgent alternative docx pdf doc".split(" "),
);
const WEAK = new Set(["application", "apply", "account", "form", "report", "email", "document", "details", "information"]);
/** Capitalised words that are not organisations. */
const NOT_ORG = new Set(
  "complete submit apply application engineering hardware software intern internship placement scheme month months review verify confirm answer upload select state provide indicate finish request extend create global job questions question profile information cover letter cv resume uk step the online assessment design".split(
    " ",
  ),
);

/** Drops "(Step 1: Create Account)", "step 2 of 5", "(Questions 2 of 2)": progress, not a different task. */
export function stripProgress(title: string): string {
  return title
    .replace(/\((?:[^()]*\b(?:step|steps|page|stage|questions?)\s*\d+[^()]*)\)/gi, " ")
    .replace(/\b(?:step|page|stage)\s*\d+(?:\s*(?:of|-|–)\s*\d+)?\b/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const stem = (w: string) => (w.length > 4 && w.endsWith("s") && !w.endsWith("ss") ? w.slice(0, -1) : w);

export function features(t: TaskLike): Features {
  let title = t.title;
  // Moodle titles start with the course: "ECS533U 2026/27: ...".
  const courses = new Set<string>();
  for (const m of title.matchAll(/\b([A-Z]{3}\d{3,4}[A-Z]?)\b/gi)) if (!/^seq/i.test(m[1])) courses.add(m[1].toUpperCase());
  if (t.source === "moodle") title = title.replace(/^[^:]{2,60}:\s*/, "");
  title = stripProgress(title);
  const seqM = /SEQ[\s_-]*0*(\d{1,3})(?!\d)/i.exec(title);
  const numbered = new Map<string, string>();
  for (const m of title.matchAll(
    new RegExp(`\\b(${LABELS.join("|")})\\s*[#:]?\\s*(\\d+(?:\\.\\d+)?(?:\\s*(?:and|&|,)\\s*\\d+)*)\\b`, "gi"),
  )) {
    let label = m[1].toLowerCase();
    if (label === "sections") label = "section";
    const nums = m[2]
      .split(/\s*(?:and|&|,)\s*/i)
      .map((n) => String(Number(n)))
      .sort()
      .join(",");
    if (!numbered.has(label)) numbered.set(label, nums);
  }
  const weightM = /(\d{1,3})\s*%/.exec(title);
  const tokens = new Set<string>();
  for (const w of normaliseTitle(title).split(" ")) {
    const s = stem(w);
    if (!s || s.length < 3 || STOP.has(s) || VERBS.has(s) || GENERIC.has(s) || /^\d+$/.test(s)) continue;
    if (courses.has(s.toUpperCase()) || /^seq\d*$/.test(s) || LABELS.includes(s)) continue;
    tokens.add(s);
  }
  const org = new Set<string>();
  for (const m of t.title.matchAll(/\b([A-Z][a-zA-Z]{3,})\b/g)) {
    const w = m[1].toLowerCase();
    if (!NOT_ORG.has(w) && !STOP.has(w) && !VERBS.has(w)) org.add(w);
  }
  const blob = `${t.title} ${t.notes ?? ""}`;
  const application =
    /\b(apply|applying|application|job application|careers?|vacanc|recruit)/i.test(blob) ||
    /\bstep \d+ of \d+\b/i.test(t.notes ?? "") ||
    /\bApplication Questions\b/i.test(t.notes ?? "");
  return {
    courses,
    seq: seqM ? Number(seqM[1]) : null,
    numbered,
    weight: weightM ? Number(weightM[1]) : null,
    tokens,
    org,
    application,
    evidence: evidenceKey(t.notes),
    action: actionKind(t.title),
    followUp: FOLLOW_UP.test(t.title),
  };
}

/** First words of the quoted evidence, so the same request worded as five tasks is seen as one. */
export function evidenceKey(notes: string | null | undefined): string {
  if (!notes) return "";
  const n = notes
    .toLowerCase()
    .replace(/^(the |a )?(teams |whatsapp |instagram )?message( from \w+)? (asks|states|says):?\s*/i, "")
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  const words = n.split(" ");
  return words.length >= 6 ? words.slice(0, 10).join(" ") : "";
}

const distinctive = (w: string) => w.length >= 4 && !WEAK.has(w);

function overlap(a: Set<string>, b: Set<string>) {
  let n = 0;
  for (const x of a) if (b.has(x)) n++;
  return n;
}

export type Strength = "strong" | "weak";
export interface Comparison {
  match: boolean;
  /** A clear difference (other course, other SEQ, Task 2 vs 3): never in the same group. */
  veto?: boolean;
  strength?: Strength;
  reason: string;
  score: number;
}

/** Sources whose task titles and dates are authoritative and are never merged by wording. */
export function isProtected(source: string): boolean {
  return !UNPROTECTED.has(source);
}
/** Sources the assistant guessed from (screen, speech, mail, chats); everything else is a site of record. */
const UNPROTECTED = new Set(["mac.screen", "mac.speech", "gmail", "whatsapp", "imessage", "web"]);

export function sourceRank(source: string): number {
  if (isProtected(source)) return 3;
  if (source === "gmail" || source === "whatsapp" || source === "imessage" || source === "web") return 2;
  if (source === "mac.speech") return 1.5;
  return 1;
}

const hours = (a?: string | null, b?: string | null) => {
  if (!a || !b) return 0;
  return Math.abs(Date.parse(a) - Date.parse(b)) / 3600_000;
};

const ACTIONS: Array<[string, RegExp]> = [
  ["read", /^(review|read|check|verify|look|download|open|study|watch)$/],
  ["make", /^(write|rewrite|prepare|draft|make|design|build|identify|test|calculate|create|edit|fix|finish|work|do|start|continue)$/],
  ["handin", /^(submit|upload|complete|apply|enter|fill|register|sign)$/],
  ["meet", /^(attend|meet|join|go)$/],
  ["talk", /^(send|reply|email|ask|clarify|contact|confirm|tell|call|message|paste|share|request)$/],
];
const FOLLOW_UP = /\b(penalt\w*|late submission|extension|appeal|feedback|grades?|marks?|resubmi\w*|EC|mitigating|self-certif\w*)\b/i;

/** Checking or making something before handing it in is part of handing it in. */
function actionsCompatible(a: string, b: string) {
  return a === b || ((a === "handin" || b === "handin") && (a === "read" || a === "make" || b === "read" || b === "make"));
}

function actionKind(title: string): string | null {
  const first = title
    .toLowerCase()
    .replace(/^[^a-z]+/, "")
    .split(/[^a-z]+/)[0];
  for (const [kind, re] of ACTIONS) if (re.test(first)) return kind;
  return null;
}

export function compare(a: TaskLike, b: TaskLike, fa = features(a), fb = features(b)): Comparison {
  const no = (reason: string, veto = true): Comparison => ({ match: false, veto, reason, score: 0 });
  // Vetoes.
  if (isProtected(a.source) && isProtected(b.source)) return no("both authoritative");
  if (fa.courses.size && fb.courses.size && !overlap(fa.courses, fb.courses)) return no("different course");
  if (fa.seq !== null && fb.seq !== null && fa.seq !== fb.seq) return no("different SEQ");
  for (const [label, n] of fa.numbered) {
    const other = fb.numbered.get(label);
    if (other !== undefined && other !== n) return no(`different ${label}`);
  }
  if (fa.weight !== null && fb.weight !== null && fa.weight !== fb.weight && !(fa.seq !== null && fa.seq === fb.seq)) {
    return no("different weight");
  }
  const shared = overlap(fa.tokens, fb.tokens);
  const small = Math.min(fa.tokens.size, fb.tokens.size);
  const containment = small ? shared / small : 0;
  const jaccard = fa.tokens.size + fb.tokens.size - shared ? shared / (fa.tokens.size + fb.tokens.size - shared) : 0;
  const sharedDistinctive = [...fa.tokens].filter((t) => fb.tokens.has(t) && distinctive(t)).length;

  // A follow-up about a submission (penalty, extension, feedback) is not the submission.
  if (fa.followUp !== fb.followUp) return no("follow-up vs the work itself", false);
  // Strong: the same assignment by its identifiers.
  if (fa.seq !== null && fa.seq === fb.seq) {
    if (fa.courses.size && fb.courses.size) return { match: true, strength: "strong", reason: "same SEQ and course", score: 1 };
    if (containment >= 0.5 || (fa.weight !== null && fa.weight === fb.weight)) {
      return { match: true, strength: "strong", reason: "same SEQ", score: 0.95 };
    }
  }
  // Different kinds of action on the same thing are different tasks
  // ("Write the report" is not "Review the lab pack"; "Attend session 1" is not "Design part for session 1").
  if (!(fa.application && fb.application) && fa.action && fb.action && !actionsCompatible(fa.action, fb.action)) {
    return no(`different action (${fa.action} vs ${fb.action})`, false);
  }
  const sameNumbered = [...fa.numbered].some(([l, n]) => fb.numbered.get(l) === n);
  if (sameNumbered) {
    if (fa.courses.size && fb.courses.size && sharedDistinctive >= 1) {
      return { match: true, strength: "strong", reason: "same course and number", score: 0.95 };
    }
    if (sharedDistinctive >= 1 && containment >= 0.5) {
      return { match: true, strength: "strong", reason: "same number and words", score: 0.9 };
    }
  }
  // Strong: steps of one job application at the same organisation.
  if (fa.application && fb.application && overlap(fa.org, fb.org) >= 1) {
    return { match: true, strength: "strong", reason: `application at ${[...fa.org].find((o) => fb.org.has(o))}`, score: 0.85 };
  }
  // Weak: near-identical wording with nearby dates.
  const datesClose = !a.due_at || !b.due_at || hours(a.due_at, b.due_at) <= 72;
  if (datesClose) {
    if (jaccard >= 0.7 && shared >= 1) return { match: true, strength: "weak", reason: `wording ${jaccard.toFixed(2)}`, score: jaccard };
    if (shared >= 2 && containment === 1 && sharedDistinctive >= 1) {
      return { match: true, strength: "weak", reason: "wording contained", score: 0.75 };
    }
    // The same request quoted as evidence, worded as different tasks.
    if (fa.evidence && fa.evidence === fb.evidence && (sharedDistinctive >= 1 || jaccard >= 0.2)) {
      return { match: true, strength: "weak", reason: "same evidence", score: 0.7 };
    }
  }
  return no("different", false);
}

// ---------- dates ----------

/** Fixes a year the model got wrong (2025 for this December) and drops absurd dates. */
export function sanitizeDue(raw: string | null | undefined, now: Date, evidence = ""): string | null {
  const iso = cleanDue(raw);
  if (!iso) return null;
  let d = new Date(iso);
  const day = 86400_000;
  if (now.getTime() - d.getTime() > 180 * day && !evidence.includes(String(d.getUTCFullYear()))) {
    const next = new Date(d);
    next.setUTCFullYear(d.getUTCFullYear() + 1);
    if (next.getTime() >= now.getTime() - 30 * day && next.getTime() <= now.getTime() + 365 * day) d = next;
    else return null;
  }
  if (d.getTime() - now.getTime() > 2 * 365 * day) return null;
  return d.toISOString();
}

/**
 * Which due date a task keeps when another sighting disagrees. Authoritative sources never move;
 * a better source wins; between equals the earliest future date wins (safer to be early).
 */
export function pickDue(
  existing: string | null,
  existingSource: string,
  incoming: string | null,
  incomingSource: string,
  now: Date,
): string | null {
  if (isProtected(existingSource)) return existing;
  if (!existing) return incoming;
  if (!incoming) return existing;
  if (sourceRank(incomingSource) > sourceRank(existingSource)) return incoming;
  if (sourceRank(incomingSource) < sourceRank(existingSource)) return existing;
  const e = Date.parse(existing);
  const i = Date.parse(incoming);
  const t = now.getTime();
  if (e >= t && i >= t) return i < e ? incoming : existing;
  if (e < t && i >= t) return i - e <= 14 * 86400_000 ? incoming : existing;
  return existing;
}

// ---------- kinds of task ----------

const COURSEWORK = /\b(coursework|cwk|assignment|essay|report|lab|quiz|exam|dissertation|portfolio|worksheet|myskills)\b/i;
export function isCoursework(t: TaskLike, f = features(t)): boolean {
  return t.source === "moodle" || f.courses.size > 0 || f.seq !== null || f.weight !== null || COURSEWORK.test(t.title);
}

const EPHEMERAL =
  /\b(flight|boarding|check[- ]?in|gate|train|verification|verify (?:new )?email|code|otp|sign in|log ?in|password|keychain|pop-?up|terminal|meeting|webinar|appointment|attend|paste|click|session timed out|maintenance|be aware|authori[sz]e)\b/i;
export function isEphemeral(t: TaskLike, f = features(t)): boolean {
  return !isCoursework(t, f) && EPHEMERAL.test(t.title);
}

const FORM_FIELD = /(please (indicate|confirm|state|provide|select|inform us)|select one|do you (have|currently)|what (type|degree|was|is your)|have you ever|did you qualify|if you responded)/i;

/**
 * One question on a web form. A single one can be a real question from a person; three or more
 * from the same screen at once are a form being filled in (see formBurst), and are not tasks.
 */
export function isFormField(t: TaskLike): boolean {
  return t.source === "mac.screen" && !t.due_at && FORM_FIELD.test(t.notes ?? "") && !/\b(submit|apply)\b/i.test(t.title);
}

/** Screen junk: a window title or chat name turned into a "task" with no action in it. */
export function isNoise(t: TaskLike): boolean {
  if (t.source !== "mac.screen") return false;
  const title = normaliseTitle(t.title);
  const notes = normaliseTitle(t.notes ?? "");
  const words = title.split(" ");
  const hasVerb = words.some((w) => VERBS.has(w) || /^(reply|email|call|pay|book|buy|return|attend|meet|fix|calculate|identify|test|decide|be|contact|log|sign|run|approve|accept|withdraw|create|enter|choose|select|state|provide|indicate|request|extend|explain|paste)$/.test(w));
  return !hasVerb && (title === notes || notes.startsWith(title));
}

// ---------- evidence of submission ----------

const SUBMITTED = [
  /submission status:?\s*submitted/i,
  /submitted for grading/i,
  /submission (?:was |has been )?received/i,
  /successfully submitted/i,
  /submission receipt/i,
  /(?:assignment|it) was submitted\b/i,
  /\bsubmitted \d+ (?:sec|secs|seconds|min|mins|minutes|hours?|days?)(?: \d+ \w+)* (?:early|late)\b/i,
  /thank you for (?:applying|your application)/i,
  /application (?:has been |was )?(?:received|submitted)/i,
];
const NOT_SUBMITTED = [/not submitted/i, /no submission/i, /no attempt/i, /has not been submitted/i, /draft \(not submitted\)/i];

/** The words that show something was handed in, or null. */
export function detectSubmission(text: string | null | undefined): string | null {
  if (!text) return null;
  if (NOT_SUBMITTED.some((r) => r.test(text))) return null;
  for (const r of SUBMITTED) {
    const m = r.exec(text);
    if (m) {
      const start = Math.max(0, m.index - 60);
      return text.slice(start, m.index + m[0].length + 60).replace(/\s+/g, " ").trim();
    }
  }
  return null;
}

/**
 * The file named in a hand-in receipt ("submitted the file Level 5 - Task 3 - Jo Bloggs.docx"),
 * as a lower-case stem without the student's name, or null.
 */
export function submittedFileStem(text: string | null | undefined): string | null {
  if (!text) return null;
  const m =
    /submitted (?:the )?file\s+(.{4,120}?)\.(?:docx?|pdf|pptx?|xlsx?|zip|ipynb|py|m|txt)\b/i.exec(text) ??
    /File submissions\s+(.{4,120}?)\.(?:docx?|pdf|pptx?|xlsx?|zip|ipynb|py|m|txt)\b/i.exec(text);
  if (!m) return null;
  const stem = normaliseTitle(m[1].replace(/\s+-\s+[A-Z][a-z]+(?:\s+[A-Z][a-z]+)+\s*$/, ""));
  return stem.replace(/[^a-z0-9]+/g, " ").trim().length >= 6 ? stem.replace(/[^a-z0-9]+/g, " ").trim() : null;
}
