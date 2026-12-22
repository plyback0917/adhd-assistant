/**
 * Cheap, rule-only checks for things that look like a to-do but aren't one: scam texts, and
 * mail that only reports something (a delivery, a receipt, a passcode, a statement, marketing).
 * Used before a task is made and by the one-off relevance sweep. No model calls.
 */

const BRANDS: Record<string, string[]> = {
  usps: ["usps.com"],
  "royal mail": ["royalmail.com"],
  dhl: ["dhl.com", "dhl.co.uk"],
  evri: ["evri.com"],
  hermes: ["evri.com", "myhermes.co.uk"],
  dpd: ["dpd.co.uk", "dpd.com"],
  fedex: ["fedex.com"],
  ups: ["ups.com"],
  hmrc: ["gov.uk"],
  "dvla": ["gov.uk"],
  paypal: ["paypal.com"],
  amazon: ["amazon.co.uk", "amazon.com"],
  apple: ["apple.com"],
  netflix: ["netflix.com"],
};

const ODD_TLD = /\.(link|top|xyz|icu|click|live|shop|online|site|info|buzz|cyou|rest|sbs|cfd|support|help)$/i;
const SHORTENER = /^(bit\.ly|t\.co|tinyurl\.com|ow\.ly|is\.gd|cutt\.ly|rebrand\.ly|shorturl\.at|rb\.gy|goo\.gl)$/i;
const PRESSURE =
  /(within (12|24|48) hours|confirm (your )?(address|details|delivery)|redeliver|re-?schedule (your )?delivery|customs (fee|charge)|unpaid (toll|fee)|package (is )?(on hold|held)|update (your )?(address|payment)|account (will be )?(suspended|locked)|verify your (identity|account) now)/i;

function hosts(text: string): string[] {
  return [...text.matchAll(/https?:\/\/([^/\s?#]+)/gi)].map((m) => m[1].toLowerCase());
}

/**
 * How much a message looks like a scam (3 or more = treat as one).
 * `sender` is a phone number, email handle or chat name.
 */
export function scamScore(text: string, sender?: string | null): number {
  const t = text.toLowerCase();
  const links = hosts(text);
  let score = 0;
  for (const [brand, real] of Object.entries(BRANDS)) {
    if (!new RegExp(`\\b${brand}\\b`, "i").test(t)) continue;
    if (links.some((h) => !real.some((r) => h === r || h.endsWith(`.${r}`)))) score += 2;
    break;
  }
  if (links.some((h) => ODD_TLD.test(h) || SHORTENER.test(h))) score += 1;
  if (PRESSURE.test(text)) score += 1;
  // Texts from an email address (iMessage relay) are a common smishing pattern.
  if (sender && /@/.test(sender) && !/@(icloud|me|mac)\.com$/i.test(sender) && (links.length || PRESSURE.test(text))) score += 2;
  return score;
}

export type NoiseKind = "delivery" | "receipt" | "passcode" | "statement" | "marketing" | "policy" | "notification";

const KINDS: Array<[NoiseKind, RegExp]> = [
  ["passcode", /(\b(verification|security|one[- ]time|sign[- ]?in|login|sudo|confirmation)\s+code\b|\bpasscode\b|\botp\b|\btemporary pin\b|\bpin\b.{0,20}\d{4,}|\b\d{6}\b is your|인증번호|인증 코드)/i],
  ["delivery", /(order'?s? in the kitchen|out for delivery|has been delivered|was delivered|parcel (is )?(on its way|due|delivered)|delivered to your|your (parcel|package|order) (has|is) (been )?(shipped|dispatched|on its way)|tracking number|배송|배달)/i],
  ["receipt", /(your receipt|receipt (for|from)|order confirm|payment (proof|received|confirmation)|thanks for your (order|purchase)|your (e-?)?tickets?\b|invoice #|영수증|결제 완료)/i],
  ["statement", /(monthly statement|statement is ready|거래내역|이용내역|월간|transaction history|credit (report|score) update)/i],
  ["marketing", /(광고|% off|\bsale\b|newsletter|unsubscribe|special offer|limited time|welcome to\b|you('| a)re invited to (try|join)|new features?)/i],
  ["policy", /(privacy (policy|notice)|terms (of service|and conditions)|개인정보.{0,6}(방침|개정)|policy (update|change))/i],
  ["notification", /(new device signed in|you('|ha)ve added a passkey|new sign-?in to your|verification success|account (was )?created|password (was )?changed|subscription (will )?(expire|end)s? |구독이 만료)/i],
];

/** What kind of report-only message this is, or null if it may really ask something of him. */
export function noiseKind(text: string): NoiseKind | null {
  // Money problems and real deadlines win over anything that looks like a receipt or ad.
  if (/(payment (failed|declined)|card (was )?declined|overdue|final notice|frozen your card|deadline|due (today|tomorrow|by)|will be deleted)/i.test(text)) return null;
  for (const [kind, re] of KINDS) if (re.test(text)) return kind;
  return null;
}

/** Titles or notes holding a one-time code or PIN: the code itself is never a task. */
export function isCredentialTask(title: string): boolean {
  return /\b(enter|use|type)\b.{0,30}\b(pin|code|passcode|otp)\b/i.test(title) || /\b(pin|code)\s*\d{4,}/i.test(title);
}

/** Replaces digit runs after "PIN"/"code" with dots so a stored title never holds the secret. */
export function redactCodes(s: string): string {
  return s.replace(/\b((?:temporary\s+)?(?:pin|code|passcode|otp)\b\s*[:#]?\s*)\d{4,}/gi, "$1••••");
}
