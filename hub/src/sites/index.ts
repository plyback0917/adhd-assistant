import type { Connector } from "../connectors/types.js";
import { applyFound, type ApplyHooks } from "./apply.js";
import type { SiteReader } from "./types.js";

export type { FoundItem, SiteReader } from "./types.js";

/** Keeps only the sites on the allowlist (SITES_ALLOWED, default "moodle"). */
export function allowedReaders(readers: SiteReader[], allowed: string[]) {
  return readers.filter((r) => allowed.includes(r.id));
}

/** Runs a site reader on the shared scheduler: poll, then turn what it found into tasks and alerts. */
export function siteConnector(reader: SiteReader, hooks: ApplyHooks = {}): Connector {
  return {
    id: `site.${reader.id}`,
    intervalMs: reader.intervalMs,
    enabled: () => reader.connected(),
    async poll(ctx) {
      const { items, summary, complete } = await reader.poll(ctx);
      const r = applyFound(ctx, reader.id, reader.label, items, hooks);
      if (complete) ctx.store.setState(`${reader.id}:primed`, "1");
      return `${summary}; ${r.created} new, ${r.changed} changed, ${r.closed} ticked off`;
    },
  };
}
