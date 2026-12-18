import { detectSubmission } from "../tasks/match.js";

/** What kind of "done" a piece of text shows. */
export type CompletionKind = "submitted" | "paid" | "booked" | "ordered" | "sent" | "attended" | "confirmed" | "steps_done" | "said_done";

export interface Detected {
  kind: CompletionKind;
  quote: string;
  /** Strong: the words can only mean it's done ("Submitted for grading"). Weak: a receipt that may be for something else. */
  strong: boolean;
}

const PATTERNS: Array<{ kind: CompletionKind; re: RegExp; strong: boolean }> = [
  { kind: "paid", re: /\b(payment (?:was |has been )?(?:received|successful|confirmed|complete)|thank you for your payment|we(?:'ve| have) received your payment|paid in full|receipt for your payment)\b/i, strong: true },
  { kind: "ordered", re: /\b(order (?:confirmed|confirmation|complete|placed)|thank you for your order|your order has (?:been )?(?:placed|confirmed|shipped|dispatched))\b/i, strong: false },
  { kind: "booked", re: /\b(booking (?:is )?confirmed|booking confirmation|reservation (?:is )?confirmed|your (?:appointment|booking|reservation) (?:is|has been) (?:confirmed|booked)|you(?:'re| are) booked)\b/i, strong: true },
  { kind: "confirmed", re: /\b(registration (?:is )?(?:confirmed|complete)|you(?:'re| are) (?:now )?registered|enrol(?:l)?ment (?:is )?confirmed|form (?:has been |was )?(?:received|submitted))\b/i, strong: true },
];

const NOT_DONE = /\b(payment (?:failed|declined|due|overdue|reminder)|unpaid|not (?:yet )?(?:paid|confirmed|received)|awaiting payment|action required|complete your (?:order|booking|payment)|failed to)\b/i;

function around(text: string, index: number, len: number): string {
  const start = Math.max(0, index - 60);
  return text.slice(start, index + len + 60).replace(/\s+/g, " ").trim();
}

/**
 * The words in a page, email or message that show something is finished, or null.
 * Hand-ins use the same rules the task clean-up always used; receipts and bookings are new.
 */
export function detectCompletion(text: string | null | undefined): Detected | null {
  if (!text) return null;
  const sub = detectSubmission(text);
  if (sub) return { kind: "submitted", quote: sub, strong: true };
  if (NOT_DONE.test(text)) return null;
  for (const p of PATTERNS) {
    const m = p.re.exec(text);
    if (m) return { kind: p.kind, quote: around(text, m.index, m[0].length), strong: p.strong };
  }
  return null;
}
