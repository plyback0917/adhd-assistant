import { execFile } from "node:child_process";

/** Parses `pmset -g batt`: "Now drawing from 'AC Power'" / "'Battery Power'" and "87%;". */
export function parseBattery(out: string): { onBattery: boolean; percent: number | null } | null {
  if (!out.includes("drawing from")) return null;
  const pct = out.match(/(\d{1,3})%/);
  return { onBattery: /Battery Power/.test(out), percent: pct ? Number(pct[1]) : null };
}

export function readBattery(): Promise<{ onBattery: boolean; percent: number | null } | null> {
  if (process.platform !== "darwin") return Promise.resolve(null);
  return new Promise((resolve) =>
    execFile("/usr/bin/pmset", ["-g", "batt"], { timeout: 5000 }, (err, out) => resolve(err ? null : parseBattery(out))),
  );
}
