import { friendlyTime } from "../agent/plan.js";
import type { Store } from "../db.js";
import { dayBounds, dayIn } from "../tz.js";

/** Everything about one local day: memory bubbles, promises, people and places. */
export function dayMemory(store: Store, day: string, tz: string) {
  const [from, to] = dayBounds(day, tz);
  const episodes = store.memory.episodes({ from, to, limit: 200 }).reverse();
  const people = new Map<string, number>();
  const places = new Map<string, number>();
  const withEntities = episodes.map((e) => {
    const ents = store.memory.entitiesFor(e.id);
    for (const x of ents) {
      if (x.kind === "person") people.set(x.name, (people.get(x.name) ?? 0) + 1);
      if (x.kind === "place") places.set(x.name, (places.get(x.name) ?? 0) + 1);
    }
    return {
      ...e,
      stats: JSON.parse(e.stats),
      people: ents.filter((x) => x.kind === "person").map((x) => x.name),
      topics: ents.filter((x) => x.kind === "topic").map((x) => x.name),
      facts: store.memory.factsFor(e.id),
    };
  });
  return {
    date: day,
    timezone: tz,
    episodes: withEntities,
    commitments: store.memory.commitments({ status: "all", from, to }),
    people: [...people.keys()],
    places: [...places.keys()],
  };
}

/** A portable copy of the memory, readable by people (markdown) or programs (JSON). */
export function exportJson(store: Store, from?: string, to?: string) {
  const eps = store.memory.episodes({ from, to, limit: 100000 }).reverse();
  return {
    exported_at: new Date().toISOString(),
    format: "adhd-assistant-memory/1",
    profile: store.memory.profile().map((f) => ({ kind: f.kind, text: f.text, about: f.about })),
    episodes: eps.map((e) => ({
      id: `E${e.id}`,
      started_at: e.started_at,
      ended_at: e.ended_at,
      title: e.title,
      summary: e.summary,
      place: e.place,
      left_off: e.left_off,
      importance: e.importance,
      pinned: Boolean(e.pinned),
      status: e.status,
      entities: store.memory.entitiesFor(e.id).map((x) => ({ kind: x.kind, name: x.name })),
      facts: store.memory.factsFor(e.id).map((f) => ({ kind: f.kind, text: f.text, about: f.about })),
    })),
    commitments: store.memory.commitments({ status: "all", from, to, limit: 100000 }).map((c) => ({
      id: `C${c.id}`,
      text: c.text,
      direction: c.direction,
      who: c.who,
      due_at: c.due_at,
      status: c.status,
      said_at: c.said_at,
    })),
    entities: store.memory.entities({ limit: 100000 }).map((x) => ({ kind: x.kind, name: x.name, first_seen: x.first_seen, last_seen: x.last_seen, mentions: x.mentions })),
  };
}

export function exportMarkdown(store: Store, tz: string, from?: string, to?: string): string {
  const j = exportJson(store, from, to);
  const out: string[] = ["# My memory", "", `Exported ${friendlyTime(j.exported_at, tz)}.`, ""];
  if (j.profile.length) {
    out.push("## About me", "", ...j.profile.map((p) => `- ${p.text}`), "");
  }
  const open = j.commitments.filter((c) => c.status === "open");
  if (open.length) {
    out.push("## Open commitments", "", ...open.map((c) => `- ${c.text}${c.who ? ` (${c.who})` : ""}${c.due_at ? `, due ${friendlyTime(c.due_at, tz)}` : ""}`), "");
  }
  let day = "";
  for (const e of j.episodes) {
    const d = dayIn(new Date(e.started_at), tz);
    if (d !== day) {
      day = d;
      out.push(`## ${d}`, "");
    }
    const people = e.entities.filter((x) => x.kind === "person").map((x) => x.name);
    out.push(`### ${friendlyTime(e.started_at, tz).split(", ").pop()} ${e.title}`, "", e.summary);
    if (people.length) out.push(`People: ${people.join(", ")}.`);
    if (e.left_off) out.push(`Left off: ${e.left_off}.`);
    for (const f of e.facts) out.push(`- ${f.text}`);
    out.push("");
  }
  return out.join("\n");
}

/**
 * A compact block to paste into (or hand to) any AI app: who Scott is, the last few days,
 * and open commitments.
 */
export function contextBlock(store: Store, now: Date, tz: string, maxChars = 4000): string {
  const out: string[] = [];
  const profile = store.memory.profile();
  if (profile.length) out.push("About me:", ...profile.slice(0, 20).map((f) => `- ${f.text}`), "");
  const open = store.memory.commitments({ status: "open", limit: 15 });
  if (open.length) out.push("Things I've said I'd do:", ...open.map((c) => `- ${c.text}${c.due_at ? ` (due ${friendlyTime(c.due_at, tz)})` : ""}`), "");
  const people = store.memory.entities({ kind: "person", limit: 15 });
  if (people.length) out.push(`People I've dealt with lately: ${people.map((p) => p.name).join(", ")}`, "");
  const since = new Date(now.getTime() - 3 * 86400_000).toISOString();
  const eps = store.memory
    .episodes({ from: since, limit: 200 })
    .filter((e) => e.importance >= 0.4 || e.kind === "note")
    .slice(0, 25)
    .reverse();
  if (eps.length) out.push("Last few days:", ...eps.map((e) => `- ${friendlyTime(e.started_at, tz)}: ${e.title}. ${e.summary}`.slice(0, 240)));
  const text = out.join("\n").trim();
  return text.length > maxChars ? `${text.slice(0, maxChars - 1)}…` : text || "No memories yet.";
}
