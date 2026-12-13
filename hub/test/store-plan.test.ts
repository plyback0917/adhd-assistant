import { describe, expect, it } from "vitest";
import { openDb } from "../src/db.js";
import { buildPlanPrompt } from "../src/agent/plan.js";

describe("resume points and plan prompt", () => {
  it("returns the latest resume point and puts it in the plan prompt", () => {
    const store = openDb(":memory:");
    const id = store.upsertTask({ title: "ECS501: ECS essay", due_at: "2026-12-18T17:00:00.000Z", source: "moodle", source_ref: "moodle:1" });
    store.addResumePoint({ task_id: id, captured_at: "2026-12-12T10:00:00Z", app: "Word", document: "ECS essay.docx", location: "Section 2", progress: "800 / 2,000 words", context: [], summary: "drafting" });
    store.addResumePoint({ task_id: id, captured_at: "2026-12-12T15:00:00Z", app: "Word", document: "ECS essay.docx", location: "Section 3: Methodology", progress: "1,240 / 2,000 words", context: ["https://qmplus.qmul.ac.uk/mod/assign/view.php?id=1"], summary: "after the sampling paragraph" });

    const resume = store.latestResumePoint(id);
    expect(resume?.location).toBe("Section 3: Methodology");
    expect(resume?.context).toHaveLength(1);

    const prompt = buildPlanPrompt({
      now: "2026-12-13T08:00:00Z",
      timezone: "Europe/London",
      tasks: store.openTasks().map((t) => ({ ...t, resume: store.latestResumePoint(t.id) })),
      recentActivity: [],
    });
    expect(prompt).toContain("left off: Section 3: Methodology in ECS essay.docx, progress 1,240 / 2,000 words");
    expect(prompt).toContain("- none");
  });

  it("marks tasks done", () => {
    const store = openDb(":memory:");
    const id = store.upsertTask({ title: "Reply to Sam", due_at: null, source: "mac.messages", source_ref: null });
    store.setTaskStatus(id, "done");
    expect(store.openTasks()).toHaveLength(0);
  });
});
