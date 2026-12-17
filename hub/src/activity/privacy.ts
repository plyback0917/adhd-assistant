import { config } from "../config.js";

export interface PrivacyLists {
  apps: string[];
  windowWords: string[];
  domains: string[];
}

export function privacyLists(): PrivacyLists {
  return { apps: config.excludedApps, windowWords: config.excludedWindowWords, domains: config.excludedDomains };
}

/** Host name without "www.", or null when the string is not a web URL. */
export function domainOf(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    const u = new URL(url);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    return u.hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return null;
  }
}

/** URL without query string or fragment, which often hold search terms, tokens or ids. */
export function stripUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    const u = new URL(url);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    return `${u.protocol}//${u.host}${u.pathname}`;
  } catch {
    return null;
  }
}

const has = (list: string[], value: string | null | undefined) => {
  if (!value) return false;
  const v = value.toLowerCase();
  return list.some((x) => x && v.includes(x.toLowerCase()));
};

/** True for password managers, banking, private windows and anything else on the exclude lists. */
export function isExcluded(
  a: { app?: string | null; title?: string | null; url?: string | null; domain?: string | null },
  lists: PrivacyLists = privacyLists(),
): boolean {
  if (has(lists.apps, a.app)) return true;
  if (has(lists.windowWords, a.title)) return true;
  const domain = a.domain ?? domainOf(a.url);
  if (domain && lists.domains.some((d) => d && (domain === d || domain.endsWith(`.${d}`)))) return true;
  return false;
}
