/**
 * Read-only Moodle web-service client. Only functions on READ_ONLY can be called, the token is
 * sent in the POST body (never in a URL or a log), calls run one at a time with a small gap,
 * and each poll has a hard call budget so the Mac and QMplus stay unbothered.
 */
export const READ_ONLY = new Set([
  "core_webservice_get_site_info",
  "core_enrol_get_users_courses",
  "core_calendar_get_action_events_by_timesort",
  "core_calendar_get_calendar_export_token",
  "mod_assign_get_assignments",
  "mod_assign_get_submission_status",
  "mod_quiz_get_quizzes_by_courses",
  "mod_quiz_get_user_attempts",
  "mod_forum_get_forums_by_courses",
  "mod_forum_get_forum_discussions",
  "message_popup_get_popup_notifications",
  "core_course_get_contents",
  "core_grading_get_definitions",
]);

export class MoodleError extends Error {
  constructor(
    readonly fn: string,
    readonly errorcode: string,
    message: string,
  ) {
    super(`${fn}: ${errorcode}: ${message}`);
  }
  /** The token is gone or revoked: stop and ask for a reconnect. */
  get auth() {
    return ["invalidtoken", "invalidlogin", "accessexception"].includes(this.errorcode) && this.fn === "core_webservice_get_site_info"
      ? true
      : this.errorcode === "invalidtoken";
  }
}

export class BudgetSpent extends Error {}

export interface ClientOptions {
  site: string;
  token: string;
  fetchImpl?: typeof fetch;
  maxCalls?: number;
  gapMs?: number;
  timeoutMs?: number;
}

export class MoodleClient {
  calls = 0;
  private last = 0;
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly o: ClientOptions) {
    this.fetchImpl = o.fetchImpl ?? fetch;
  }

  get budgetLeft() {
    return (this.o.maxCalls ?? 40) - this.calls;
  }

  async call<T = unknown>(fn: string, params: Record<string, unknown> = {}): Promise<T> {
    if (!READ_ONLY.has(fn)) throw new Error(`${fn} is not on the read-only list`);
    if (this.budgetLeft <= 0) throw new BudgetSpent(`call budget spent before ${fn}`);
    const gap = this.o.gapMs ?? 300;
    const wait = this.last + gap - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    this.calls++;
    const body = new URLSearchParams({ wstoken: this.o.token, wsfunction: fn, moodlewsrestformat: "json" });
    flatten(params, "", body);
    const url = `${this.o.site.replace(/\/+$/, "")}/webservice/rest/server.php?wsfunction=${encodeURIComponent(fn)}`;
    const res = await this.fetchImpl(url, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body,
      redirect: "error",
      signal: AbortSignal.timeout(this.o.timeoutMs ?? 15_000),
    });
    this.last = Date.now();
    if (!res.ok) throw new MoodleError(fn, `http${res.status}`, `HTTP ${res.status}`);
    const json = (await res.json()) as T & { exception?: string; errorcode?: string; message?: string };
    if (json && typeof json === "object" && !Array.isArray(json) && json.exception) {
      throw new MoodleError(fn, json.errorcode ?? "error", json.message ?? json.exception);
    }
    return json;
  }
}

/** Moodle's REST format: arrays and objects become a[0][name]=x. */
function flatten(v: unknown, prefix: string, out: URLSearchParams) {
  if (Array.isArray(v)) v.forEach((x, i) => flatten(x, `${prefix}[${i}]`, out));
  else if (v && typeof v === "object") {
    for (const [k, x] of Object.entries(v)) flatten(x, prefix ? `${prefix}[${k}]` : k, out);
  } else if (v !== undefined && v !== null) out.append(prefix, typeof v === "boolean" ? (v ? "1" : "0") : String(v));
}
