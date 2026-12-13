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
  timezone: process.env.TZ_NAME ?? "Europe/London",
};
