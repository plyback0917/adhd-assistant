import type { Store } from "../db.js";
import { linkOrCreate } from "./commitments.js";

/**
 * What the first-launch sweep (hub/src/bootstrap) learns about Scott's life, handed to memory.
 * Same shape as MemorySink in hub/src/bootstrap/sink.ts, so either can be passed where the other
 * is expected.
 */
export interface MemoryFact {
  kind: "person" | "commitment" | "course" | "deadline" | "routine" | "place" | "project" | "open_loop" | "preference";
  key: string;
  title: string;
  detail?: string;
  when?: string;
  confidence: number;
  sources: Array<{ source: string; ref: string; at: string }>;
}

export interface MemorySink {
  remember(fact: MemoryFact): Promise<void>;
}

/** Stores swept facts as memory: people/places/topics, profile lines, and commitments linked to tasks. */
export function memorySink(store: Store, now: () => Date = () => new Date()): MemorySink {
  const m = store.memory;
  return {
    async remember(f) {
      const at = f.when && !Number.isNaN(Date.parse(f.when)) ? new Date(f.when).toISOString() : (f.sources[0]?.at ?? now().toISOString());
      const ext_key = `bootstrap:${f.kind}:${f.key}`;
      const text = f.detail ? `${f.title}: ${f.detail}` : f.title;
      const origin = "bootstrap";
      switch (f.kind) {
        case "person":
        case "place":
          m.upsertEntity(f.kind, f.title, at, f.detail ?? null);
          m.addFact({ kind: "profile", text, about: f.title, at, origin, ext_key });
          return;
        case "course":
        case "project":
          m.upsertEntity("topic", f.title, at, f.detail ?? null);
          m.addFact({ kind: "fact", text: `${f.kind === "course" ? "Course" : "Project"}: ${text}`, about: f.title, at, origin, ext_key });
          return;
        case "deadline":
          m.addFact({ kind: "fact", text: `Deadline: ${text}${f.when ? ` (${f.when})` : ""}`, about: null, at, origin, ext_key });
          return;
        case "routine":
          m.addFact({ kind: "profile", text: `Routine: ${text}`, about: null, at, origin, ext_key });
          return;
        case "preference":
          m.addFact({ kind: "preference", text, about: null, at, origin, ext_key });
          return;
        case "commitment":
        case "open_loop":
          // Low-confidence guesses stay as facts; only fairly sure ones become tasks.
          if (f.confidence < 0.6) {
            m.addFact({ kind: "fact", text: `Possibly open: ${text}`, about: null, at, origin, ext_key });
            return;
          }
          linkOrCreate(
            store,
            {
              text: f.title.slice(0, 200),
              direction: f.kind === "commitment" ? "promised" : "asked",
              due_at: f.when ?? null,
              source: "bootstrap",
              evidence: f.detail?.slice(0, 400) ?? f.sources.map((s) => `${s.source}:${s.ref}`).join(", ").slice(0, 400),
              said_at: f.sources[0]?.at ?? at,
            },
            "bootstrap",
          );
          return;
      }
    },
  };
}
