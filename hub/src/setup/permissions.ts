import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * What macOS lets the assistant see. Each permission belongs to a different program:
 *  - Accessibility: the menu-bar app (it reports its own state to the hub);
 *  - Full Disk Access: the hub's `node` (it reads Messages, Notes, Safari history);
 *  - Screen Recording and Microphone: Screenpipe, which records the screen and speech.
 */
export type PermState = "on" | "off" | "unknown";

export interface PermissionDeps {
  home?: string;
  fetchImpl?: typeof fetch;
  screenpipeUrl?: string;
}

/** Full Disk Access for this process: try opening files macOS protects. */
export function fullDiskAccess(home = os.homedir()): PermState {
  const probes = ["Library/Safari/History.db", "Library/Messages/chat.db", "Library/Group Containers/group.com.apple.notes/NoteStore.sqlite"];
  for (const p of probes) {
    try {
      const fd = fs.openSync(path.join(home, p), "r");
      fs.closeSync(fd);
      return "on";
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "EPERM" || code === "EACCES") return "off";
    }
  }
  return "unknown";
}

/** Screenpipe's own health: whether frames (screen) and audio (mic) are coming in. */
export async function screenpipeHealth(d: PermissionDeps = {}): Promise<{ running: boolean; screen: PermState; mic: PermState }> {
  const f = d.fetchImpl ?? fetch;
  try {
    const res = await f(`${d.screenpipeUrl ?? "http://127.0.0.1:3030"}/health`, { signal: AbortSignal.timeout(2000) });
    if (!res.ok) return { running: false, screen: "unknown", mic: "unknown" };
    const h = (await res.json()) as { frame_status?: string; audio_status?: string };
    const st = (s?: string): PermState => (!s ? "unknown" : /^(ok|healthy)$/i.test(s) ? "on" : /disabled|not_started/i.test(s) ? "unknown" : "off");
    return { running: true, screen: st(h.frame_status), mic: st(h.audio_status) };
  } catch {
    return { running: false, screen: "unknown", mic: "unknown" };
  }
}

/** System Settings panes the Mac app may open (a fixed list; the page can't open anything else). */
export const PANES = {
  accessibility: "Privacy_Accessibility",
  fulldisk: "Privacy_AllFiles",
  screen: "Privacy_ScreenCapture",
  microphone: "Privacy_Microphone",
} as const;
