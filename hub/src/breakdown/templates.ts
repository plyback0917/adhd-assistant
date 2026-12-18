import type { Task } from "../db.js";
import { shortTitle } from "./classify.js";
import type { Energy, Facts, Step, TaskType } from "./types.js";

/** Bump when templates change, so stored breakdowns are rebuilt (progress is carried by step key). */
export const TEMPLATE_VERSION = 4;
export const MAX_STEPS = 14;
/** No step longer than this (except atomic ones): the longest stretch worth asking for. */
export const MAX_STEP_MINUTES = 25;

type Spec = [key: string, text: string, minutes: number, energy: Energy, done_when: string, extra?: Partial<Step>];

const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));
const round50 = (n: number) => Math.max(50, Math.round(n / 50) * 50);
const fmt = (n: number) => n.toLocaleString("en-GB");

/**
 * Wording rules (from Scott's feedback that steps were unclear): every step makes sense on its own,
 * read cold after a break. It names the thing to open or make (never "it", "that gap", "the marked
 * ones"), says what you end up with, and uses plain words. One action per step.
 */
function specs(type: TaskType, T: string, f: Facts): Spec[] {
  const slides = f.course ? `the ${f.course} lecture slides for that week` : "that week's lecture slides";
  const folder = f.course ? `your ${f.course} folder` : "your module folder";
  const submit = f.submit_via ?? "the submission link on the QMplus page";
  const brief = `the ${T} brief`;
  const fileAs = f.format ? ` as a ${f.format}` : "";
  switch (type) {
    case "essay": {
      const words = f.word_count ?? 1200;
      // At most 6 drafting blocks, so the whole list stays within MAX_STEPS.
      const n = clamp(Math.ceil(words / 300), 2, 6);
      const block = round50(words / n);
      return [
        ["essay.start", `Open ${brief} and highlight the question and the word count`, 2, "low", "The brief is open with the question and word count highlighted"],
        ["essay.criteria", `Start a new document called "${T}" and paste the marking criteria from the brief at the top`, 10, "low", "A document exists with the marking criteria at the top"],
        ["essay.sources", `Find 3 sources for ${T} (reading list first) and paste each link into the document with one line on what it says`, 25, "high", "3 links in the document, each with one line"],
        ["essay.outline", `In the document, write one heading per section with a word count next to each (${f.word_count ? `${fmt(words)} words` : "the brief's word count"} in total)`, 15, "high", "Every section has a heading and a word count"],
        ...Array.from({ length: n }, (_, i): Spec => [
          `essay.draft.${i + 1}`,
          `Under heading ${i + 1}, write about ${fmt(block)} rough words. Don't edit or format yet`,
          25,
          "high",
          `The document is about ${fmt(block)} words longer`,
        ]),
        ["essay.refs", `Add a reference list at the end${f.reference_style ? ` in ${f.reference_style} style` : ""} and a citation wherever you used a source`, 20, "low", "Every source you used is cited and in the list"],
        ["essay.check", "Read the draft next to the marking criteria and rewrite the paragraph that meets them least", 25, "high", "One weak paragraph rewritten"],
        ["essay.format", `Check the word count and file name${f.format ? `, and save it as a ${f.format}` : ""}`, 10, "low", "The file is ready to upload"],
        ["essay.submit", `Upload the file to ${submit} and screenshot the confirmation page`, 5, "low", "A screenshot of the confirmation is saved"],
      ];
    }
    case "lab_report":
      return [
        ["lab.start", `Open ${brief} and highlight what the report must contain and how it is marked`, 2, "low", "The brief is open with the required contents highlighted"],
        ["lab.sections", `Start a document called "${T}" and type the section headings the brief asks for (e.g. Introduction, Design, Results, Discussion)`, 10, "low", "A document with every required heading"],
        ...(f.group ? [["lab.group", `Message your group with the list of headings and who writes each one`, 5, "low", "The group has a message saying who writes what"] as Spec] : []),
        ["lab.data", "Put everything from the lab (results, photos, measurements, diagrams) into one folder", 15, "low", "One folder with everything from the lab"],
        ["lab.figures", "Make the circuit or setup diagram and one graph or table of results, and paste them under their headings", 25, "high", "The diagram and one results figure are in the document"],
        ["lab.method", "Under the Design or Method heading, write how it was built and tested, in short numbered points", 25, "high", "The method section has numbered points"],
        ["lab.results", "Under Results, write 3 to 5 sentences saying what each figure shows, with the numbers", 20, "high", "Each figure has a sentence with its numbers"],
        ["lab.discussion", "Under Discussion, write what worked, what didn't and why, and one improvement", 25, "high", "The discussion has all three"],
        ["lab.check", "Read the report next to the marking criteria and fix the section that meets them least", 20, "high", "Every criterion is covered somewhere"],
        ["lab.submit", `Save the report${fileAs} and upload it to ${submit}, then screenshot the confirmation`, 5, "low", "A screenshot of the confirmation is saved"],
      ];
    case "problem_set": {
      const q = f.questions;
      const n = q ? clamp(Math.ceil((q - 1) / 2), 1, 5) : 3;
      const blocks = Array.from({ length: n }, (_, i): Spec => {
        let range = n > 1 ? `the next 2 or 3 unanswered questions` : "the remaining questions";
        if (q && q > 1) {
          const per = Math.ceil((q - 1) / n);
          const a = 2 + i * per;
          const b = Math.min(q, a + per - 1);
          range = a >= b ? `question ${a}` : `questions ${a} to ${b}`;
        }
        return [`ps.block.${i + 1}`, `Answer ${range} on the ${T} sheet. If one takes over 10 minutes, put a star next to it and move on`, 25, "high", "Each question has an answer or a star"];
      });
      return [
        ["ps.start", `Open the ${T} sheet and count how many questions there are`, 2, "low", "You know how many questions there are"],
        ["ps.notes", `Open ${slides} next to the sheet`, 5, "low", "The sheet and the slides are side by side"],
        ["ps.easy", `Answer the easiest-looking question on the ${T} sheet`, 20, "high", "One question has a written answer"],
        ...blocks,
        ["ps.marked", `Spend 10 more minutes on each starred question; if still stuck, write down exactly what you'd ask in the lab`, 20, "high", "Every starred question has an answer or a written question"],
        ["ps.clean", "Write out neat final answers (or run the code once from the top)", 20, "low", "The answers read cleanly, or the code runs start to finish"],
        ["ps.submit", `Save your answers${fileAs} and upload them to ${submit}, then screenshot the confirmation`, 5, "low", "A screenshot of the confirmation is saved"],
      ];
    }
    case "quiz":
      return [
        ["quiz.start", `Open the ${T} quiz page and read the time limit, number of attempts and closing time. Don't start it yet`, 2, "low", "You know the time limit, attempts and closing time"],
        ["quiz.topics", "Write down the topics the quiz covers (from the quiz page or that week's title)", 5, "low", "A short list of topics"],
        ["quiz.review", "Skim the slides for those topics and write the 5 most important facts or formulas on one page", 20, "high", "One page with 5 facts or formulas"],
        ["quiz.practice", "Do one practice question for each topic on your list", 15, "high", "Each topic has one practice attempt"],
        ["quiz.setup", "Choose a time with more free minutes than the time limit; plug in the charger and put your phone in another room", 5, "low", "A time is chosen and the desk is clear"],
        ["quiz.take", `Take the ${T} quiz in one sitting`, f.duration_min ?? 25, "high", "QMplus shows the quiz as submitted", { atomic: true }],
        ["quiz.confirm", "Check QMplus shows the quiz as submitted and note your score", 2, "low", "The score is noted"],
      ];
    case "reading": {
      const n = f.pages ? clamp(Math.ceil(f.pages / 10), 1, 5) : 2;
      return [
        ["read.start", `Open the ${T} reading and check how many pages it is`, 2, "low", "You know the page count"],
        ["read.skim", "Read only the headings and the first and last paragraphs, then write one line on what the reading is about", 10, "low", "One summary line written"],
        ...Array.from({ length: n }, (_, i): Spec => [`read.block.${i + 1}`, "Read the next 10 pages with a highlighter, with a 20-minute timer", 20, "high", "You reached the page you aimed for"]),
        ["read.notes", "Write 3 bullet points on the main ideas and one question to ask in the seminar", 10, "low", "3 bullet points and 1 question"],
        ["read.file", `Save the notes in ${folder}`, 2, "low", "The notes are saved where you'll find them"],
      ];
    }
    case "exam_revision":
      return [
        ["rev.start", `Find ${T} in your timetable and write the date, time and room on a sticky note`, 2, "low", "A sticky note with date, time and room"],
        ["rev.scope", "List every topic from the module page and mark each one: know it, shaky, or blank", 15, "low", "Every topic is marked"],
        ["rev.papers", "Download 2 past papers and the formula sheet into one folder", 10, "low", "One folder with 3 files"],
        ...[1, 2, 3].map((i): Spec => [`rev.topic.${i}`, `Pick a topic marked shaky or blank (number ${i}); write a one-page summary from memory, then check it against your notes`, 25, "high", "One corrected summary page"]),
        ["rev.question", "Do one past-paper question with notes closed and a timer on", 25, "high", "A full attempt at one question"],
        ["rev.mark", "Mark your past-paper answer against the solutions and write the 3 things to fix", 15, "low", "3 fixes written down"],
        ["rev.next", "Put the next 2 revision sessions in your calendar", 5, "low", "2 sessions booked"],
        ["rev.kit", "Pack your student ID, pens and calculator, and check which room the exam is in", 5, "low", "Bag packed and room known"],
      ];
    case "presentation":
      return [
        ["pres.start", `Open ${brief} and highlight the time limit and the date`, 2, "low", "Time limit and date are highlighted"],
        ["pres.message", "Write the one sentence you want the audience to remember", 5, "high", "One sentence written"],
        ...(f.group ? [["pres.group", "Message your group saying who makes which slides", 5, "low", "The group has a message saying who does what"] as Spec] : []),
        ["pres.outline", "Write the slide titles only, about one slide per minute of talk", 15, "high", "A title for every slide"],
        ["pres.slides.a", "Fill in the first half of the slides: 3 bullet points or one picture each", 25, "high", "The first half of the slides is filled in"],
        ["pres.slides.b", "Fill in the second half of the slides: 3 bullet points or one picture each", 25, "high", "Every slide is filled in"],
        ["pres.notes", "Write the first sentence you'll say for each slide in the speaker notes", 15, "low", "Every slide has a first sentence"],
        ["pres.rehearse", "Give the talk out loud once with a timer, and note which slides ran long", 15, "high", "You have a total time and a note of slow slides"],
        ["pres.cut", "Cut or merge the slow slides until the talk fits the time limit, then time it again", 20, "high", "The talk fits the time limit"],
        ["pres.logistics", `Export the slides as a PDF backup${f.submit_via ? ` and upload it to ${f.submit_via}` : ""}`, 10, "low", "A PDF backup is saved"],
      ];
    case "admin":
      return [
        ["admin.start", `Open the page or email for ${T}`, 2, "low", "It's on screen"],
        ["admin.gather", `Put everything ${T} asks for within reach (student ID, dates, documents, card)`, 5, "low", "Everything needed is within reach"],
        ["admin.do", `Fill in every field for ${T}, or write a 3-sentence email: what you need, by when, thanks`, 10, "low", "Every field is filled in, or the email is written"],
        ["admin.send", `Read your answers for ${T} once, then press send, submit or pay`, 2, "low", "It's sent"],
        ["admin.proof", "Save the confirmation email or screenshot, and put any follow-up date in your calendar", 2, "low", "The confirmation is saved"],
      ];
    case "submission":
      return [
        ["sub.start", `Open your latest version of ${T} and scroll to the end`, 2, "low", "Your latest version is open"],
        ["sub.brief", `Open the ${T} page on QMplus next to it and write a checklist of everything it asks for`, 5, "low", "A checklist of what's required"],
        ["sub.gap", "Go down the checklist, tick what your version already has, and circle the biggest thing still missing", 5, "low", "Every item is ticked or circled"],
        ["sub.fix", "Do the circled item from your checklist. Good enough beats perfect here", 25, "high", "The circled item is done"],
        ["sub.file", `Save the final file${fileAs} with a clear name (module, assignment, your name)`, 5, "low", "The final file is saved"],
        ["sub.submit", `Upload the final file to ${submit} and screenshot the confirmation page`, 5, "low", "A screenshot of the confirmation is saved"],
      ];
    case "appointment":
      return [
        ["appt.start", `Open the calendar entry or email for ${T} and note the time and the room or link`, 2, "low", "The time and place are written down"],
        ["appt.questions", `Write the 2 things you most want to ask or get from ${T}`, 5, "low", "2 lines written"],
        ["appt.bring", "Pack or open what you'll need there (notes, laptop, student ID)", 5, "low", "Everything is packed or open"],
        ["appt.go", "Leave or join 10 minutes early", 5, "low", "You're there", { atomic: true }],
        ["appt.after", "Straight after, write one line on what was agreed and what you do next", 5, "low", "One line saved"],
      ];
    default:
      return [
        ["gen.start", `Open the page, file or message where ${T} came from`, 2, "low", "It's on screen"],
        ["gen.define", `Finish this sentence in a note: "${T} is done when ___"`, 5, "low", "The sentence is finished"],
        ["gen.list", `In the same note, list the next 3 things to do for ${T}, each starting with a verb`, 5, "low", "3 actions listed"],
        ["gen.first", "Do the first thing on that list, with a 15-minute timer", 15, "high", "The first thing is done, or the timer ended"],
        ["gen.next", "Do the second and third things on that list", 25, "high", "Both are done"],
        ["gen.close", `Check the "done when" sentence for ${T} is true, then send it or tell whoever is waiting`, 5, "low", "Nobody is waiting on it"],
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
      { text: "Under the heading, write 3 bullet points of what the section will say", minutes: 5 },
      { text: "Turn the first bullet point into 2 or 3 rough sentences", minutes: 10 },
      { text: "Turn the other bullet points into rough sentences", minutes: 10 },
    ];
  if (/\.sources/.test(k))
    return [
      { text: "Open the module reading list and pick one source that fits the question", minutes: 5 },
      { text: "Paste that source's link into your document with one line on what it says", minutes: 5 },
      { text: "Find 2 more sources the same way and paste their links", minutes: 15 },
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
    { text: `With a 10-minute timer, start this: ${step.text}`, minutes: 10 },
    { text: `Write one line on what's left of: ${step.text}`, minutes: 2 },
    { text: `Finish this: ${step.text}`, minutes: Math.max(5, step.minutes - 10) },
  ];
}

/** Ever-smaller starters for "I'm stuck", indexed by how many times stuck was pressed. */
export function stuckStarter(count: number, material: string): string {
  const ladder = [
    `Open ${material} and just read it for 2 minutes. No writing yet`,
    "Type one messy sentence saying what the next step wants you to make",
    "Write one line on what's stopping you",
    "Write one question you could send your lecturer or a course mate about this",
  ];
  return ladder[Math.min(count, ladder.length - 1)];
}
