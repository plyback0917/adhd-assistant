import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/**
 * The Moodle mobile-app web-service token. It's obtained once from a signed-in browser through
 * Moodle's own app-launch page and kept in a 0600 file. The private token Moodle also hands out
 * (which can log a browser in) is thrown away.
 */
export interface MoodleTokenFile {
  token: string;
  site: string;
  userid?: number;
  /** Calendar feed link built from the token (same deadlines as Calendar > Export). */
  ical_url?: string;
  obtained_at: string;
}

const PASSPORT_TTL_MS = 10 * 60_000;

export class MoodleToken {
  private passports = new Map<string, number>();

  constructor(
    private readonly site: string,
    private readonly file: string,
    private readonly now: () => number = Date.now,
  ) {}

  /** A fresh launch URL. The passport proves the token that comes back was asked for by this hub. */
  launch(): { launch_url: string; passport: string } {
    for (const [p, at] of this.passports) if (this.now() - at > PASSPORT_TTL_MS) this.passports.delete(p);
    const passport = crypto.randomBytes(12).toString("hex");
    this.passports.set(passport, this.now());
    const u = new URL("/admin/tool/mobile/launch.php", this.site);
    u.searchParams.set("service", "moodle_mobile_app");
    u.searchParams.set("passport", passport);
    u.searchParams.set("urlscheme", "moodlemobile");
    return { launch_url: u.toString(), passport };
  }

  /**
   * Checks a "moodlemobile://token=…" link against a passport this hub issued in the last
   * 10 minutes and returns the web-service token. Each passport works once.
   */
  decode(link: string): string {
    const m = /token=([A-Za-z0-9+/=_-]+)/.exec(link.trim());
    if (!m) throw new Error("That isn't a Moodle app link");
    const parts = Buffer.from(m[1].replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8").split(":::");
    if (parts.length < 2 || !/^[a-f0-9]{32}$/.test(parts[0]) || !/^[A-Za-z0-9]{16,64}$/.test(parts[1])) {
      throw new Error("The Moodle app link is malformed");
    }
    const site = this.site.replace(/\/+$/, "");
    for (const [p, at] of this.passports) {
      if (this.now() - at > PASSPORT_TTL_MS) continue;
      const sig = crypto.createHash("md5").update(site + p).digest("hex");
      const sig2 = crypto.createHash("md5").update(`${site}/${p}`).digest("hex");
      if (sig === parts[0] || sig2 === parts[0]) {
        this.passports.delete(p);
        return parts[1];
      }
    }
    throw new Error("The Moodle app link doesn't match a recent connect request; start again");
  }

  read(): MoodleTokenFile | null {
    try {
      const t = JSON.parse(fs.readFileSync(this.file, "utf8")) as MoodleTokenFile;
      return t.token && t.site === this.site ? t : null;
    } catch {
      return null;
    }
  }

  exists() {
    return this.read() !== null;
  }

  save(t: MoodleTokenFile) {
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(t, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
    fs.chmodSync(this.file, 0o600);
  }

  forget() {
    fs.rmSync(this.file, { force: true });
  }
}
