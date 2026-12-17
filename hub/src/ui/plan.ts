import type Database from "better-sqlite3";
import type { Task } from "../db.js";

export const PLAN_SCHEMA = `
CREATE TABLE IF NOT EXISTS plans (
  id INTEGER PRIMARY KEY,
  day TEXT NOT NULL,          -- local YYYY-MM-DD the plan is for
  generated_at TEXT NOT NULL,
  text TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS plans_day ON plans(day, generated_at);
`;

export interface PlanItem {
  title: string;
  first_step: string | null;
  task_id: number | null;
}

export interface StructuredPlan {
  heads_up: string[];
  today: PlanItem[];
  can_wait: string[];
}

export interface StoredPlan extends StructuredPlan {
  day: string;
  generated_at: string;
  text: string;
}

const norm = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9 ]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

/** Finds the open task a plan line is about: the longest task title contained in the line, or most shared words. */
export function matchTask(line: string, tasks: Pick<Task, "id" | "title">[]): number | null {
  const l = norm(line);
  if (!l) return null;
  let best: { id: number; score: number } | null = null;
  for (const t of tasks) {
    const title = norm(t.title);
    if (!title) continue;
    let score: number;
    if (l.includes(title)) score = 100 + title.length;
    else {
      const words = title.split(" ").filter((w) => w.length > 2);
      if (!words.length) continue;
      const hit = words.filter((w) => l.includes(w)).length;
      score = hit / words.length >= 0.6 ? (hit / words.length) * 50 : 0;
    }
    if (score > 0 && (!best || score > best.score)) best = { id: t.id, score };
  }
  return best?.id ?? null;
}

/** Turns the model's plain-text plan (HEADS UP / TODAY / CAN WAIT) into lists the app can show. */
export function parsePlan(text: string, tasks: Pick<Task, "id" | "title">[] = []): StructuredPlan {
  const out: StructuredPlan = { heads_up: [], today: [], can_wait: [] };
  let section: keyof StructuredPlan | null = null;
  for (const raw of text.split("\n")) {
    const line = raw.replace(/\*\*/g, "").trimEnd();
    const head = line.trim().replace(/:$/, "").toUpperCase();
    if (head === "HEADS UP") { section = "heads_up"; continue; }
    if (head === "TODAY") { section = "today"; continue; }
    if (head === "CAN WAIT") { section = "can_wait"; continue; }
    const t = line.trim();
    if (!t || !section) continue;
    if (section === "today") {
      const step = t.match(/^first step:\s*(.+)$/i);
      if (step) {
        const last = out.today.at(-1);
        if (last && !last.first_step) last.first_step = step[1].trim();
        continue;
      }
      const item = t.match(/^(?:\d+[.)]|[-•*])\s*(.+)$/);
      if (item) out.today.push({ title: item[1].trim(), first_step: null, task_id: matchTask(item[1], tasks) });
      else if (out.today.length) {
        // A wrapped line belongs to the item above.
        const last = out.today.at(-1)!;
        if (last.first_step) last.first_step += ` ${t}`;
        else last.title += ` ${t}`;
      }
    } else {
      const item = t.match(/^[-•*]\s*(.+)$/);
      if (item) out[section].push(item[1].trim());
      else if (out[section].length) out[section][out[section].length - 1] += ` ${t}`;
    }
  }
  return out;
}

export class PlanStore {
  constructor(private db: Database.Database) {
    db.exec(PLAN_SCHEMA);
  }

  save(day: string, text: string, at: Date): void {
    this.db.prepare(`INSERT INTO plans (day, generated_at, text) VALUES (?, ?, ?)`).run(day, at.toISOString(), text);
    // Keep two weeks of plans; they are small and useful for looking back.
    this.db.prepare(`DELETE FROM plans WHERE generated_at < ?`).run(new Date(at.getTime() - 14 * 86400_000).toISOString());
  }

  latest(day: string): { day: string; generated_at: string; text: string } | null {
    return (
      (this.db
        .prepare(`SELECT day, generated_at, text FROM plans WHERE day=? ORDER BY generated_at DESC, id DESC LIMIT 1`)
        .get(day) as { day: string; generated_at: string; text: string } | undefined) ?? null
    );
  }
}
