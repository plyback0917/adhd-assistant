import type { SyncContext } from "../../connectors/types.js";
import type { FoundItem, SiteReader } from "../types.js";
import { cap, htmlToText } from "../text.js";
import { BudgetSpent, MoodleClient, MoodleError } from "./client.js";
import type { MoodleToken } from "./token.js";

export interface MoodleReaderOptions {
  site: string; // https://qmplus.qmul.ac.uk
  label?: string;
  token: MoodleToken;
  intervalMs: number;
  /** Re-check submission status for assignments due within this many days. */
  statusDays?: number;
  maxCalls?: number;
  gapMs?: number;
  fetchImpl?: typeof fetch;
  /** Returns true when the Mac is on battery below 30%: the slow course-contents pass waits. */
  lowBattery?: () => Promise<boolean>;
}

const DAY = 86400_000;
const HEAVY_EVERY_MS = 12 * 3600_000;

interface SiteInfo {
  userid: number;
  fullname?: string;
  functions?: Array<{ name: string }>;
}
interface Course {
  id: number;
  shortname: string;
  fullname: string;
  hidden?: boolean;
  visible?: number;
  enddate?: number;
}
interface TimelineEvent {
  id: number;
  name: string;
  modulename?: string;
  instance?: number;
  timesort: number;
  url?: string;
  description?: string;
  course?: { id: number; shortname?: string };
  action?: { name?: string; url?: string; actionable?: boolean };
}
interface Assignment {
  id: number;
  cmid: number;
  course: number;
  name: string;
  duedate: number;
  cutoffdate?: number;
  allowsubmissionsfromdate?: number;
  timemodified?: number;
  intro?: string;
  introattachments?: Array<{ filename: string; fileurl?: string }>;
  configs?: Array<{ plugin: string; subtype: string; name: string; value: string }>;
  teamsubmission?: number;
}
interface SubmissionStatus {
  lastattempt?: { submission?: { status?: string }; teamsubmission?: { status?: string }; gradingstatus?: string };
  feedback?: { gradefordisplay?: string; gradeddate?: number };
}
interface Quiz {
  id: number;
  coursemodule: number;
  course: number;
  name: string;
  intro?: string;
  timeopen?: number;
  timeclose?: number;
  timelimit?: number;
  attempts?: number;
  timemodified?: number;
}

type State = Record<string, unknown>;

/**
 * Reads QMplus (or any Moodle) through the mobile-app web services, the same way the official
 * Moodle app does: timeline, assignments with their briefs and rules, quizzes, announcements,
 * notifications, and new course materials. About 12-20 calls a poll for six courses.
 */
export function moodleReader(o: MoodleReaderOptions): SiteReader {
  const site = o.site.replace(/\/+$/, "");
  const host = new URL(site).hostname;
  let last: Record<string, unknown> = {};
  // The token QMplus refused; a newly connected token clears it without a restart.
  let brokenToken: string | null = null;
  const authBrokenNow = () => brokenToken !== null && o.token.read()?.token === brokenToken;
  return {
    id: "moodle",
    label: o.label ?? "QMplus",
    auth: "api-token",
    origin: new URL(site).origin,
    intervalMs: o.intervalMs,
    connected: () => o.token.exists() && !authBrokenNow(),
    status: () => ({ ...last, connected: o.token.exists() && !authBrokenNow(), needs_reconnect: authBrokenNow() }),
    async poll(ctx: SyncContext) {
      const saved = o.token.read();
      if (!saved) throw new Error("QMplus is not connected");
      const now = ctx.now();
      const nowS = Math.floor(now.getTime() / 1000);
      const client = new MoodleClient({ site, token: saved.token, fetchImpl: o.fetchImpl, maxCalls: o.maxCalls ?? 40, gapMs: o.gapMs });
      const get = (k: string) => {
        const v = ctx.store.getState(`moodle:${k}`);
        return v ? (JSON.parse(v) as State) : null;
      };
      const put = (k: string, v: unknown) => ctx.store.setState(`moodle:${k}`, JSON.stringify(v));
      const skipped: string[] = [];
      const items: FoundItem[] = [];
      let complete = true;

      try {
        // Site info and courses: once a day.
        let info = get("site") as (SiteInfo & { at: number }) | null;
        if (!info || now.getTime() - info.at > DAY) {
          const si = await client.call<SiteInfo>("core_webservice_get_site_info");
          info = { userid: si.userid, fullname: si.fullname, functions: (si.functions ?? []).map((f) => ({ name: f.name })), at: now.getTime() };
          put("site", info);
          if (saved.userid !== si.userid) o.token.save({ ...saved, userid: si.userid });
        }
        const available = new Set((info.functions ?? []).map((f) => f.name));
        const can = (fn: string) => {
          if (available.size && !available.has(fn)) {
            skipped.push(fn);
            return false;
          }
          const off = get(`off:${fn}`) as { until: number } | null;
          return !off || off.until < now.getTime();
        };
        /** Calls a function; an access error switches just that function off for a week. */
        const tryCall = async <T,>(fn: string, params: Record<string, unknown>): Promise<T | null> => {
          if (!can(fn)) return null;
          try {
            return await client.call<T>(fn, params);
          } catch (err) {
            if (err instanceof MoodleError && !err.auth) {
              put(`off:${fn}`, { until: now.getTime() + 7 * DAY, why: err.errorcode });
              skipped.push(fn);
              return null;
            }
            throw err;
          }
        };

        let coursesState = get("courses") as { at: number; list: Course[] } | null;
        if (!coursesState || now.getTime() - coursesState.at > DAY) {
          const list = (await client.call<Course[]>("core_enrol_get_users_courses", { userid: info.userid })) ?? [];
          // Current courses only: visible and not ended more than 60 days ago.
          const current = list.filter((c) => c.visible !== 0 && !c.hidden && (!c.enddate || c.enddate * 1000 > now.getTime() - 60 * DAY));
          coursesState = { at: now.getTime(), list: current.map((c) => ({ id: c.id, shortname: c.shortname, fullname: c.fullname })) };
          put("courses", coursesState);
        }
        const courses = coursesState.list;
        const courseIds = courses.map((c) => c.id);
        const short = (id: number | undefined) => courses.find((c) => c.id === id)?.shortname ?? null;

        // One-time: the calendar feed link, so deadlines also arrive by the plain iCal route.
        if (!saved.ical_url && can("core_calendar_get_calendar_export_token")) {
          const t = await tryCall<{ token: string }>("core_calendar_get_calendar_export_token", {});
          if (t?.token) {
            const u = new URL("/calendar/export_execute.php", site);
            u.searchParams.set("userid", String(info.userid));
            u.searchParams.set("authtoken", t.token);
            u.searchParams.set("preset_what", "all");
            u.searchParams.set("preset_time", "recentupcoming");
            o.token.save({ ...(o.token.read() ?? saved), ical_url: u.toString() });
          }
        }

        // 1. The timeline: everything Moodle itself thinks is due (any activity type).
        const timeline =
          (await tryCall<{ events: TimelineEvent[] }>("core_calendar_get_action_events_by_timesort", {
            timesortfrom: nowS - 14 * 86400,
            timesortto: nowS + 120 * 86400,
            limitnum: 50,
            limittononsuspendedcourses: true,
          }))?.events ?? [];
        const timelineRefs = new Set<string>();
        for (const ev of timeline) {
          if (!ev.modulename || !ev.instance) continue;
          const ref = `${ev.modulename}:${ev.instance}`;
          timelineRefs.add(ref);
          put(`event:${ev.id}`, { ref });
          // The iCal feed may already have made a task for this deadline: keep that task (and its
          // status and resume points) but give it the richer API identity.
          ctx.store.rekeyTask(`moodle:${ev.id}@${host}`, `moodle:${ref}`);
          if (ev.modulename === "assign" || ev.modulename === "quiz") continue; // richer data below
          items.push({
            ref,
            kind: "activity",
            title: ev.name.replace(/\s+(is due|should be completed|closes|opens)$/i, ""),
            course: ev.course?.shortname ?? short(ev.course?.id),
            due_at: new Date(ev.timesort * 1000).toISOString(),
            url: ev.action?.url ?? ev.url ?? null,
            details: cap(htmlToText(ev.description)) || null,
            done: false,
            task: true,
          });
        }

        // 2. Assignments: brief, attachments, word/file limits, then submission status.
        if (courseIds.length) {
          const res = await tryCall<{ courses: Array<{ id: number; assignments: Assignment[] }> }>("mod_assign_get_assignments", {
            courseids: courseIds,
            includenotenrolledcourses: false,
          });
          const all = (res?.courses ?? []).flatMap((c) => c.assignments);
          // What matters: due in the window (or no date but open), or still on the timeline.
          const relevant = all.filter(
            (a) =>
              timelineRefs.has(`assign:${a.id}`) ||
              (a.duedate && a.duedate > nowS - 14 * 86400 && a.duedate < nowS + 120 * 86400) ||
              ctx.store.getState(`moodle:inst:assign:${a.id}`) !== null,
          );
          const rubricFor = await rubrics(relevant.map((a) => a.cmid));
          // Submission status: due soonest first, at most 8 a poll, each re-checked every 6 h
          // (every poll in the last 3 days or when the assignment changed).
          const toCheck = relevant
            .filter((a) => {
              const prev = get(`status:${a.id}`) as { at: number; tm: number; done: boolean } | null;
              if (!prev) return true;
              if (prev.done && a.duedate < nowS) return false;
              if (prev.tm !== (a.timemodified ?? 0)) return true;
              if (a.duedate && a.duedate - nowS < 3 * 86400 && a.duedate > nowS - 86400) return true;
              return now.getTime() - prev.at > 6 * 3600_000;
            })
            .sort((x, y) => (x.duedate || 9e12) - (y.duedate || 9e12))
            .slice(0, 8);
          for (const a of toCheck) {
            if (client.budgetLeft < 6) {
              complete = false;
              break;
            }
            const st = await tryCall<SubmissionStatus>("mod_assign_get_submission_status", { assignid: a.id });
            if (!st) break;
            const s = st.lastattempt?.teamsubmission?.status ?? st.lastattempt?.submission?.status;
            const graded = st.lastattempt?.gradingstatus === "graded" || Boolean(st.feedback?.gradeddate);
            put(`status:${a.id}`, {
              at: now.getTime(),
              tm: a.timemodified ?? 0,
              done: s === "submitted" || graded,
              status: s ?? null,
              grade: st.feedback?.gradefordisplay ? htmlToText(st.feedback.gradefordisplay) : null,
              gradeddate: st.feedback?.gradeddate ?? null,
            });
          }
          for (const a of relevant) {
            const st = get(`status:${a.id}`) as { done: boolean; status: string | null; grade: string | null; gradeddate: number | null } | null;
            const ref = `assign:${a.id}`;
            const url = `${site}/mod/assign/view.php?id=${a.cmid}`;
            items.push({
              ref,
              kind: "assignment",
              title: a.name,
              course: short(a.course),
              due_at: a.duedate ? new Date(a.duedate * 1000).toISOString() : null,
              url,
              details: assignmentDetails(a, st?.status ?? null, rubricFor.get(a.cmid) ?? null),
              done: Boolean(st?.done),
              task: true,
            });
            if (st?.gradeddate) {
              items.push({
                ref: `grade:assign:${a.id}:${st.gradeddate}`,
                kind: "feedback",
                title: `Feedback released: ${a.name}`,
                course: short(a.course),
                due_at: null,
                url,
                details: st.grade ? `Grade: ${st.grade}` : null,
                done: true,
                task: false,
                note: st.grade ? `Grade: ${st.grade}` : "Your marked work is back.",
              });
            }
          }
        }

        // 3. Quizzes: open/close times, time limit, attempts left.
        if (courseIds.length && client.budgetLeft > 4) {
          const res = await tryCall<{ quizzes: Quiz[] }>("mod_quiz_get_quizzes_by_courses", { courseids: courseIds });
          const relevant = (res?.quizzes ?? []).filter(
            (q) =>
              timelineRefs.has(`quiz:${q.id}`) ||
              (q.timeclose && q.timeclose > nowS - 14 * 86400 && q.timeclose < nowS + 120 * 86400) ||
              ctx.store.getState(`moodle:inst:quiz:${q.id}`) !== null,
          );
          for (const q of relevant) {
            let st = get(`quiz:${q.id}`) as { at: number; finished: number } | null;
            if ((!st || now.getTime() - st.at > 6 * 3600_000) && client.budgetLeft > 4) {
              const at = await tryCall<{ attempts: unknown[] }>("mod_quiz_get_user_attempts", { quizid: q.id, status: "finished" });
              if (at) {
                st = { at: now.getTime(), finished: at.attempts?.length ?? 0 };
                put(`quiz:${q.id}`, st);
              }
            }
            const lines = [
              htmlToText(q.intro),
              q.timeopen ? `Opens: ${new Date(q.timeopen * 1000).toISOString()}` : "",
              q.timelimit ? `Time limit: ${Math.round(q.timelimit / 60)} minutes once started` : "",
              q.attempts ? `Attempts allowed: ${q.attempts}` : "Attempts allowed: unlimited",
              st ? `Finished attempts so far: ${st.finished}` : "",
            ].filter(Boolean);
            items.push({
              ref: `quiz:${q.id}`,
              kind: "quiz",
              title: q.name,
              course: short(q.course),
              due_at: q.timeclose ? new Date(q.timeclose * 1000).toISOString() : null,
              url: `${site}/mod/quiz/view.php?id=${q.coursemodule}`,
              details: cap(lines.join("\n")) || null,
              done: Boolean(st && st.finished > 0),
              task: true,
            });
          }
        }

        // 4. Announcements (news forums), newest five per course.
        if (courseIds.length && client.budgetLeft > 2) {
          let forums = get("forums") as { at: number; list: Array<{ id: number; course: number }> } | null;
          if (!forums || now.getTime() - forums.at > DAY) {
            const res = await tryCall<Array<{ id: number; course: number; type: string }>>("mod_forum_get_forums_by_courses", {
              courseids: courseIds,
            });
            if (res) {
              forums = { at: now.getTime(), list: res.filter((f) => f.type === "news").map((f) => ({ id: f.id, course: f.course })) };
              put("forums", forums);
            }
          }
          for (const f of forums?.list ?? []) {
            if (client.budgetLeft <= 2) {
              complete = false;
              break;
            }
            const res = await tryCall<{
              discussions: Array<{ id: number; discussion: number; name?: string; subject?: string; message?: string; created?: number; timemodified?: number; userfullname?: string }>;
            }>("mod_forum_get_forum_discussions", { forumid: f.id, sortorder: 1, page: 0, perpage: 5 });
            const firstRead = !get(`read:forum:${f.id}`);
            if (res) put(`read:forum:${f.id}`, { at: now.getTime() });
            for (const d of res?.discussions ?? []) {
              if ((d.created ?? d.timemodified ?? 0) < nowS - 21 * 86400) continue;
              const body = cap(htmlToText(d.message), 1500);
              items.push({
                ref: `post:${d.discussion}`,
                kind: "announcement",
                title: `${short(f.course) ?? "Course"} announcement: ${d.name ?? d.subject ?? "New post"}`,
                course: short(f.course),
                due_at: null,
                url: `${site}/mod/forum/discuss.php?d=${d.discussion}`,
                details: body || null,
                done: true,
                task: false,
                baseline: firstRead,
                note: body.slice(0, 200) || null,
              });
            }
          }
        }

        // 5. Notifications: feedback, extensions, anything Moodle pings about.
        if (client.budgetLeft > 1) {
          const res = await tryCall<{
            notifications: Array<{ id: number; subject?: string; smallmessage?: string; contexturl?: string; timecreated: number; component?: string }>;
          }>("message_popup_get_popup_notifications", { useridto: info.userid, newestfirst: true, limit: 20, offset: 0 });
          const firstRead = !get("read:notifications");
          if (res) put("read:notifications", { at: now.getTime() });
          for (const n of res?.notifications ?? []) {
            if (n.timecreated < nowS - 7 * 86400) continue;
            if (n.component === "mod_forum") continue; // announcements already covered
            items.push({
              ref: `note:${n.id}`,
              kind: "feedback",
              title: n.subject ?? "QMplus notification",
              course: null,
              due_at: null,
              url: n.contexturl ?? null,
              details: n.smallmessage ?? null,
              done: true,
              task: false,
              baseline: firstRead,
              note: n.smallmessage?.slice(0, 200) ?? null,
            });
          }
        }

        // 6. New readings and materials, twice a day, never on low battery.
        const heavy = get("heavy") as { at: number } | null;
        if ((!heavy || now.getTime() - heavy.at > HEAVY_EVERY_MS) && !(await (o.lowBattery?.() ?? Promise.resolve(false)))) {
          let done = 0;
          for (const c of courses) {
            // Courses already read this round are skipped, so a cut-short pass resumes where it stopped.
            const prevRead = get(`read:course:${c.id}`) as { at: number } | null;
            if (prevRead && now.getTime() - prevRead.at < HEAVY_EVERY_MS) {
              done++;
              continue;
            }
            if (client.budgetLeft <= 1) break;
            const sections = await tryCall<Array<{ name: string; modules: Array<{ id: number; name: string; modname: string; url?: string; visible?: number; uservisible?: boolean }> }>>(
              "core_course_get_contents",
              { courseid: c.id, options: [{ name: "excludecontents", value: true }] },
            );
            if (!sections) break;
            done++;
            const firstRead = !prevRead;
            put(`read:course:${c.id}`, { at: now.getTime() });
            for (const s of sections) {
              for (const m of s.modules ?? []) {
                if (!["resource", "url", "page", "book", "folder", "lti", "kalvidres"].includes(m.modname)) continue;
                if (m.uservisible === false || m.visible === 0) continue;
                items.push({
                  ref: `res:${m.id}`,
                  kind: "resource",
                  title: `New in ${c.shortname}: ${m.name}`,
                  course: c.shortname,
                  due_at: null,
                  url: m.url ?? `${site}/mod/${m.modname}/view.php?id=${m.id}`,
                  details: s.name ? `Section: ${s.name}` : null,
                  done: true,
                  task: false,
                  baseline: firstRead,
                  note: s.name ? `Added under "${s.name}".` : null,
                });
              }
            }
          }
          if (done === courses.length) put("heavy", { at: now.getTime() });
        }
      } catch (err) {
        if (err instanceof MoodleError && err.auth) {
          brokenToken = saved.token;
          ctx.alerts.raise({
            kind: "auth",
            severity: "high",
            title: "Reconnect QMplus",
            body: "QMplus stopped accepting the assistant's sign-in, so assignments aren't being checked. Open Connections and sign in to QMplus once more.",
            url: "/app/#connections",
            dedupe_key: `auth:moodle:${now.toISOString().slice(0, 10)}`,
          });
          throw err;
        }
        if (!(err instanceof BudgetSpent)) throw err;
        complete = false;
      }

      async function rubrics(cmids: number[]): Promise<Map<number, string>> {
        const out = new Map<number, string>();
        if (!cmids.length) return out;
        const off = get("off:core_grading_get_definitions");
        if (off) return out;
        if (!(get("site") as SiteInfo | null)?.functions?.some((f) => f.name === "core_grading_get_definitions")) return out;
        try {
          const res = await client.call<{
            areas: Array<{
              cmid: number;
              definitions: Array<{
                method: string;
                rubric?: { rubric_criteria: Array<{ description: string; levels: Array<{ definition: string; score: number }> }> };
                guide?: { guide_criteria: Array<{ shortname: string; description?: string; maxscore: number }> };
              }>;
            }>;
          }>("core_grading_get_definitions", { cmids, areaname: "submissions", activeonly: true });
          for (const a of res.areas ?? []) {
            const lines: string[] = [];
            for (const d of a.definitions ?? []) {
              for (const c of d.rubric?.rubric_criteria ?? []) {
                const top = [...(c.levels ?? [])].sort((x, y) => y.score - x.score)[0];
                lines.push(`• ${htmlToText(c.description)}${top ? ` (top band, ${top.score}: ${htmlToText(top.definition)})` : ""}`);
              }
              for (const c of d.guide?.guide_criteria ?? []) {
                lines.push(`• ${c.shortname} (max ${c.maxscore})${c.description ? `: ${htmlToText(c.description)}` : ""}`);
              }
            }
            if (lines.length) out.set(a.cmid, lines.join("\n"));
          }
        } catch (err) {
          if (err instanceof MoodleError && !err.auth) put("off:core_grading_get_definitions", { until: now.getTime() + 7 * DAY, why: err.errorcode });
          else throw err;
        }
        return out;
      }

      // The calendar feed may hold the same deadline under an event id the timeline didn't show:
      // fold any feed task with the same due time and a matching name into the API task.
      for (const it of items) {
        if (!it.task || !it.due_at) continue;
        const dupes = ctx.store.db
          .prepare(`SELECT source_ref, title FROM tasks WHERE source='moodle' AND source_ref LIKE ? AND due_at=?`)
          .all(`moodle:%@${host}`, it.due_at) as Array<{ source_ref: string; title: string }>;
        for (const d of dupes) {
          if (!similarTitle(d.title, it.title)) continue;
          ctx.store.rekeyTask(d.source_ref, `moodle:${it.ref}`);
          const eventId = /^moodle:(\d+)@/.exec(d.source_ref)?.[1];
          if (eventId) put(`event:${eventId}`, { ref: it.ref });
        }
      }

      last = { last_poll: now.toISOString(), calls: client.calls, found: items.length, skipped_functions: [...new Set(skipped)], complete };
      return {
        items,
        complete,
        summary: `${items.filter((i) => i.task).length} things to do, ${items.filter((i) => !i.task).length} updates, ${client.calls} calls`,
      };
    },
  };
}

function assignmentDetails(a: Assignment, status: string | null, rubric: string | null): string | null {
  const cfg = (plugin: string, name: string) => a.configs?.find((c) => c.plugin === plugin && c.name === name)?.value;
  const rules: string[] = [];
  if (cfg("onlinetext", "enabled") === "1") {
    rules.push("Submit as online text");
    if (cfg("onlinetext", "wordlimitenabled") === "1" && cfg("onlinetext", "wordlimit")) rules.push(`Word limit: ${cfg("onlinetext", "wordlimit")}`);
  }
  if (cfg("file", "enabled") === "1") {
    const n = cfg("file", "maxfilesubmissions");
    const types = cfg("file", "filetypeslist");
    rules.push(`Upload ${n && n !== "1" ? `up to ${n} files` : "a file"}${types ? ` (${types})` : ""}`);
  }
  if (a.teamsubmission) rules.push("Group submission");
  if (a.cutoffdate && a.cutoffdate !== a.duedate) rules.push(`Late submissions accepted until ${new Date(a.cutoffdate * 1000).toISOString()}`);
  if (a.allowsubmissionsfromdate && a.allowsubmissionsfromdate * 1000 > Date.now()) {
    rules.push(`Submissions open ${new Date(a.allowsubmissionsfromdate * 1000).toISOString()}`);
  }
  if (status) rules.push(`Current status on QMplus: ${status}`);
  const parts = [
    htmlToText(a.intro),
    a.introattachments?.length ? `Files with the brief: ${a.introattachments.map((f) => f.filename).join(", ")}` : "",
    rules.length ? `Submission rules:\n${rules.map((r) => `• ${r}`).join("\n")}` : "",
    rubric ? `Marking criteria:\n${rubric}` : "",
  ].filter(Boolean);
  return parts.length ? cap(parts.join("\n\n")) : null;
}

const STOP = new Set(["and", "the", "for", "with", "from", "into", "your", "this", "that"]);

/** Same piece of work under two names, e.g. "ECS501: ECS essay" and "ECS essay is due". */
export function similarTitle(a: string, b: string): boolean {
  const words = (s: string) =>
    new Set(
      s
        .toLowerCase()
        .replace(/\b(is due|should be completed|due|opens|closes|submit|submitted|finish|complete)\b/g, " ")
        .split(/[^\p{L}\p{N}]+/u)
        .filter((w) => w.length > 2 && !STOP.has(w) && !/^[a-z]{3}\d{3}[a-z]?$/.test(w))
        .map((w) => (w.length > 4 && w.endsWith("s") && !w.endsWith("ss") ? w.slice(0, -1) : w)),
    );
  const x = words(a);
  const y = words(b);
  if (!x.size || !y.size) return false;
  let both = 0;
  for (const w of x) if (y.has(w)) both++;
  return both / Math.min(x.size, y.size) >= 0.6;
}
