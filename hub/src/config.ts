import { localTimezone } from "./tz.js";
import { envOrLocal } from "./setup/local-config.js";

const num = (v: string | undefined, d: number) => (v === undefined || v === "" ? d : Number(v));
const list = (v: string | undefined, d: string[]) =>
  v === undefined ? d : v.split(",").map((s) => s.trim()).filter(Boolean);

// All settings come from environment variables so nothing secret lives in the repo.
export const config = {
  port: Number(process.env.PORT ?? 8787),
  // 127.0.0.1 keeps the hub on this Mac. The iPhone reaches it through `tailscale serve` (see README).
  host: process.env.HUB_HOST ?? "127.0.0.1",
  dbPath: process.env.HUB_DB_PATH ?? "./data/hub.sqlite",
  // Shared secret the Mac and iPhone apps send as a Bearer token.
  hubToken: process.env.HUB_TOKEN ?? "",
  // Separate token for iPhone Shortcuts: it can only report phone events and pause capture,
  // never read anything back.
  phoneToken: process.env.PHONE_TOKEN ?? "",
  // Private QMplus (Moodle) calendar export link: Calendar > Export calendar > Get URL address.
  moodleIcalUrl: process.env.MOODLE_ICAL_URL ?? "",
  moodlePollMinutes: Number(process.env.MOODLE_POLL_MINUTES ?? 120),
  // Reading QMplus itself (assignments, briefs, quizzes, announcements) through the Moodle app API.
  moodleUrl: (process.env.MOODLE_URL ?? "https://qmplus.qmul.ac.uk").replace(/\/+$/, ""),
  moodleTokenPath: process.env.MOODLE_TOKEN_PATH ?? "./data/moodle-token.json",
  moodleSyncMinutes: num(process.env.MOODLE_SYNC_MINUTES, 60),
  // Sites the assistant may read on Scott's behalf (read-only). Others can be added later.
  sitesAllowed: list(process.env.SITES_ALLOWED, ["moodle"]),
  // Cheap, fast model for per-event triage; strongest model for the daily plan.
  triageModel: process.env.TRIAGE_MODEL ?? "claude-haiku-5-5",
  planModel: process.env.PLAN_MODEL ?? "claude-opus-5-5",
  // "ollama" (free, runs on this Mac) or "anthropic" (Claude API, paid).
  llmProvider: (process.env.LLM_PROVIDER ?? "ollama") as "ollama" | "anthropic",
  ollamaUrl: process.env.OLLAMA_URL ?? "http://127.0.0.1:11434",
  ollamaTriageModel: process.env.OLLAMA_TRIAGE_MODEL ?? "qwen3.5:9b",
  ollamaPlanModel: process.env.OLLAMA_PLAN_MODEL ?? "qwen3.5:9b",
  // First name used in the Now briefing ("Good morning, Scott."); none if unset.
  ownerName: process.env.OWNER_NAME ?? "",
  // Follows the Mac's clock (e.g. London -> Seoul) unless TZ_NAME pins it.
  get timezone() {
    return localTimezone();
  },
  // Google (read-only Gmail, Calendar, Drive metadata). Desktop OAuth client from Google Cloud.
  googleClientId: process.env.GOOGLE_CLIENT_ID ?? "",
  googleClientSecret: process.env.GOOGLE_CLIENT_SECRET ?? "",
  // While the Google Cloud app is in "Testing", Google signs it out after 7 days; 0 once published.
  googleSignInDays: num(process.env.GOOGLE_SIGNIN_DAYS, 7),
  googleTokenPath: process.env.GOOGLE_TOKEN_PATH ?? "./data/google-token.json",
  gmailPollMinutes: num(process.env.GMAIL_POLL_MINUTES, 5),
  calendarPollMinutes: num(process.env.CALENDAR_POLL_MINUTES, 10),
  drivePollMinutes: num(process.env.DRIVE_POLL_MINUTES, 30),
  gmailTriagePerPoll: num(process.env.GMAIL_TRIAGE_PER_POLL, 8),
  // Chats read on this Mac (read-only, never sent from): WhatsApp's own database and Messages.
  whatsappEnabled: process.env.WHATSAPP_ENABLED !== "0",
  imessageLive: process.env.IMESSAGE_LIVE !== "0",
  messagesPollMinutes: num(process.env.MESSAGES_POLL_MINUTES, 5),
  messagesLlmPerHour: num(process.env.MESSAGES_LLM_PER_HOUR, 20),
  // Background page reading in a hidden Chrome window with its own sign-ins (read-only).
  browserEnabled: process.env.BROWSER_ENABLED !== "0",
  browserProfileDir: process.env.BROWSER_PROFILE_DIR ?? "./data/browser-profile",
  browserBatchMinutes: num(process.env.BROWSER_BATCH_MINUTES, 30),
  browserMaxPagesPerDay: num(process.env.BROWSER_MAX_PAGES_PER_DAY, 40),
  universityDomains: (process.env.UNIVERSITY_DOMAINS ?? "qmul.ac.uk")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean),
  // "osascript" shows a macOS notification for each new alert; "none" only lists them in the menu.
  // Always-on tracking: privacy, retention and how hard the laptop works.
  excludedApps: list(process.env.EXCLUDED_APPS, ["1Password", "Bitwarden", "Keychain Access", "Passwords", "LastPass", "Dashlane"]),
  excludedWindowWords: list(process.env.EXCLUDED_WINDOW_WORDS, [
    "Private Browsing",
    "Incognito",
    "bank",
    "Monzo",
    "Revolut",
    "PayPal",
    "password",
  ]),
  excludedDomains: list(process.env.EXCLUDED_DOMAINS, [
    "monzo.com",
    "revolut.com",
    "paypal.com",
    "hsbc.co.uk",
    "barclays.co.uk",
    "lloydsbank.com",
    "natwest.com",
    "santander.co.uk",
    "nhs.uk",
  ]),
  // Raw screen text and speech are deleted after this many hours; the timeline after this many days.
  rawRetentionHours: num(process.env.RAW_RETENTION_HOURS, 48),
  activityRetentionDays: num(process.env.ACTIVITY_RETENTION_DAYS, 30),
  dailySummaryHour: num(process.env.DAILY_SUMMARY_HOUR, 21),
  // Guessing what Scott is doing: the local model runs at most this often, and only when something changed.
  guessEveryMinutes: num(process.env.GUESS_EVERY_MINUTES, 5),
  // Below this confidence the assistant asks a yes/no question instead of acting on its guess.
  guessAskBelow: num(process.env.GUESS_ASK_BELOW, 0.6),
  // Speech: only Scott's own voice is kept unless this is set to 1.
  speechKeepOthers: process.env.SPEECH_KEEP_OTHERS === "1",
  // Life memory: long-term, searchable memory distilled from capture before raw data is deleted.
  memoryEnabled: process.env.MEMORY_ENABLED !== "0",
  // 0 keeps memories forever (pinned ones are always kept).
  memoryRetentionDays: num(process.env.MEMORY_RETENTION_DAYS, 0),
  // Small local embedding model for meaning-based search; empty means keyword search only.
  memoryEmbedModel: process.env.MEMORY_EMBED_MODEL ?? "nomic-embed-text",
  memoryEmbedDims: num(process.env.MEMORY_EMBED_DIMS, 256),
  memoryChunkMinutes: num(process.env.MEMORY_CHUNK_MINUTES, 15),
  memoryMaxPerRun: num(process.env.MEMORY_DISTILL_MAX_PER_RUN, 6),
  memoryMaxPerDay: num(process.env.MEMORY_DISTILL_MAX_PER_DAY, 60),
  memoryMinBattery: num(process.env.MEMORY_MIN_BATTERY, 50),
  memoryNightlyHour: num(process.env.MEMORY_NIGHTLY_HOUR, 3),
  memoryDeadlineHours: num(process.env.MEMORY_DEADLINE_HOURS, 12),
  // Token for other AI apps (the MCP server): can reach /memory and /commitments only.
  memoryToken: process.env.MEMORY_TOKEN ?? "",
  // First-launch sweep: how much mail to read and how often the local model may help (per hour).
  bootstrapGmailMax: num(process.env.BOOTSTRAP_GMAIL_MAX, 15000),
  bootstrapModelPerHour: num(process.env.BOOTSTRAP_LLM_PER_HOUR, 12),
  bootstrapEnabled: process.env.BOOTSTRAP !== "0",
  // Task breakdown: small steps for every open task. The local model only personalises a step list
  // from the brief, in the background, when the Mac is idle (or the task is due soon or was asked for).
  breakdownModel: process.env.BREAKDOWN_MODEL !== "0",
  breakdownMaxPerHour: num(process.env.BREAKDOWN_MAX_PER_HOUR, 6),
  breakdownDailyMinutes: num(process.env.BREAKDOWN_DAILY_MINUTES, 90),
  breakdownDayStart: num(process.env.BREAKDOWN_DAY_START, 9),
  breakdownDayEnd: num(process.env.BREAKDOWN_DAY_END, 21),
  breakdownHighFocus: (process.env.BREAKDOWN_HIGH_FOCUS ?? "10-13").split("-").map(Number) as [number, number],
  alertNotify: (process.env.ALERT_NOTIFY ?? "osascript") as "osascript" | "none",
  // iPhone app. PUBLIC_URL is the Tailscale address the phone opens. Set by Connections > iPhone
  // (saved in data/setup.json) or by hand in hub/.env.
  get publicUrl() {
    return envOrLocal(process.env.PUBLIC_URL, "publicUrl");
  },
  // Web Push keys for Lock Screen notifications (made automatically when the iPhone is connected).
  get vapidPublicKey() {
    return envOrLocal(process.env.VAPID_PUBLIC_KEY, "vapidPublicKey");
  },
  get vapidPrivateKey() {
    return envOrLocal(process.env.VAPID_PRIVATE_KEY, "vapidPrivateKey");
  },
  // Apple needs a real https: or mailto: address here; the Tailscale URL works.
  get vapidSubject() {
    return process.env.VAPID_SUBJECT || this.publicUrl;
  },
  // Alert kinds sent to the phone; unset for the defaults (not nudges or guesses, which are about the Mac).
  pushKinds: list(process.env.PUSH_KINDS, []),
  // full: show the text on the Lock Screen; title: title only; generic: "Something needs you".
  pushDetail: (process.env.PUSH_DETAIL ?? "full") as "full" | "title" | "generic",
  // If set, phone requests that come through Tailscale must be from this Tailscale login.
  get tailscaleLogin() {
    return envOrLocal(process.env.TAILSCALE_LOGIN, "tailscaleLogin");
  },
};
