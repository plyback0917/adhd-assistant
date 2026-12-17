import { execFile } from "node:child_process";
import fs from "node:fs";

/**
 * Tailscale lets the iPhone reach this Mac privately. The hub checks it and turns on
 * `tailscale serve` by itself, so connecting the phone is one tap.
 */
export type Exec = (bin: string, args: string[], timeoutMs?: number) => Promise<{ code: number; stdout: string; stderr: string }>;

export const realExec: Exec = (bin, args, timeoutMs = 15_000) =>
  new Promise((resolve) => {
    execFile(bin, args, { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      const code = err ? (typeof (err as { code?: unknown }).code === "number" ? ((err as { code: number }).code) : 1) : 0;
      resolve({ code, stdout: String(stdout ?? ""), stderr: String(stderr ?? (err ? err.message : "")) });
    });
  });

const CANDIDATES = [
  "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
  "/opt/homebrew/bin/tailscale",
  "/usr/local/bin/tailscale",
];

export type TailscaleState =
  | { state: "not_installed" }
  | { state: "signed_out"; detail: string }
  | { state: "running"; dns: string; login: string; serving: boolean };

export interface TailscaleOptions {
  exec?: Exec;
  /** Finds the binary; tests pass a fixed path. */
  bin?: () => string | null;
  port: number;
}

export class Tailscale {
  private readonly exec: Exec;
  private cached: { at: number; value: TailscaleState } | null = null;

  constructor(private readonly o: TailscaleOptions) {
    this.exec = o.exec ?? realExec;
  }

  private bin(): string | null {
    if (this.o.bin) return this.o.bin();
    return CANDIDATES.find((p) => fs.existsSync(p)) ?? null;
  }

  /** Cached for 20 s: the app polls status while you connect. */
  async status(fresh = false): Promise<TailscaleState> {
    if (!fresh && this.cached && Date.now() - this.cached.at < 20_000) return this.cached.value;
    const value = await this.read();
    this.cached = { at: Date.now(), value };
    return value;
  }

  private async read(): Promise<TailscaleState> {
    const bin = this.bin();
    if (!bin) return { state: "not_installed" };
    const r = await this.exec(bin, ["status", "--json"]);
    let s: { BackendState?: string; Self?: { DNSName?: string; UserID?: number }; User?: Record<string, { LoginName?: string }> } = {};
    try {
      s = JSON.parse(r.stdout);
    } catch {
      return { state: "signed_out", detail: "Tailscale isn't running" };
    }
    const dns = (s.Self?.DNSName ?? "").replace(/\.$/, "");
    if (s.BackendState !== "Running" || !dns) return { state: "signed_out", detail: s.BackendState ?? "Stopped" };
    const login = (s.Self?.UserID !== undefined && s.User?.[String(s.Self.UserID)]?.LoginName) || "";
    const serve = await this.exec(bin, ["serve", "status", "--json"]);
    return { state: "running", dns, login, serving: serve.code === 0 && servesPort(serve.stdout, this.o.port) };
  }

  /**
   * Shares the hub (127.0.0.1 only) over HTTPS inside your tailnet. When the tailnet hasn't turned
   * on HTTPS yet, Tailscale answers with a link to approve it, which is handed back to show.
   */
  async serve(): Promise<{ ok: true } | { ok: false; approve_url?: string; error: string }> {
    const bin = this.bin();
    if (!bin) return { ok: false, error: "Tailscale isn't installed" };
    const r = await this.exec(bin, ["serve", "--bg", "--yes", String(this.o.port)], 30_000);
    this.cached = null;
    if (r.code === 0) return { ok: true };
    const url = /(https:\/\/login\.tailscale\.com\/\S+)/.exec(`${r.stdout}\n${r.stderr}`)?.[1];
    // Older versions don't know --yes.
    if (!url && /flag provided but not defined.*yes/.test(r.stderr)) {
      const again = await this.exec(bin, ["serve", "--bg", String(this.o.port)], 30_000);
      if (again.code === 0) return { ok: true };
    }
    return { ok: false, approve_url: url, error: (r.stderr || r.stdout).trim().slice(0, 300) };
  }
}

/** True when `tailscale serve status --json` shows something proxying to the hub's port. */
export function servesPort(json: string, port: number): boolean {
  if (!json.trim()) return false;
  return new RegExp(`(127\\.0\\.0\\.1|localhost):${port}\\b`).test(json);
}
