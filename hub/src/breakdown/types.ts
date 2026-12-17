/**
 * Task breakdown: every open task becomes a short list of very small, concrete steps.
 * Designed around where ADHD gets in the way (see README "Task breakdown"):
 * starting (a 2-minute starter that needs no decision), time blindness (minutes per step,
 * a buffered total and a start-by day), working memory (one visible next step, resume points),
 * vague tasks (done-criteria and materials pulled from the brief) and energy (high/low focus steps).
 */
export type TaskType = "essay" | "lab_report" | "problem_set" | "quiz" | "reading" | "exam_revision" | "presentation" | "admin" | "appointment" | "submission" | "generic";
export type Energy = "high" | "low";

export interface Step {
  /** Stable id: "s1", split children "s4a". */
  id: string;
  /** Template key ("essay.outline"); split children "essay.outline/1". Progress is carried by key. */
  key: string;
  text: string;
  minutes: number;
  done_when: string;
  energy: Energy;
  starter: boolean;
  /** Never split (taking a timed quiz). */
  atomic?: boolean;
  materials?: string[];
  link?: string | null;
  from: "template" | "model" | "split" | "stuck";
  done_at: string | null;
  resume_point_id?: number | null;
}

export interface Facts {
  course: string | null;
  word_count: number | null;
  pages: number | null;
  questions: number | null;
  duration_min: number | null;
  format: string | null;
  submit_via: string | null;
  reference_style: string | null;
  weight_pct: number | null;
  group: boolean;
  links: string[];
}

export interface Breakdown {
  task_id: number;
  type: TaskType;
  steps: Step[];
  materials: string[];
  done_criteria: string[];
  facts: Facts;
  vague: boolean;
  source: "template" | "model";
  model_status: "none" | "pending" | "done" | "failed";
  attempts: number;
  model_at: string | null;
  requested_at: string | null;
  input_hash: string;
  content_hash: string;
  rev: number;
  stuck_count: number;
  undo: { steps: Step[]; stuck_count: number } | null;
}

export interface Estimate {
  raw_left: number;
  buffered_left: number;
  raw_total: number;
  multiplier: number;
}

export interface StartBy {
  status: "ok" | "today" | "tight" | "none" | "past";
  day: string | null;
  finish_by: string | null;
  per_day_minutes: number | null;
  label: string;
}

export interface Slot {
  now: boolean;
  starts_at: string;
  ends_at: string;
  minutes: number;
  label: string;
}

export interface BreakdownView {
  task_id: number;
  rev: number;
  type: TaskType;
  source: string;
  personalising: boolean;
  step: Step | null;
  /** 1-based position of the current step. */
  step_index: number;
  steps_done: number;
  steps_total: number;
  all_done: boolean;
  steps: Step[];
  materials: string[];
  done_criteria: string[];
  estimate: Estimate;
  start_by: StartBy;
  slot: Slot | null;
  hint?: "ask";
}
