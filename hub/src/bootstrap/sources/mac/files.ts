import path from "node:path";
import { type Job, type SweepRecord, Unavailable } from "../../job.js";
import { FDA_NOTE, type MacEnv, isPermission, requireMac } from "./env.js";

const FOLDERS = ["Documents", "Desktop", "Downloads"];
const SKIP = /\/(node_modules|\.git|Library|\.Trash|\.cache|venv|\.venv|build|dist|DerivedData)\//;
const KEEP = /\.(pdf|docx?|pages|key|pptx?|xlsx?|numbers|csv|md|txt|rtf|tex|ipynb|py|swift|ts|js|java|c|cpp|r|m|fig|sketch|psd|ai|png|jpe?g|heic|mp4|mov|zip)$/i;

interface Cursor {
  paths?: string[];
  done?: number;
  total?: number;
  listed?: boolean;
}

/**
 * Parses plain `mdls -name A -name B f1 f2 ...` output. mdls prints every requested attribute for
 * each file in turn ("(null)" when missing), and arrays span several lines in parentheses.
 */
export function parseMdls(out: string, names: string[], files: string[]): Array<Record<string, string | null>> {
  const recs: Array<Record<string, string | null>> = [];
  let rec: Record<string, string | null> = {};
  let open: string | null = null;
  for (const line of out.split("\n")) {
    const m = line.match(/^(kMDItem\w+)\s*=\s*(.*)$/);
    if (m && !open) {
      if (m[1] in rec) {
        recs.push(rec);
        rec = {};
      }
      const v = m[2].trim();
      if (v === "(") {
        open = m[1];
        rec[open] = "";
      } else rec[m[1]] = v === "(null)" ? null : v.replace(/^"|"$/g, "");
    } else if (open) {
      if (line.trim() === ")") open = null;
      else rec[open] = `${rec[open] ?? ""}${line.trim()}`;
    }
  }
  if (Object.keys(rec).length) recs.push(rec);
  return files.map((_, i) => {
    const r = recs[i] ?? {};
    return Object.fromEntries(names.map((n) => [n, r[n] ?? null]));
  });
}

/**
 * Documents Scott opened in the last six months (Spotlight's "last used" date), from Documents,
 * Desktop and Downloads. Names, folders and dates only; file contents are never read.
 */
export function filesSweep(env: MacEnv, opts: { days?: number; max?: number } = {}): Job<Cursor> {
  const max = opts.max ?? 2000;
  return {
    id: "files",
    label: "Files you've opened on this Mac",
    kind: "source",
    async step(ctx, c, mode) {
      requireMac(env);
      const cur: Cursor = { done: 0, ...c };
      if (!cur.listed) {
        for (const f of FOLDERS) {
          try {
            env.readdir(path.join(env.home, f));
          } catch (err) {
            if (isPermission(err)) throw new Unavailable(FDA_NOTE);
          }
        }
        const days = ctx.incremental ? 14 : (opts.days ?? 180);
        const args = [...FOLDERS.flatMap((f) => ["-onlyin", path.join(env.home, f)]), `kMDItemLastUsedDate >= $time.today(-${days})`];
        const out = await env.exec("/usr/bin/mdfind", args, 120_000);
        const paths = out
          .split("\n")
          .map((s) => s.trim())
          .filter((p) => p && !SKIP.test(p) && KEEP.test(p))
          .slice(0, max);
        return { cursor: { paths, done: 0, total: paths.length, listed: true }, done: 0, total: paths.length, finished: false };
      }
      const batch = (cur.paths ?? []).slice(0, mode === "full" ? 40 : 10);
      if (!batch.length) return { cursor: {}, done: cur.done ?? 0, total: cur.total, finished: true };
      const names = ["kMDItemLastUsedDate", "kMDItemUseCount", "kMDItemContentCreationDate", "kMDItemContentModificationDate", "kMDItemWhereFroms"];
      const out = await env.exec("/usr/bin/mdls", [...names.flatMap((n) => ["-name", n]), ...batch], 60_000);
      const meta = parseMdls(out, names, batch);
      const records: SweepRecord[] = batch.map((p, i) => {
        const m = meta[i];
        const rel = path.relative(env.home, p);
        const used = m.kMDItemLastUsedDate ? new Date(m.kMDItemLastUsedDate.replace(" +0000", "Z").replace(" ", "T")) : null;
        const modified = m.kMDItemContentModificationDate ? new Date(m.kMDItemContentModificationDate.replace(" +0000", "Z").replace(" ", "T")) : null;
        const from = m.kMDItemWhereFroms?.match(/"(https?:\/\/[^"]+)"/)?.[1] ?? null;
        return {
          source: "files",
          kind: "file",
          ref: rel,
          at: (used && !isNaN(+used) ? used : modified && !isNaN(+modified) ? modified : ctx.now()).toISOString(),
          thread: path.dirname(rel),
          title: path.basename(p),
          meta: {
            ext: path.extname(p).slice(1).toLowerCase(),
            uses: m.kMDItemUseCount ? Number(m.kMDItemUseCount) : null,
            modified: modified && !isNaN(+modified) ? modified.toISOString() : null,
            created: m.kMDItemContentCreationDate ?? null,
            from_domain: from ? new URL(from).hostname.replace(/^www\./, "") : null,
          },
        };
      });
      ctx.stage(records);
      cur.paths = (cur.paths ?? []).slice(batch.length);
      cur.done = (cur.done ?? 0) + batch.length;
      return { cursor: cur, done: cur.done, total: cur.total, finished: false };
    },
  };
}
