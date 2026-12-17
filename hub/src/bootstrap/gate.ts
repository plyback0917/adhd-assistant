/**
 * Decides how hard the sweep may work right now. The Mac is a 16 GB Air that also runs the local
 * model, so the sweep goes fast only when Scott isn't using it (idle, locked, asleep) or it is
 * plugged in and quiet, crawls while he works, and stops on low battery or when paused.
 */
export type GateMode = "full" | "light" | "paused";

export interface GateInput {
  userPaused: boolean;
  capturePaused: boolean;
  onBattery: boolean | null; // null = unknown
  percent: number | null;
  /** What the Mac was doing in its latest span, and how long ago that span ended. */
  sessionKind: string | null;
  sessionEndedAgoS: number | null;
  load1: number;
  cores: number;
}

export interface GateDecision {
  mode: GateMode;
  reason: string | null; // shown on the progress card
  model: boolean; // may the local model run now
}

export function decide(g: GateInput): GateDecision {
  if (g.userPaused) return { mode: "paused", reason: "Paused", model: false };
  if (g.capturePaused) return { mode: "paused", reason: "Paused while recording is paused", model: false };
  if (g.onBattery && g.percent !== null && g.percent < 30) {
    return { mode: "paused", reason: "Waiting for the charger (battery low)", model: false };
  }
  const recent = g.sessionEndedAgoS !== null && g.sessionEndedAgoS < 180;
  const active = recent && g.sessionKind === "active";
  const away = recent && (g.sessionKind === "idle" || g.sessionKind === "locked" || g.sessionKind === "asleep");
  const busy = g.load1 > 0.6 * g.cores;
  if (active && busy) return { mode: "paused", reason: "Waiting while the Mac is busy", model: false };
  const plugged = g.onBattery === false;
  const batteryOk = plugged || (g.percent !== null && g.percent >= 50);
  if (!busy && (away || (plugged && !active))) return { mode: "full", reason: null, model: batteryOk };
  return {
    mode: "light",
    reason: active ? "Going slowly while you use the Mac" : g.onBattery ? "Going slowly on battery" : null,
    model: false,
  };
}
