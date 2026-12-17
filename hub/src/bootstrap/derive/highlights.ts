import type Database from "better-sqlite3";

/** A few plain sentences for the "Getting to know you" card. No model involved. */
export function highlights(db: Database.Database, now: Date): string[] {
  const out: string[] = [];
  const top = (kind: string, n: number, order = "confidence DESC") =>
    db.prepare(`SELECT title, attrs, at FROM profile_entities WHERE kind=? AND status='active' ORDER BY ${order} LIMIT ?`).all(kind, n) as Array<{
      title: string;
      attrs: string;
      at: string | null;
    }>;
  const count = (kind: string) => (db.prepare(`SELECT COUNT(*) n FROM profile_entities WHERE kind=? AND status='active'`).get(kind) as { n: number }).n;

  const people = top("person", 3, "json_extract(attrs,'$.score') DESC");
  if (people.length) out.push(`You're most in touch with ${list(people.map((p) => p.title))}.`);
  const deadlines = db
    .prepare(`SELECT title, at FROM profile_entities WHERE kind='deadline' AND status='active' AND at >= ? ORDER BY at LIMIT 1`)
    .get(now.toISOString()) as { title: string; at: string } | undefined;
  const nDeadlines = count("deadline");
  if (deadlines) out.push(`${nDeadlines} deadline${nDeadlines === 1 ? "" : "s"} ahead; the next is "${deadlines.title}" on ${deadlines.at.slice(0, 10)}.`);
  const courses = top("course", 6);
  if (courses.length) out.push(`You're taking ${list(courses.map((c) => c.title))}.`);
  const loops = count("open_loop");
  if (loops) out.push(`${loops} message${loops === 1 ? "" : "s"} or document${loops === 1 ? "" : "s"} look like they're waiting on you.`);
  const sleep = db.prepare(`SELECT title FROM profile_entities WHERE kind='routine' AND key='sleep'`).get() as { title: string } | undefined;
  if (sleep) out.push(`${sleep.title}.`);
  const projects = top("project", 3);
  if (projects.length) out.push(`Ongoing: ${list(projects.map((p) => p.title))}.`);
  const svc = count("service");
  if (svc) out.push(`Found ${svc} apps and services you use.`);
  return out.slice(0, 8);
}

function list(xs: string[]) {
  if (xs.length <= 1) return xs.join("");
  return `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`;
}
