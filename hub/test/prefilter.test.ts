import { describe, expect, it } from "vitest";
import { type MailFacts, prefilterMail } from "../src/sync/prefilter.js";

const base: MailFacts = {
  from: "Someone <someone@example.com>",
  to: ["me@gmail.com"],
  subject: "",
  snippet: "",
  labels: ["INBOX", "UNREAD"],
  listUnsubscribe: false,
  precedenceBulk: false,
};
const run = (m: Partial<MailFacts>) => prefilterMail({ ...base, ...m }, "me@gmail.com", ["qmul.ac.uk"]);

describe("mail pre-filter", () => {
  it.each([
    [{ subject: "Important: your flight schedule has changed", labels: ["INBOX", "CATEGORY_UPDATES"] }, "urgent", "travel"],
    [{ subject: "Booking update: KE908 departure time moved" }, "urgent", "travel"],
    [{ subject: "[아시아나항공] 항공편 출발 시간 변경 안내" }, "urgent", "travel"],
    [{ subject: "Security alert", snippet: "New sign-in on Mac" }, "urgent", "security"],
    [{ subject: "Notice of a security incident affecting your account", listUnsubscribe: true }, "urgent", "security"],
    [{ subject: "Payment failed for your Spotify plan" }, "urgent", "money"],
    [{ subject: "Your Autodesk hub will be deleted in 7 days" }, "urgent", "expiry"],
    [{ subject: "Coursework deadline reminder" }, "urgent", "deadline"],
    [{ subject: "50% off - sale expires tonight", labels: ["INBOX", "CATEGORY_PROMOTIONS"] }, "skip", "promo"],
    [{ subject: "Weekly digest", listUnsubscribe: true, to: ["list@example.com"] }, "skip", "newsletter"],
    [{ subject: "Module feedback", from: "Dr X <x.y@qmul.ac.uk>" }, "triage", "university"],
    [{ subject: "Lunch tomorrow?" }, "triage", null],
  ] as const)("%o -> %s", (m, verdict, rule) => {
    expect(run(m as Partial<MailFacts>)).toEqual({ verdict, rule });
  });

  it("still flags a flight change filed under Promotions, by subject only", () => {
    expect(run({ subject: "Your flight has been cancelled", labels: ["CATEGORY_PROMOTIONS"] }).verdict).toBe("urgent");
    expect(run({ subject: "Deals", snippet: "flight change fee waived", labels: ["CATEGORY_PROMOTIONS"] }).verdict).toBe("skip");
  });
});
