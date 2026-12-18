/**
 * Cheap rules that decide which mail is worth the local model's time, and which mail is
 * urgent enough to alert on immediately. A laptop model manages a few calls a minute, so
 * most mail never reaches it.
 */

export type Verdict = "skip" | "triage" | "urgent";
export type UrgentRule = "travel" | "security" | "money" | "expiry" | "deadline";

export interface MailFacts {
  from: string; // "Name <addr@domain>"
  to: string[]; // addresses
  subject: string;
  snippet: string;
  labels: string[]; // Gmail label ids: INBOX, UNREAD, IMPORTANT, CATEGORY_PROMOTIONS, ...
  listUnsubscribe: boolean;
  precedenceBulk: boolean;
  /** True when the owner has written in this thread before. */
  ownerInThread?: boolean;
}

export interface PrefilterResult {
  verdict: Verdict;
  rule: UrgentRule | "university" | "promo" | "newsletter" | null;
}

const RULES: Array<{ rule: UrgentRule; test: (s: string) => boolean }> = [
  {
    rule: "travel",
    test: (s) =>
      (/\b(flight|itinerary|booking|reservation|boarding|check-?in|departure|gate|e-?ticket)\b/i.test(s) ||
        /(항공|탑승|예약|출발|항공편)/.test(s)) &&
      /(chang|cancel|delay|reschedul|updat|new time|moved|disrupt|변경|취소|지연)/i.test(s),
  },
  {
    rule: "security",
    test: (s) =>
      /(security (alert|incident|notice|notification)|new sign-?in|sign-?in attempt|suspicious|unauthori[sz]ed|data breach|breach notification|password (was )?(changed|reset)|unusual activity|compromised|보안 알림|새 로그인)/i.test(
        s,
      ),
  },
  {
    rule: "money",
    test: (s) =>
      /(payment (failed|declined|unsuccessful)|card (was )?declined|overdue|final (notice|reminder)|past due|unpaid|arrears|direct debit (failed|returned)|insufficient funds)/i.test(
        s,
      ),
  },
  {
    rule: "expiry",
    test: (s) =>
      /(\bexpir(es|ing|ed|y|ation)\b|will be (deleted|archived|closed|suspended|deactivated)|subscription (ends|ending|will end)|renew(al)? (by|before)|만료)/i.test(
        s,
      ),
  },
  {
    rule: "deadline",
    test: (s) => /(\bdeadline\b|due (today|tomorrow|by)|last (day|chance) to|action required|response required|마감)/i.test(s),
  },
];

/** Rules that still count inside Promotions/Social, checked against the subject only. */
const PROMO_SAFE: UrgentRule[] = ["travel", "security"];

function domainOf(addr: string): string {
  const m = addr.match(/@([^>\s]+)/);
  return (m?.[1] ?? "").toLowerCase();
}

export function matchUrgent(text: string, allowed?: UrgentRule[]): UrgentRule | null {
  for (const r of RULES) {
    if (allowed && !allowed.includes(r.rule)) continue;
    if (r.test(text)) return r.rule;
  }
  return null;
}

export function prefilterMail(m: MailFacts, ownerEmail: string, universityDomains: string[]): PrefilterResult {
  const labels = new Set(m.labels);
  const isPromo = labels.has("CATEGORY_PROMOTIONS") || labels.has("CATEGORY_SOCIAL") || labels.has("SPAM");

  if (isPromo) {
    const rule = matchUrgent(m.subject, PROMO_SAFE);
    return rule ? { verdict: "urgent", rule } : { verdict: "skip", rule: "promo" };
  }

  const urgent = matchUrgent(`${m.subject}\n${m.snippet}`);
  if (urgent) return { verdict: "urgent", rule: urgent };

  const fromDomain = domainOf(m.from);
  if (universityDomains.some((d) => fromDomain === d || fromDomain.endsWith(`.${d}`))) {
    return { verdict: "triage", rule: "university" };
  }

  const owner = ownerEmail.toLowerCase();
  const personal =
    labels.has("IMPORTANT") ||
    Boolean(m.ownerInThread) ||
    (owner !== "" && m.to.length === 1 && m.to[0].toLowerCase() === owner && !m.listUnsubscribe);
  if ((m.listUnsubscribe || m.precedenceBulk) && !personal) return { verdict: "skip", rule: "newsletter" };
  if (labels.has("CATEGORY_UPDATES") && !personal) return { verdict: "skip", rule: "newsletter" };

  return { verdict: "triage", rule: null };
}

export const RULE_LABEL: Record<UrgentRule, string> = {
  travel: "Travel change",
  security: "Security alert",
  money: "Payment problem",
  expiry: "Something is expiring",
  deadline: "Deadline",
};

/** Travel and security can't wait for morning; the rest respect quiet hours. */
export function ruleSeverity(rule: UrgentRule): "high" | "normal" {
  return rule === "travel" || rule === "security" ? "high" : "normal";
}
