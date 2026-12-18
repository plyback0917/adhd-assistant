// Runs the hub with made-up data and no model, to look at the web app: npx tsx scripts/demo-ui.ts
// then open http://127.0.0.1:8799/app/#token=demo
process.env.HUB_TOKEN = "demo";
const { buildServer } = await import("../src/server.js");
const { openDb } = await import("../src/db.js");

const now = new Date();
const at = (min: number) => new Date(now.getTime() + min * 60_000).toISOString();
const store = openDb(":memory:");
const PLAN = `TODAY
1. Algorithms coursework 2 (due Fri, 5pm)
   First step: finish question 3b, the proof step after the loop invariant.
2. Submit lab sheet 6 (due today, 11:59pm)
   First step: open the draft in Downloads and check question 4.
3. Reply to your tutor about Thursday's lab
   First step: read the draft reply and tap Send if it's right.

CAN WAIT
- Week 11 Databases slides: the lab is Thursday.
- Library book renewal: due next week.`;
const { app, breakdowns, focus } = buildServer(
  store,
  { name: "demo", triage: async () => null, plan: async () => PLAN, json: async () => null },
  {},
);
const cw = store.upsertTask({ title: "Algorithms coursework 2", due_at: at(2 * 1440 + 230), source: "moodle", source_ref: "d1", url: "https://qmplus.qmul.ac.uk/" });
store.upsertTask({ title: "Submit lab sheet 6", due_at: at(650), source: "moodle", source_ref: "d2" });
store.upsertTask({ title: "Reply to your tutor about Thursday's lab", due_at: null, source: "gmail", source_ref: "d3" });
store.addResumePoint({
  task_id: cw,
  captured_at: at(-10),
  app: "Visual Studio Code",
  document: "coursework2.tex",
  location: "section 3b, line 214",
  progress: "2 of 4 questions done",
  context: ["https://qmplus.qmul.ac.uk/course/view.php?id=1", "https://en.wikipedia.org/wiki/Dijkstra%27s_algorithm"],
  summary: "Writing the proof for 3b",
});
store.upsertItem({ provider: "google", kind: "event", ext_id: "e1", title: "Databases lecture", occurred_at: at(0), starts_at: at(42), ends_at: at(102), location: "Bancroft 1.15" });
store.addAlert({ kind: "travel", severity: "high", title: "Thursday lab moved to 10:00.", body: "Email from the module organiser. Calendar updated.", dedupe_key: "a1" });
store.addAlert({ kind: "deadline", severity: "normal", title: "New Databases announcement", body: "on QMplus: slides for week 11 are up.", dedupe_key: "a2" });
const spans = [
  { kind: "active", app: "Safari", title: "QMplus", url: "https://qmplus.qmul.ac.uk/my", started_at: at(-300), ended_at: at(-270) },
  { kind: "active", app: "Visual Studio Code", title: "coursework2.tex", started_at: at(-270), ended_at: at(-150) },
  { kind: "active", app: "Preview", title: "Databases week 10.pdf", started_at: at(-148), ended_at: at(-113) },
  { kind: "idle", started_at: at(-113), ended_at: at(-73) },
  { kind: "active", app: "WhatsApp", title: "WhatsApp", started_at: at(-73), ended_at: at(-48) },
  { kind: "active", app: "Safari", title: "YouTube", url: "https://www.youtube.com/watch?v=x", started_at: at(-48), ended_at: at(-38) },
  { kind: "active", app: "Visual Studio Code", title: "coursework2.tex", started_at: at(-38), ended_at: at(0) },
] as const;
store.activity.addSpans("mac", spans as never, now);
store.activity.addGuess({ at: at(-5), activity: "writing the algorithms coursework", intent: null, category: "study", task_id: cw, confidence: 0.82, evidence: [], question: null, source: "rules", fingerprint: null });
store.activity.addGuess({ at: at(-130), activity: "reading Databases slides for this week's lab", intent: null, category: "study", task_id: null, confidence: 0.55, evidence: [], question: "were you reading Databases slides for this week's lab?", source: "model", fingerprint: null });
// Step lists (rules only, instant) and a couple of things already done today.
await breakdowns.tick().catch(() => {});
focus.log({ at: at(-200), kind: "task", task_id: null, title: "Booked the dentist", session_id: null });
focus.log({ at: at(-90), kind: "note", task_id: cw, title: "Stated the loop invariant for 3b", session_id: null });
await app.listen({ port: 8799, host: "127.0.0.1" });
