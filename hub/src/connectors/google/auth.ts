import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/**
 * Read-only scopes, all asked for in one sign-in so Scott never has to connect Google twice.
 * Nothing the assistant does through Google can send, change or delete.
 */
export const GOOGLE_SCOPES = [
  "openid",
  "email",
  "https://www.googleapis.com/auth/gmail.readonly",
  "https://www.googleapis.com/auth/calendar.readonly",
  "https://www.googleapis.com/auth/drive.metadata.readonly",
  "https://www.googleapis.com/auth/contacts.readonly",
  "https://www.googleapis.com/auth/contacts.other.readonly",
  "https://www.googleapis.com/auth/tasks.readonly",
];

const AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_URL = "https://oauth2.googleapis.com/token";

export class GoogleReauthError extends Error {
  constructor(detail: string) {
    super(`Google needs to be reconnected: ${detail}`);
  }
}

export interface GoogleAuthOptions {
  clientId: string;
  clientSecret: string;
  tokenPath: string;
  fetchImpl?: typeof fetch;
}

interface TokenFile {
  refresh_token: string;
  scope?: string;
  obtained_at: string;
}

/** Desktop-app OAuth with PKCE and a loopback redirect, refresh token kept in a 0600 file. */
export class GoogleAuth {
  private readonly fetchImpl: typeof fetch;
  private access: { token: string; expiresAt: number } | null = null;
  private pending = new Map<string, { verifier: string; redirectUri: string; at: number }>();
  /** Set when Google rejects the refresh token, so the hub can ask for a reconnect. */
  needsReauth = false;

  constructor(private readonly opts: GoogleAuthOptions) {
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  get configured() {
    return Boolean(this.opts.clientId && this.opts.clientSecret);
  }

  get connected() {
    return this.readToken() !== null && !this.needsReauth;
  }

  status(): "unconfigured" | "missing" | "reauth" | "connected" {
    if (!this.configured) return "unconfigured";
    if (this.needsReauth) return "reauth";
    return this.readToken() ? "connected" : "missing";
  }

  /**
   * Scopes Google actually granted (Google lets people untick some). Null when unknown, e.g. a
   * sign-in saved before the scope list grew, so callers should just try the API.
   */
  grantedScopes(): string[] | null {
    const t = this.readToken();
    return t?.scope ? t.scope.split(/\s+/).filter(Boolean) : null;
  }

  /** True when a saved sign-in is missing one of the scopes the hub now asks for. */
  missingScopes(): string[] {
    const g = this.grantedScopes();
    if (!g) return [];
    return GOOGLE_SCOPES.filter((s) => s.startsWith("https://") && !g.includes(s));
  }

  /** When the saved sign-in was made (null when not connected). */
  savedAt(): Date | null {
    const t = this.readToken();
    return t?.obtained_at ? new Date(t.obtained_at) : null;
  }

  /** Signs out on this Mac (deletes the saved refresh token). */
  forget() {
    fs.rmSync(this.opts.tokenPath, { force: true });
    this.access = null;
    this.needsReauth = false;
  }

  /** Builds the consent URL and remembers the PKCE verifier for this state. */
  startUrl(redirectUri: string): string {
    const state = crypto.randomBytes(16).toString("hex");
    const verifier = crypto.randomBytes(32).toString("base64url");
    const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
    const now = Date.now();
    for (const [k, v] of this.pending) if (now - v.at > 15 * 60_000) this.pending.delete(k);
    this.pending.set(state, { verifier, redirectUri, at: now });
    const u = new URL(AUTH_URL);
    u.search = new URLSearchParams({
      client_id: this.opts.clientId,
      redirect_uri: redirectUri,
      response_type: "code",
      scope: GOOGLE_SCOPES.join(" "),
      access_type: "offline",
      prompt: "consent",
      include_granted_scopes: "true",
      state,
      code_challenge: challenge,
      code_challenge_method: "S256",
    }).toString();
    return u.toString();
  }

  /** Exchanges the code from the callback for tokens and saves the refresh token. */
  async finish(state: string, code: string): Promise<void> {
    const p = this.pending.get(state);
    if (!p) throw new Error("Unknown or expired sign-in attempt. Start again.");
    this.pending.delete(state);
    const body = await this.tokenRequest({
      grant_type: "authorization_code",
      code,
      redirect_uri: p.redirectUri,
      code_verifier: p.verifier,
    });
    if (!body.refresh_token) throw new Error("Google did not return a refresh token.");
    this.writeToken({ refresh_token: body.refresh_token, scope: body.scope, obtained_at: new Date().toISOString() });
    this.access = { token: body.access_token, expiresAt: Date.now() + (body.expires_in - 60) * 1000 };
    this.needsReauth = false;
  }

  async accessToken(): Promise<string> {
    if (this.access && Date.now() < this.access.expiresAt) return this.access.token;
    const saved = this.readToken();
    if (!saved) throw new GoogleReauthError("not connected yet");
    const body = await this.tokenRequest({ grant_type: "refresh_token", refresh_token: saved.refresh_token });
    this.access = { token: body.access_token, expiresAt: Date.now() + (body.expires_in - 60) * 1000 };
    return this.access.token;
  }

  /** GET/POST a Google API and return JSON. Retries once with a fresh token on 401. */
  async fetchJson<T>(url: string | URL, init: RequestInit = {}): Promise<T> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const token = await this.accessToken();
      const res = await this.fetchImpl(url, {
        ...init,
        headers: { ...(init.headers as Record<string, string>), Authorization: `Bearer ${token}` },
      });
      if (res.status === 401 && attempt === 0) {
        this.access = null;
        continue;
      }
      if (!res.ok) {
        const err = new Error(`Google API ${res.status} for ${new URL(url).pathname}: ${(await res.text()).slice(0, 300)}`);
        (err as Error & { status?: number }).status = res.status;
        throw err;
      }
      return (await res.json()) as T;
    }
    throw new Error("unreachable");
  }

  private async tokenRequest(params: Record<string, string>) {
    const res = await this.fetchImpl(TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: this.opts.clientId, client_secret: this.opts.clientSecret, ...params }),
    });
    const body = (await res.json().catch(() => ({}))) as {
      access_token: string;
      expires_in: number;
      refresh_token?: string;
      scope?: string;
      error?: string;
      error_description?: string;
    };
    if (!res.ok) {
      if (body.error === "invalid_grant") {
        this.needsReauth = true;
        this.access = null;
        throw new GoogleReauthError(body.error_description ?? "invalid_grant");
      }
      throw new Error(`Google token request failed: ${res.status} ${body.error ?? ""}`);
    }
    return body;
  }

  private readToken(): TokenFile | null {
    try {
      const t = JSON.parse(fs.readFileSync(this.opts.tokenPath, "utf8")) as TokenFile;
      return t.refresh_token ? t : null;
    } catch {
      return null;
    }
  }

  private writeToken(t: TokenFile) {
    fs.mkdirSync(path.dirname(this.opts.tokenPath), { recursive: true });
    const tmp = `${this.opts.tokenPath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(t, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.opts.tokenPath);
    fs.chmodSync(this.opts.tokenPath, 0o600);
  }
}
