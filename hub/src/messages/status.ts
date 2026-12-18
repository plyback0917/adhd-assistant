import path from "node:path";
import type { Store } from "../db.js";
import type { MacEnv } from "../bootstrap/sources/mac/env.js";
import type { SetupItem } from "../setup/routes.js";
import { PANES } from "../setup/permissions.js";
import type { ChatReader } from "./readers.js";

type Access = "ok" | "missing" | "no_permission";

function access(env: MacEnv, file: string): Access {
  try {
    if (env.exists(file)) {
      env.stat(file);
      return "ok";
    }
    env.readdir(path.dirname(file));
    return "missing";
  } catch (err) {
    const code = (err as { code?: string }).code;
    return code === "EPERM" || code === "EACCES" ? "no_permission" : "missing";
  }
}

/** One Connections row per chat app: nothing to sign in to, it reads the app already on this Mac. */
export function chatSetupItems(store: Store, env: MacEnv, readers: ChatReader[], enabled: (r: ChatReader) => boolean): SetupItem[] {
  if (env.platform !== "darwin") return [];
  return readers.map((r) => {
    const a = access(env, r.file());
    const id = `chat.${r.source}`;
    const read = store.getState(`mac.${r.source}.cursor`) !== null;
    const base = { id, group: "account" as const, label: r.label, mac_only: true, optional: true };
    if (!enabled(r)) return { ...base, state: "unavailable" as const, detail: "Turned off.", action: null };
    if (a === "no_permission") {
      return {
        ...base,
        state: "needs_action" as const,
        detail: `Needs Full Disk Access to read ${r.label} on this Mac. Turn on node in the list.`,
        action: { label: "Open Settings", kind: "native" as const, native: "openSettings" as const, pane: PANES.fulldisk },
      };
    }
    if (a === "missing") {
      return {
        ...base,
        state: "unavailable" as const,
        detail: r.source === "whatsapp" ? "Install WhatsApp for Mac and link it to your phone once; the assistant reads it from there." : `${r.label} isn't set up on this Mac.`,
        action: null,
      };
    }
    return {
      ...base,
      state: "connected" as const,
      detail: read
        ? `Reads new ${r.label} chats every few minutes for requests, promises and plans. Never sends; message text isn't kept.`
        : `Starting: reads the last two weeks of ${r.label} once, then only new messages.`,
      action: null,
    };
  });
}
