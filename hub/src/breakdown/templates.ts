import type { Task } from "../db.js";
import { shortTitle } from "./classify.js";
import type { Energy, Facts, Step, TaskType } from "./types.js";

/** Bump when templates change, so stored breakdowns are rebuilt (progress is carried by step key). */
export const TEMPLATE_VERSION = 3;
export const MAX_STEPS = 14;
/** No step longer than this (except atomic ones): the longest stretch worth asking for. */
export const MAX_STEP_MINUTES = 25;

type Spec = [key: string, text: string, minutes: number, energy: Energy, done_when: string, extra?: Partial<Step>];

const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));
const round50 = (n: number) => Math.max(50, Math.round(n / 50) * 50);
const fmt = (n: number) => n.toLocaleString("en-GB");

function specs(type: TaskType, T: string, f: Facts): Spec[] {
  const slides = f.course ? `that week's ${f.course} slides` : "that week's lecture slides";
  const folder = f.course ? `your ${f.course} folder` : "your module folder";
  const submit = f.submit_via ?? "where the brief says";
  switch (type) {
    case "essay": {
      const words = f.word_count ?? 1200;
      // At most 6 drafting blocks, so the whole list stays within MAX_STEPS.
      const n = clamp(Math.ceil(words / 300), 2, 6);
      const block = round50(words / n);
      return [
        ["essay.start", `Open the brief for ${T} and highlight the question and the word count`, 2, "low", "The brief is open and both are highlighted"],
        ["essay.criteria", `Make a doc called "${T}" and paste the marking criteria and hand-in route at the top`, 10, "low", "The doc exists with both pasted in"],
        ["essay.sources", "Find 3 sources (reading list first) and paste each link with one line on why it helps", 25, "high", "3 links, one line each"],
        ["essay.outline", `Write a messy outline: one line per section with a word budget beside it (${f.word_count ? `${fmt(words)} words` : "the word count"} total)`, 15, "high", "Every section has a line and a number"],
        ...Array.from({ length: n }, (_, i): Spec => [
          `essay.draft.${i + 1}`,
          `Write about ${fmt(block)} rough words of section ${i + 1}. No editing, no formatting`,
          25,
          "high",
          `Word count is up by about ${fmt(block)}`,
        ]),
        ["essay.refs", `Add the citations and reference list${f.reference_style ? ` in ${f.reference_style}` : ""}`, 20, "low", "Every source in the text is in the list"],
        ["essay.check", "Read it against the marking criteria and fix the one weakest paragraph", 25, "high", "Each criterion has a tick or a fix"],
        ["essay.format", `Check the word count, file name and format${f.format ? ` (${f.format})` : ""}`, 10, "low", "The file matches the brief"],
        ["essay.submit", `Upload to ${submit} and screenshot the confirmation`, 5, "low", "Confirmation screenshot saved"],
      ];
    }
    case "problem_set": {
      const q = f.questions;
      const n = q ? clamp(Math.ceil((q - 1) / 2), 1, 5) : 3;
      const blocks = Array.from({ length: n }, (_, i): Spec => {
        let range = n > 1 ? `the next ${i === n - 1 ? "and last " : ""}2 or 3 questions` : "the rest of the questions";
        if (q && q > 1) {
          const per = Math.ceil((q - 1) / n);
          const a = 2 + i * per;
          const b = Math.min(q, a + per - 1);
          range = a >= b ? `question ${a}` : `questions ${a} to ${b}`;
        }
        return [`ps.block.${i + 1}`, `Do ${range}. Stuck 10 minutes on one? Mark it and move on`, 25, "high", "Each has an answer or a mark"];
      });
      return [
        ["ps.start", `Open the sheet for ${T} and count the questions`, 2, "low", "You know how many there are"],
        ["ps.notes", `Open ${slides} next to the sheet`, 5, "low", "Sheet and slides are side by side"],
        ["ps.easy", "Do the question that looks easiest", 20, "high", "One question has an answer written down"],
        ...blocks,
        ["ps.marked", "Go back to the marked ones: 10 more minutes each, or write the exact question to ask at the lab", 20, "high", "Each marked one has an answer or a written question"],
        ["ps.clean", "Write up clean answers (or run the code once from scratch)", 20, "low", "It reads or runs start to finish"],
        ["ps.submit", `${f.format ? `Export as ${f.format}, upload` : "Upload it"} to ${submit} and screenshot the confirmation`, 5, "low", "Confirmation saved"],
      ];
    }
    case "quiz":
      return [
        ["quiz.start", `Open the quiz page for ${T} and read the time limit, attempts and closing time. Don't start it`, 2, "low", "You know all three"],
        ["quiz.topics", "List the topics it covers from the page or the week title", 5, "low", "A short list exists"],
        ["quiz.review", "Skim the slides for those topics and write 5 key facts or formulas on one page", 20, "high", "One page, 5 items"],
        ["quiz.practice", "Do one practice question per topic", 15, "high", "Each topic has one attempt"],
        ["quiz.setup", "Pick a slot longer than the time limit; charger in, phone in another room", 5, "low", "Slot picked and desk clear"],
        ["quiz.take", "Take the quiz in one sitting", f.duration_min ?? 25, "high", "It shows as submitted", { atomic: true }],
        ["quiz.confirm", "Check it shows as submitted and note the score", 2, "low", "Score noted"],
      ];
    case "reading": {
      const n = f.pages ? clamp(Math.ceil(f.pages / 10), 1, 5) : 2;
      return [
        ["read.start", `Open the reading for ${T} and note how many pages it is`, 2, "low", "Page count known"],
        ["read.skim", "Read the headings and the first and last paragraph; write one line on what it is about", 10, "low", "One line written"],
        ...Array.from({ length: n }, (_, i): Spec => [`read.block.${i + 1}`, "Read about 10 pages with a highlighter; stop when the timer goes", 20, "high", "You reached the stopping page"]),
        ["read.notes", "Write 3 bullet points and one question for the seminar", 10, "low", "3 bullets and 1 question"],
        ["read.file", `Save the notes in ${folder}`, 2, "low", "Saved where you will find it"],
      ];
    }
    case "exam_revision":
      return [
        ["rev.start", `Find the timetable entry for ${T}; write the date, time and room on a sticky note`, 2, "low", "The note is on the desk"],
        ["rev.scope", "List the topics from the module page and mark each one know, shaky or blank", 15, "low", "Every topic has a mark"],
        ["rev.papers", "Download 2 past papers and the formula sheet into one folder", 10, "low", "3 files in one folder"],
        ...[1, 2, 3].map((i): Spec => [`rev.topic.${i}`, `Shakiest topic ${i}: write a one-page summary from memory, then check it against the notes`, 25, "high", "One page, corrected"]),
        ["rev.question", "Do one past-paper question, timed, notes closed", 25, "high", "A full attempt exists"],
        ["rev.mark", "Mark it with the solutions and write the 3 things to fix", 15, "low", "3 fixes listed"],
        ["rev.next", "Put the next 2 revision blocks in the calendar", 5, "low", "2 blocks booked"],
        ["rev.kit", "Pack ID card, pens and calculator; check the room", 5, "low", "Bag packed"],
      ];
    case "presentation":
      return [
        ["pres.start", `Open the brief for ${T} and highlight the time limit and the date`, 2, "low", "Both highlighted"],
        ["pres.message", "Write the one sentence the audience should remember", 5, "high", "One sentence"],
        ...(f.group ? [["pres.group", "Message the group: who does which slides", 5, "low", "Message sent"] as Spec] : []),
        ["pres.outline", "List the slide titles only, about one per minute", 15, "high", "Titles for every slide"],
        ["pres.slides.a", "Fill the first half of the slides: 3 bullets or one picture each", 25, "high", "First half filled"],
        ["pres.slides.b", "Fill the second half the same way", 25, "high", "All slides filled"],
        ["pres.notes", "Write the first sentence you will say for each slide", 15, "low", "One sentence per slide"],
        ["pres.rehearse", "Say it out loud once with a timer and note where it ran long", 15, "high", "A time and a note"],
        ["pres.cut", "Cut or merge to fit the time, then run it once more", 20, "high", "It fits the limit"],
        ["pres.logistics", `Export a PDF backup${f.submit_via ? ` and upload it to ${f.submit_via}` : ""}`, 10, "low", "Backup saved"],
      ];
    case "admin":
      return [
        ["admin.start", `Open the page or email for ${T}`, 2, "low", "It is on screen"],
        ["admin.gather", "Put what it asks for next to it (student ID, dates, document, card)", 5, "low", "Everything is within reach"],
        ["admin.do", "Fill it in, or write 3 sentences: what you need, by when, thanks", 10, "low", "Every field or sentence is written"],
        ["admin.send", "Read it once, then send, submit or pay", 2, "low", "It is sent"],
        ["admin.proof", "Save the confirmation and note any follow-up date", 2, "low", "Confirmation saved"],
      ];
    case "submission":
      return [
        ["sub.start", `Open your draft for ${T.replace(/^(submit|hand in|turn in|upload|finish|finalise|finalize)\b\s*:?\s*/i, "")} and scroll to the end`, 2, "low", "The draft is open"],
        ["sub.brief", "Open the task page next to it and list what it asks for", 5, "low", "A short checklist exists"],
        ["sub.gap", "Tick the checklist against the draft and mark the one biggest gap", 5, "low", "Every item has a tick or a mark"],
        ["sub.fix", "Fix that gap only. Good enough beats perfect here", 25, "high", "The marked gap is filled"],
        ["sub.file", `Save or export it${f.format ? ` as ${f.format}` : ""} with a clear file name`, 5, "low", "The file is ready"],
        ["sub.submit", `Upload to ${submit} and screenshot the confirmation`, 5, "low", "Confirmation screenshot saved"],
      ];
    case "appointment":
      return [
        ["appt.start", `Open the calendar entry or email for ${T} and note the time, room or link`, 2, "low", "Time and place are written down"],
        ["appt.questions", "Write the 2 things you most want to ask or get from it", 5, "low", "2 lines written"],
        ["appt.bring", "Put what you need in your bag or open it in a tab (notes, laptop, ID)", 5, "low", "Everything is packed or open"],
        ["appt.go", "Leave or join 10 minutes early", 5, "low", "You are there", { atomic: true }],
        ["appt.after", "Straight after, write one line on what was agreed and any next step", 5, "low", "One line saved"],
      ];
    default:
      return [
        ["gen.start", `Open where ${T} lives: the page, file or message`, 2, "low", "It is on screen"],
        ["gen.define", 'Write one line: "This is done when ___"', 5, "low", "The line is written"],
        ["gen.list", "List the next 3 actions, each starting with a verb", 5, "low", "3 lines"],
        ["gen.first", "Do the first action with a 15-minute timer", 15, "high", "First action done or the timer ended"],
        ["gen.next", "Do the second and third actions", 25, "high", "Both done"],
        ["gen.close", 'Check against your "done when" line; send it or tell whoever is waiting', 5, "low", "Nobody is waiting on it"],
      ];
  }
}

/** Minutes rounded to 5, except the tiny 2-minute steps. */
export function roundMinutes(m: number): number {
  if (m <= 3) return Math.max(1, Math.round(m));
  return Math.max(5, Math.round(m / 5) * 5);
}

/** Splits anything over 25 minutes, caps the count and numbers the steps. */
export function finalise(steps: Step[]): Step[] {
  const out: Step[] = [];
  for (const s of steps) {
    if (!s.atomic && s.minutes > MAX_STEP_MINUTES) {
      const k = Math.ceil(s.minutes / MAX_STEP_MINUTES);
      for (let i = 1; i <= k; i++)
        out.push({ ...s, key: `${s.key}/${i}`, text: `${s.text} (part ${i} of ${k})`, minutes: roundMinutes(s.minutes / k), starter: s.starter && i === 1 });
    } else out.push({ ...s, minutes: s.starter ? Math.min(2, s.minutes) : roundMinutes(s.minutes) });
  }
  return out.slice(0, MAX_STEPS).map((s, i) => ({ ...s, id: s.id && s.id !== "" ? s.id : `s${i + 1}` }));
}

export function buildTemplate(type: TaskType, task: Pick<Task, "title" | "url">, facts: Facts): { steps: Step[]; materials: string[]; done_criteria: string[] } {
  const T = shortTitle(task.title, facts.course);
  const raw = specs(type, T, facts).map(
    ([key, text, minutes, energy, done_when, extra], i): Step => ({
      id: `s${i + 1}`,
      key,
      text,
      minutes,
      energy,
      done_when,
      starter: i === 0,
      from: "template",
      done_at: null,
      link: i === 0 ? (task.url ?? null) : null,
      ...extra,
    }),
  );
  const steps = finalise(raw).map((s, i) => ({ ...s, id: `s${i + 1}` }));
  const materials = [
    ...(task.url ? [`QMplus page: ${task.url}`] : []),
    ...(type === "admin" || type === "generic" || type === "appointment" ? [] : ["The brief"]),
    ...(facts.course && type !== "admin" ? [`${facts.course} lecture slides`] : []),
    ...facts.links.filter((l) => l !== task.url).slice(0, 3),
  ].slice(0, 6);
  const done_criteria = [
    ...(facts.word_count ? [`About ${fmt(facts.word_count)} words`] : []),
    ...(facts.format ? [`Handed in as ${facts.format}`] : []),
    ...(facts.reference_style ? [`${facts.reference_style} references`] : []),
    ...(facts.submit_via ? [`Uploaded to ${facts.submit_via}, confirmation saved`] : []),
    ...(facts.weight_pct ? [`Worth ${facts.weight_pct}% of the module`] : []),
  ];
  if (!done_criteria.length)
    done_criteria.push(type === "admin" ? "Sent, with the confirmation saved" : type === "appointment" ? "You went, and noted what was agreed" : "Handed in where the brief says");
  return { steps, materials, done_criteria: done_criteria.slice(0, 5) };
}

/** "Too big" splits that need no model, by step key prefix. */
export function templateSplit(step: Step): Array<{ text: string; minutes: number }> | null {
  const k = step.key;
  if (/\.draft\./.test(k))
    return [
      { text: "Write 3 bullet points for this section", minutes: 5 },
      { text: "Turn bullet 1 into rough sentences", minutes: 10 },
      { text: "Turn the other bullets into sentences", minutes: 10 },
    ];
  if (/\.sources/.test(k))
    return [
      { text: "Open the reading list and pick one source", minutes: 5 },
      { text: "Paste its link with one line on why it helps", minutes: 5 },
      { text: "Find two more the same way", minutes: 15 },
    ];
  if (/\.block\./.test(k))
    return [
      { text: `First half: ${step.text}`, minutes: 10 },
      { text: `Second half: ${step.text}`, minutes: Math.max(5, step.minutes - 10) },
    ];
  return null;
}

export function genericSplit(step: Step): Array<{ text: string; minutes: number }> {
  return [
    { text: `Set a 10-minute timer and do only the first part of: ${step.text}`, minutes: 10 },
    { text: "Write one line on what is left", minutes: 2 },
    { text: `Finish: ${step.text}`, minutes: Math.max(5, step.minutes - 10) },
  ];
}

/** Ever-smaller starters for "I'm stuck", indexed by how many times stuck was pressed. */
export function stuckStarter(count: number, material: string): string {
  const ladder = [
    `Open ${material} and just look at it for 2 minutes. No writing`,
    "Type one messy sentence about what this step is asking",
    "Write what is in the way, in one line",
    "Write one question to send your lecturer or a course mate",
  ];
  return ladder[Math.min(count, ladder.length - 1)];
}
