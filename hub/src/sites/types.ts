import type { SyncContext } from "../connectors/types.js";

/**
 * Something on a site that the owner has to do or should know about: an assignment, a quiz,
 * a forum announcement, new feedback. Readers return these; apply.ts turns them into tasks
 * and alerts the same way for every site.
 */
export interface FoundItem {
  /** Stable id within the site, e.g. "assign:123". Becomes the task's source_ref "<site>:<ref>". */
  ref: string;
  kind: "assignment" | "quiz" | "activity" | "announcement" | "feedback" | "resource";
  title: string;
  course: string | null;
  due_at: string | null; // ISO 8601 UTC
  url: string | null;
  /** Brief, word limit, submission rules, rubric: plain text, capped at about 6 KB. */
  details: string | null;
  /** True once Moodle says it is submitted / finished / graded. */
  done: boolean;
  /** Announcements, feedback and new resources only raise an alert; they are not tasks. */
  task: boolean;
  /** Seen for the first time only because this part of the site was never read before: no alert. */
  baseline?: boolean;
  /** Short line for the alert when this is new or changed. */
  note?: string | null;
}

export type SiteAuth = "api-token" | "oauth" | "browser-session";

/**
 * One web site the assistant reads on the owner's behalf. Read-only: a reader may only call
 * functions or open pages on its own allowlist, and never posts, submits or changes anything.
 */
export interface SiteReader {
  id: string; // "moodle"
  label: string; // "QMplus"
  auth: SiteAuth;
  origin: string;
  intervalMs: number;
  /** False when there's no usable sign-in, so the scheduler skips it. */
  connected(): boolean;
  poll(ctx: SyncContext): Promise<{ items: FoundItem[]; summary: string; complete: boolean }>;
  status(): Record<string, unknown>;
}
