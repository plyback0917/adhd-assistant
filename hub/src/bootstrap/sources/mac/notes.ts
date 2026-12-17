import path from "node:path";
import { type Job, Unavailable } from "../../job.js";
import { appleTime } from "./imessage.js";
import { type MacEnv, columns, openCopy, requireMac } from "./env.js";

/**
 * Apple Notes titles and when they were last edited (projects, lists, plans). Note bodies are
 * never read, and locked or deleted notes are skipped.
 */
export function notesSweep(env: MacEnv): Job<{ done?: number }> {
  return {
    id: "notes",
    label: "Apple Notes (titles only)",
    kind: "source",
    async step(ctx) {
      requireMac(env);
      const file = path.join(env.home, "Library/Group Containers/group.com.apple.notes/NoteStore.sqlite");
      const { db, close } = openCopy(env, file, "Notes isn't set up on this Mac");
      try {
        const cols = columns(db, "ZICCLOUDSYNCINGOBJECT");
        if (!cols.length) throw new Unavailable("Unknown Notes format");
        const pick = (...names: string[]) => names.find((n) => cols.includes(n));
        const title = pick("ZTITLE1", "ZTITLE");
        const modified = pick("ZMODIFICATIONDATE1", "ZMODIFICATIONDATE");
        const created = pick("ZCREATIONDATE3", "ZCREATIONDATE1", "ZCREATIONDATE");
        const folder = pick("ZFOLDER");
        const locked = pick("ZISPASSWORDPROTECTED");
        const deleted = pick("ZMARKEDFORDELETION");
        if (!title || !modified) throw new Unavailable("Unknown Notes format");
        const rows = db
          .prepare(
            `SELECT n.Z_PK id, n.${title} title, n.${modified} modified, ${created ? `n.${created}` : "NULL"} created,
                    ${folder ? `(SELECT f.ZTITLE2 FROM ZICCLOUDSYNCINGOBJECT f WHERE f.Z_PK = n.${folder})` : "NULL"} folder
             FROM ZICCLOUDSYNCINGOBJECT n
             WHERE n.${title} IS NOT NULL ${locked ? `AND COALESCE(n.${locked},0)=0` : ""} ${deleted ? `AND COALESCE(n.${deleted},0)=0` : ""}
             ORDER BY n.${modified} DESC LIMIT 2000`,
          )
          .all() as Array<{ id: number; title: string; modified: number; created: number | null; folder: string | null }>;
        ctx.stage(
          rows
            .filter((r) => r.folder !== "Recently Deleted")
            .map((r) => ({
              source: "notes",
              kind: "note",
              ref: String(r.id),
              at: appleTime(r.modified).toISOString(),
              title: r.title,
              thread: r.folder,
              meta: { created: r.created ? appleTime(r.created).toISOString() : null, folder: r.folder },
            })),
        );
        return { cursor: {}, done: rows.length, total: rows.length, finished: true };
      } catch (err) {
        if (/no such table|no such column/i.test(String((err as Error).message))) throw new Unavailable("Unknown Notes format");
        throw err;
      } finally {
        close();
      }
    },
  };
}
