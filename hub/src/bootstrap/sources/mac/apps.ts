import path from "node:path";
import type { Job } from "../../job.js";
import { type MacEnv, requireMac } from "./env.js";

/** Apps installed on the Mac (names only), so the assistant knows which services Scott uses. */
export function appsSweep(env: MacEnv): Job<Record<string, never>> {
  return {
    id: "apps",
    label: "Apps on this Mac",
    kind: "source",
    async step(ctx) {
      requireMac(env);
      const dirs = ["/Applications", "/Applications/Utilities", path.join(env.home, "Applications")];
      const names = new Set<string>();
      for (const d of dirs) {
        try {
          for (const n of env.readdir(d)) if (n.endsWith(".app")) names.add(n.replace(/\.app$/, ""));
        } catch {
          /* folder missing */
        }
      }
      const at = ctx.now().toISOString();
      ctx.stage([...names].map((n) => ({ source: "apps", kind: "app", ref: n, at, title: n })));
      return { cursor: {}, done: names.size, total: names.size, finished: true };
    },
  };
}
