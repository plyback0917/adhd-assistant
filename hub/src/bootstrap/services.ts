/**
 * Services Scott might use, how the assistant recognises them (mail domains, sites, Mac apps)
 * and how it can read them: "google" (already covered by the one Google sign-in), "oauth" (a
 * one-tap sign-in the hub can add), "ical" (a private calendar link), "browser" (read-only
 * through the browser sessions he's already signed in to), or "none" (only noted).
 */
export type ConnectMethod = "google" | "oauth" | "ical" | "browser" | "local" | "none";

export interface ServiceDef {
  id: string;
  name: string;
  category: string;
  domains: string[];
  apps?: string[];
  connect: ConnectMethod;
  /** What the assistant would read from it. */
  gives?: string;
}

export const SERVICES: ServiceDef[] = [
  { id: "google", name: "Google (Gmail, Calendar, Drive, Contacts, Tasks)", category: "accounts", domains: ["google.com", "gmail.com", "accounts.google.com", "mail.google.com", "calendar.google.com", "drive.google.com", "docs.google.com"], connect: "google", gives: "mail, calendar, files, contacts, tasks" },
  { id: "microsoft", name: "Microsoft 365 / Outlook (QMUL)", category: "accounts", domains: ["outlook.office.com", "outlook.office365.com", "office.com", "microsoft.com", "microsoftonline.com", "live.com", "outlook.com", "sharepoint.com", "onedrive.live.com"], apps: ["Microsoft Outlook", "Microsoft Teams", "Microsoft Word", "OneDrive"], connect: "oauth", gives: "university mail, timetable, Teams" },
  { id: "qmplus", name: "QMplus", category: "study", domains: ["qmplus.qmul.ac.uk"], connect: "ical", gives: "deadlines" },
  { id: "qmul", name: "Queen Mary (MySIS, timetable)", category: "study", domains: ["qmul.ac.uk", "mysis.qmul.ac.uk", "timetables.qmul.ac.uk"], connect: "browser", gives: "timetable, grades" },
  { id: "notion", name: "Notion", category: "notes", domains: ["notion.so", "notion.site", "makenotion.com"], apps: ["Notion"], connect: "oauth", gives: "pages and to-dos" },
  { id: "todoist", name: "Todoist", category: "tasks", domains: ["todoist.com"], apps: ["Todoist"], connect: "oauth", gives: "tasks" },
  { id: "trello", name: "Trello", category: "tasks", domains: ["trello.com"], connect: "oauth", gives: "boards" },
  { id: "slack", name: "Slack", category: "chat", domains: ["slack.com"], apps: ["Slack"], connect: "oauth", gives: "messages addressed to you" },
  { id: "discord", name: "Discord", category: "chat", domains: ["discord.com", "discordapp.com"], apps: ["Discord"], connect: "browser", gives: "mentions" },
  { id: "whatsapp", name: "WhatsApp", category: "chat", domains: ["whatsapp.com", "web.whatsapp.com"], apps: ["WhatsApp"], connect: "local", gives: "requests, promises and plans from your chats (read on this Mac, never sent from)" },
  { id: "kakaotalk", name: "KakaoTalk", category: "chat", domains: ["kakao.com", "kakaocorp.com"], apps: ["KakaoTalk"], connect: "none" },
  { id: "telegram", name: "Telegram", category: "chat", domains: ["telegram.org", "web.telegram.org"], apps: ["Telegram"], connect: "none" },
  { id: "instagram", name: "Instagram", category: "social", domains: ["instagram.com"], connect: "none" },
  { id: "github", name: "GitHub", category: "work", domains: ["github.com"], apps: ["GitHub Desktop"], connect: "oauth", gives: "issues and pull requests waiting on you" },
  { id: "figma", name: "Figma", category: "work", domains: ["figma.com"], apps: ["Figma"], connect: "none" },
  { id: "zoom", name: "Zoom", category: "meetings", domains: ["zoom.us"], apps: ["zoom.us"], connect: "none" },
  { id: "spotify", name: "Spotify", category: "media", domains: ["spotify.com"], apps: ["Spotify"], connect: "none" },
  { id: "youtube", name: "YouTube", category: "media", domains: ["youtube.com", "youtu.be"], connect: "none" },
  { id: "netflix", name: "Netflix", category: "media", domains: ["netflix.com"], connect: "none" },
  { id: "chatgpt", name: "ChatGPT", category: "ai", domains: ["chatgpt.com", "openai.com"], apps: ["ChatGPT"], connect: "none" },
  { id: "claude", name: "Claude", category: "ai", domains: ["claude.ai", "anthropic.com"], apps: ["Claude"], connect: "none" },
  { id: "dropbox", name: "Dropbox", category: "files", domains: ["dropbox.com"], apps: ["Dropbox"], connect: "oauth", gives: "recent files" },
  { id: "icloud", name: "iCloud", category: "accounts", domains: ["icloud.com", "apple.com"], connect: "local", gives: "Messages, Notes, Contacts (read on this Mac)" },
  { id: "linkedin", name: "LinkedIn", category: "social", domains: ["linkedin.com"], connect: "none" },
  { id: "amazon", name: "Amazon", category: "shopping", domains: ["amazon.co.uk", "amazon.com"], connect: "browser", gives: "deliveries" },
  { id: "uber", name: "Uber", category: "travel", domains: ["uber.com"], connect: "none" },
  { id: "deliveroo", name: "Deliveroo", category: "food", domains: ["deliveroo.co.uk"], connect: "none" },
  { id: "trainline", name: "Trainline", category: "travel", domains: ["thetrainline.com"], connect: "none" },
  { id: "tfl", name: "TfL", category: "travel", domains: ["tfl.gov.uk"], connect: "none" },
  { id: "asiana", name: "Asiana Airlines", category: "travel", domains: ["flyasiana.com"], connect: "none" },
  { id: "koreanair", name: "Korean Air", category: "travel", domains: ["koreanair.com"], connect: "none" },
  { id: "skyscanner", name: "Skyscanner", category: "travel", domains: ["skyscanner.net", "skyscanner.com"], connect: "none" },
  { id: "airbnb", name: "Airbnb", category: "travel", domains: ["airbnb.co.uk", "airbnb.com"], connect: "none" },
  { id: "booking", name: "Booking.com", category: "travel", domains: ["booking.com"], connect: "none" },
  { id: "duolingo", name: "Duolingo", category: "learning", domains: ["duolingo.com"], connect: "none" },
  { id: "strava", name: "Strava", category: "health", domains: ["strava.com"], connect: "oauth", gives: "workouts" },
  { id: "canva", name: "Canva", category: "work", domains: ["canva.com"], connect: "none" },
  { id: "coupang", name: "Coupang", category: "shopping", domains: ["coupang.com"], connect: "none" },
  { id: "naver", name: "Naver", category: "accounts", domains: ["naver.com"], connect: "none" },
  { id: "higgsfield", name: "Higgsfield", category: "work", domains: ["higgsfield.ai"], connect: "none" },
];

const byDomain = new Map<string, ServiceDef>();
for (const s of SERVICES) for (const d of s.domains) byDomain.set(d, s);
const byApp = new Map<string, ServiceDef>();
for (const s of SERVICES) for (const a of s.apps ?? []) byApp.set(a.toLowerCase(), s);

/** The catalogue entry for a domain (or any parent domain), if known. */
export function serviceForDomain(domain: string): ServiceDef | null {
  const parts = domain.toLowerCase().replace(/^www\./, "").split(".");
  for (let i = 0; i < parts.length - 1; i++) {
    const s = byDomain.get(parts.slice(i).join("."));
    if (s) return s;
  }
  return null;
}

export function serviceForApp(app: string): ServiceDef | null {
  return byApp.get(app.toLowerCase()) ?? null;
}

/** Registrable-ish domain: "mail.notion.so" -> "notion.so", "foo.co.uk" -> "foo.co.uk". */
export function baseDomain(domain: string): string {
  const parts = domain.toLowerCase().replace(/^www\./, "").split(".");
  const twoLevel = /^(co|ac|gov|org|com|net)\.[a-z]{2}$/.test(parts.slice(-2).join("."));
  return parts.slice(twoLevel ? -3 : -2).join(".");
}

/** Mail that says "you have an account here": sign-ups, receipts, security and billing notices. */
export const ACCOUNT_MAIL =
  /welcome to|verify your|confirm your (email|account)|your account|account (created|activated)|sign[- ]?in|new login|password|receipt|your order|order confirm|invoice|subscription|trial|payment|booking confirm|가입|영수증|주문|결제/i;

/** Mail domains that are mail infrastructure, not the service itself. */
const INFRA = /^(mailchimp|sendgrid|amazonses|mandrillapp|mailgun|sparkpostmail|hubspot|customer\.io|klaviyo|bounce|em\d*|e\.|mail\.|email\.|news\.|info\.)/;

export function serviceDomainFromSender(domain: string): string | null {
  if (!domain) return null;
  if (INFRA.test(domain) && domain.split(".").length <= 2) return null;
  const b = baseDomain(domain);
  if (["gmail.com", "googlemail.com", "outlook.com", "hotmail.com", "icloud.com", "yahoo.com", "naver.com", "me.com"].includes(b)) return null;
  return b;
}
