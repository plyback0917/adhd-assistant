/**
 * What the hidden browser may load. Pure functions, so every rule is tested without Chrome.
 *
 * Read-only means more than "no POST": a plain link can itself be an action (unsubscribe,
 * "confirm attendance", accept an invite, a one-time sign-in link). So the browser only visits
 * sites Scott signed into on purpose, never follows a link that looks like an action, and stops
 * the moment a site sends it to a sign-in page.
 */

export interface SiteRule {
  id: string;
  /** Host names the site owns (subdomains included). */
  hosts: string[];
  /** Sign-in hosts it sends you to when signed out (SSO). Reaching one means "sign in again". */
  loginHosts: string[];
}

/** Single sign-on and account hosts: landing on one while reading means the session ended. */
export const KNOWN_LOGIN_HOSTS = [
  "login.microsoftonline.com",
  "login.live.com",
  "accounts.google.com",
  "idp.qmul.ac.uk",
  "login.qmul.ac.uk",
  "sso.qmul.ac.uk",
  "shibboleth.qmul.ac.uk",
  "wayf.ukfederation.org.uk",
];
const LOGIN_PATH = /\/(login|signin|sign-in|sso|saml2?|oauth2?|auth(orize)?|cas\/login|idp\/profile)(\/|\.|\?|$)/i;

/** Links that may do something just by being opened. */
const RISKY = /(log-?out|sign-?out|delete|remove|unsubscribe|opt-?out|confirm|verify|accept|decline|rsvp|approve|reject|pay(ments?)?\b|checkout|cart|purchase|subscribe|enrol|enroll|register|vote|cancel|token=|key=|sesskey=|action=|do=)/i;

/** Sites never read this way: their data comes through their own read-only APIs, or they block automation. */
const NEVER = [/(^|\.)google\.com$/, /(^|\.)gmail\.com$/, /(^|\.)googleusercontent\.com$/, /(^|\.)whatsapp\.(com|net)$/, /(^|\.)apple\.com$/, /(^|\.)icloud\.com$/];

const BANKING = /\b(bank|banking|paypal|monzo|revolut|starling|barclays|hsbc|natwest|lloyds|santander|nationwide|halifax|wise\.com|stripe|klarna)\b/i;

export function hostOf(url: string): string | null {
  try {
    const u = new URL(url);
    return u.protocol === "https:" || u.protocol === "http:" ? u.hostname.toLowerCase() : null;
  } catch {
    return null;
  }
}

export const hostIn = (host: string, list: string[]) => list.some((h) => host === h || host.endsWith(`.${h}`));

/** Link shorteners and mail click-trackers: they only redirect, so they're never a site to sign into. */
const TRACKERS = /(^|\.)(c\.gle|goo\.gl|bit\.ly|t\.co|tinyurl\.com|ow\.ly|buff\.ly|lnkd\.in|rebrand\.ly|mailchi\.mp|list-manage\.com|sendgrid\.net|mailgun\.[a-z.]+|mandrillapp\.com|sparkpostmail\.com|hubspotlinks\.com|hs-sites\.com|exacttarget\.com|rs6\.net|cmail\d*\.com|createsend\d*\.com|awstrack\.me|clicks?\.[a-z0-9-]+\.[a-z.]+|links?\.[a-z0-9-]+\.[a-z.]+|email\.[a-z0-9-]+\.[a-z.]+|e\.[a-z0-9-]+\.[a-z.]+|track\.[a-z0-9-]+\.[a-z.]+)$/;
export function isTracker(host: string): boolean {
  return TRACKERS.test(host) || /^(mailgun|em\d*|url\d*|click|links?|track(ing)?)\./.test(host);
}

export function neverRead(host: string): boolean {
  return NEVER.some((r) => r.test(host)) || BANKING.test(host);
}

export function isRiskyUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return RISKY.test(u.pathname) || RISKY.test(u.search);
  } catch {
    return true;
  }
}

export function isLoginUrl(url: string, site: SiteRule): boolean {
  const host = hostOf(url);
  if (!host) return false;
  if (hostIn(host, site.loginHosts) || KNOWN_LOGIN_HOSTS.includes(host)) return true;
  try {
    return hostIn(host, site.hosts) && LOGIN_PATH.test(new URL(url).pathname);
  } catch {
    return false;
  }
}

/** May this page be opened at all (before the browser starts)? */
export function mayOpen(url: string, site: SiteRule): { ok: true } | { ok: false; why: string } {
  const host = hostOf(url);
  if (!host) return { ok: false, why: "not a web page" };
  if (neverRead(host)) return { ok: false, why: "never read in the background" };
  if (!hostIn(host, site.hosts)) return { ok: false, why: "not on a site you signed into" };
  if (isRiskyUrl(url)) return { ok: false, why: "the link looks like it does something" };
  return { ok: true };
}

export interface RequestInfo {
  method: string;
  url: string;
  resourceType: string;
  isNavigation: boolean;
  mainFrame: boolean;
}

/**
 * For every request while reading: continue, abort, or stop because the site wants a sign-in.
 * Sub-resources (scripts, styles, data) may come from anywhere, but only by GET; the page itself
 * may only move within the site.
 */
export function decide(r: RequestInfo, site: SiteRule): "continue" | "abort" | "login" {
  const method = r.method.toUpperCase();
  if (method !== "GET" && method !== "HEAD" && method !== "OPTIONS") return "abort";
  if (r.resourceType === "image" || r.resourceType === "media" || r.resourceType === "font") return "abort";
  if (r.isNavigation && r.mainFrame) {
    // Sent to a sign-in host (SSO): the session ended. Then action links (sign out,
    // unsubscribe) are refused, even on a sign-in path of the site itself.
    const h = hostOf(r.url);
    if (h && (hostIn(h, site.loginHosts) || KNOWN_LOGIN_HOSTS.includes(h))) return "login";
    if (isRiskyUrl(r.url)) return "abort";
    if (isLoginUrl(r.url, site)) return "login";
    const host = hostOf(r.url);
    if (!host || !hostIn(host, site.hosts)) return "abort";
  } else if (r.isNavigation) {
    // Frames inside the page: same rules for actions, any host (embedded viewers).
    if (isRiskyUrl(r.url)) return "abort";
  }
  return "continue";
}

/** Text that says the page is a sign-in form, not the content. */
export function looksSignedOut(text: string): boolean {
  const t = text.slice(0, 1500).toLowerCase();
  return /(sign in|log in|login)\b/.test(t) && /(password|username|email address|student id)/.test(t) && t.length < 1500;
}
