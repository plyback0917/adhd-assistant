import type { GoogleAuth } from "./auth.js";
import type { Connector } from "../types.js";

const API = "https://www.googleapis.com/drive/v3/files";
const DAYS = 7;

interface DriveFile {
  id: string;
  name: string;
  mimeType?: string;
  webViewLink?: string;
  modifiedByMeTime?: string;
  sharedWithMeTime?: string;
  modifiedTime?: string;
  sharingUser?: { displayName?: string; emailAddress?: string };
}

/** Metadata only: what was shared with the owner and what they worked on this week. */
export function driveConnector(auth: GoogleAuth, opts: { intervalMs: number }): Connector {
  return {
    id: "google.drive",
    intervalMs: opts.intervalMs,
    enabled: () => auth.connected,
    async poll(ctx) {
      const since = new Date(ctx.now().getTime() - DAYS * 86400_000).toISOString();
      const fields =
        "files(id,name,mimeType,webViewLink,modifiedByMeTime,sharedWithMeTime,modifiedTime,sharingUser(displayName,emailAddress))";
      const queries: Array<[string, "edited" | "shared"]> = [
        [`modifiedByMeTime > '${since}' and trashed = false`, "edited"],
        [`sharedWithMe and sharedWithMeTime > '${since}' and trashed = false`, "shared"],
      ];
      let n = 0;
      for (const [q, why] of queries) {
        const u = new URL(API);
        u.search = new URLSearchParams({
          q,
          fields,
          pageSize: "25",
          orderBy: why === "edited" ? "modifiedByMeTime desc" : "sharedWithMeTime desc",
          spaces: "drive",
          includeItemsFromAllDrives: "true",
          supportsAllDrives: "true",
        }).toString();
        const page = await auth.fetchJson<{ files?: DriveFile[] }>(u);
        for (const f of page.files ?? []) {
          n++;
          const at = (why === "edited" ? f.modifiedByMeTime : f.sharedWithMeTime) ?? f.modifiedTime ?? ctx.now().toISOString();
          ctx.store.upsertItem({
            provider: "google",
            kind: "file",
            ext_id: f.id,
            title: f.name,
            sender: why === "shared" ? (f.sharingUser?.displayName ?? f.sharingUser?.emailAddress ?? null) : null,
            url: f.webViewLink ?? null,
            occurred_at: new Date(at).toISOString(),
            status: why,
            meta: { mimeType: f.mimeType },
          });
        }
      }
      return `${n} recent file(s)`;
    },
  };
}
