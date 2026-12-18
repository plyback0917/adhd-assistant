import crypto from "node:crypto";
import type { SyncContext } from "../connectors/types.js";
import type { FoundItem } from "./types.js";
import { htmlToText } from "./text.js";
import { similarTitle } from "./moodle/reader.js";
import { closeWithEvidence } from "../completion/store.js";

export interface ApplyHooks {
  /** Called when a task is new or its title, due date or details changed (e.g. to break it down). */
  onTaskChanged?: (taskId: number) => void;
}

interface Seen {
  hash: string;
  due: string | null;
  autoDone?: boolean;
}

/**
 * Turns what a site reader found into tasks and alerts, the same way for every site.
 * Writes only when something changed. Alerts stay silent on the very first poll, so connecting
 * a site doesn't pop up fifty notifications for things that were already there.
 */
export function applyFound(ctx: SyncContext, site: string, label: string, items: FoundItem[], hooks: ApplyHooks = {}) {
  const { store, alerts } = ctx;
  const primed = store.getState(`${site}:primed`) === "1";
  // Before the first full poll, everything found was already there: file it as seen, so the
  // menu doesn't fill with hundreds of old announcements and materials.
  const raise = (a: Parameters<typeof alerts.raise>[0], baseline = false) => {
    const quiet = !primed || baseline;
    const id = alerts.raise({ ...a, silent: quiet });
    if (id !== null && quiet) store.markAlertSeen(id);
  };
  let created = 0;
  let changed = 0;
  let closed = 0;
  for (const raw0 of items) {
    // Moodle names can carry HTML entities ("R&amp;D").
    const it = { ...raw0, title: htmlToText(raw0.title), course: raw0.course ? htmlToText(raw0.course) : null };
    const ref = `${site}:${it.ref}`;
    if (!it.task) {
      raise({
        kind: it.kind === "announcement" ? "announcement" : it.kind === "resource" ? "resource" : "feedback",
        severity: "normal",
        title: it.title,
        body: it.note ?? it.details?.slice(0, 200) ?? null,
        url: it.url,
        dedupe_key: ref,
      }, it.baseline);
      continue;
    }
    const title = it.course ? `${it.course}: ${it.title}` : it.title;
    const hash = crypto.createHash("sha1").update(JSON.stringify([title, it.due_at, it.details, it.url])).digest("hex");
    const raw = store.getState(`${site}:inst:${it.ref}`);
    const seen = raw ? (JSON.parse(raw) as Seen) : null;
    let task = store.taskByRef(ref);
    if (!task || !seen || seen.hash !== hash) {
      const id = store.upsertTask({ title, due_at: it.due_at, source: site, source_ref: ref, url: it.url, details: it.details });
      task = store.getTask(id)!;
      if (!seen) {
        created++;
        if (!it.done && (!it.due_at || Date.parse(it.due_at) > ctx.now().getTime())) {
          raise({
            kind: "deadline",
            severity: "normal",
            title: `New on ${label}: ${title}`,
            body: it.due_at ? `Due ${it.due_at.slice(0, 16).replace("T", " ")} UTC` : null,
            url: it.url,
            dedupe_key: `${ref}:new`,
              });
        }
      } else {
        changed++;
        if (seen.due !== it.due_at && it.due_at) {
          raise({
            kind: "deadline",
            severity: "high",
            title: `Deadline moved: ${title}`,
            body: `Now due ${it.due_at.slice(0, 16).replace("T", " ")} UTC${seen.due ? ` (was ${seen.due.slice(0, 16).replace("T", " ")})` : ""}`,
            url: it.url,
            dedupe_key: `${ref}:due:${it.due_at}`,
              });
        }
      }
      if (!it.done && task.status === "open") hooks.onTaskChanged?.(task.id);
    }
    // Submitted or finished on the site: tick it off. A task the owner closed is never reopened;
    // one the assistant closed reopens only if the site says it needs doing again.
    let autoDone = seen?.autoDone ?? false;
    if (it.done && task.status === "open") {
      const proof = { source: site, kind: "submitted" as const, quote: `${label} shows "${it.title}" as submitted or finished`, url: it.url, ref: ref, confidence: 1 };
      if (closeWithEvidence(store, { task_id: task.id, ...proof }, ctx.now())) {
        autoDone = true;
        closed++;
      }
    } else if (!it.done && autoDone && task.status === "done") {
      store.setTaskStatus(task.id, "open");
      autoDone = false;
    }
    // The same work picked up elsewhere (screen, mail): once the site says it's submitted, close
    // those copies too. Only tasks the assistant made itself, never ones Scott typed in.
    if (it.done && it.kind !== "feedback") {
      const others = store.db
        .prepare(`SELECT id, title FROM tasks WHERE status='open' AND source NOT IN (?, 'manual') AND id != ?`)
        .all(site, task.id) as Array<{ id: number; title: string }>;
      for (const o of others) {
        if (!similarTitle(o.title, it.title) || !sameCourse(o.title, it.course)) continue;
        const proof = { source: site, kind: "submitted" as const, quote: `${label} shows "${it.title}" as submitted`, url: it.url, ref, confidence: 0.9 };
        if (closeWithEvidence(store, { task_id: o.id, ...proof }, ctx.now())) closed++;
      }
    }
    store.setState(`${site}:inst:${it.ref}`, JSON.stringify({ hash, due: it.due_at, autoDone } satisfies Seen));
  }
  return { created, changed, closed };
}

/** If the other title names a course code (e.g. ECS533U), it must be this item's course. */
function sameCourse(title: string, course: string | null): boolean {
  const codes = title.match(/\b[A-Z]{3}\d{3}[A-Z]?\b/g);
  if (!codes || !course) return true;
  return codes.some((c) => course.toUpperCase().includes(c));
}
