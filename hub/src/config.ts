import { localTimezone } from "./tz.js";

const num = (v: string | undefined, d: number) => (v === undefined || v === "" ? d : Number(v));

// All settings come from environment variables so nothing secret lives in the repo.
export const config = {
  port: Number(process.env.PORT ?? 8787),
  dbPath: process.env.HUB_DB_PATH ?? "./data/hub.sqlite",
  // Shared secret the Mac and iPhone apps send as a Bearer token.
  hubToken: process.env.HUB_TOKEN ?? "",
  // Private QMplus (Moodle) calendar export link: Calendar > Export calendar > Get URL address.
  moodleIcalUrl: process.env.MOODLE_ICAL_URL ?? "",
  moodlePollMinutes: Number(process.env.MOODLE_POLL_MINUTES ?? 120),
  // Cheap, fast model for per-event triage; strongest model for the daily plan.
  triageModel: process.env.TRIAGE_MODEL ?? "claude-haiku-5-5",
  planModel: process.env.PLAN_MODEL ?? "claude-opus-5-5",
  // "ollama" (free, runs on this Mac) or "anthropic" (Claude API, paid).
  llmProvider: (process.env.LLM_PROVIDER ?? "ollama") as "ollama" | "anthropic",
  ollamaUrl: process.env.OLLAMA_URL ?? "http://127.0.0.1:11434",
  ollamaTriageModel: process.env.OLLAMA_TRIAGE_MODEL ?? "qwen3.5:9b",
  ollamaPlanModel: process.env.OLLAMA_PLAN_MODEL ?? "qwen3.5:9b",
  // Follows the Mac's clock (e.g. London -> Seoul) unless TZ_NAME pins it.
  get timezone() {
    return localTimezone();
  },
  // Google (read-only Gmail, Calendar, Drive metadata). Desktop OAuth client from Google Cloud.
  googleClientId: process.env.GOOGLE_CLIENT_ID ?? "",
  googleClientSecret: process.env.GOOGLE_CLIENT_SECRET ?? "",
  googleTokenPath: process.env.GOOGLE_TOKEN_PATH ?? "./data/google-token.json",
  gmailPollMinutes: num(process.env.GMAIL_POLL_MINUTES, 5),
  calendarPollMinutes: num(process.env.CALENDAR_POLL_MINUTES, 10),
  drivePollMinutes: num(process.env.DRIVE_POLL_MINUTES, 30),
  gmailTriagePerPoll: num(process.env.GMAIL_TRIAGE_PER_POLL, 8),
  universityDomains: (process.env.UNIVERSITY_DOMAINS ?? "qmul.ac.uk")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean),
  // "osascript" shows a macOS notification for each new alert; "none" only lists them in the menu.
  alertNotify: (process.env.ALERT_NOTIFY ?? "osascript") as "osascript" | "none",
};
