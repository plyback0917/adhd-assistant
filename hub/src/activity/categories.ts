export const CATEGORIES = [
  "study",
  "work",
  "comms",
  "social",
  "video",
  "games",
  "shopping",
  "news",
  "admin",
  "other",
] as const;
export type Category = (typeof CATEGORIES)[number];

export const FOCUS: ReadonlySet<Category> = new Set(["study", "work"]);
export const DISTRACTION: ReadonlySet<Category> = new Set(["social", "video", "games", "shopping", "news"]);

export interface CategoryRule {
  match: "domain" | "app" | "title";
  pattern: string;
  category: Category;
}

/** Sensible defaults. Scott's own rules (PUT /activity/categories) always win over these. */
export const DEFAULT_RULES: CategoryRule[] = [
  ...[
    "qmplus.qmul.ac.uk",
    "qmul.ac.uk",
    "scholar.google.com",
    "jstor.org",
    "overleaf.com",
    "wikipedia.org",
    "chatgpt.com",
    "claude.ai",
    "khanacademy.org",
    "coursera.org",
    "notion.so",
    "docs.google.com",
    "quizlet.com",
  ].map((pattern) => ({ match: "domain" as const, pattern, category: "study" as const })),
  ...["github.com", "stackoverflow.com", "figma.com", "linear.app"].map((pattern) => ({
    match: "domain" as const,
    pattern,
    category: "work" as const,
  })),
  ...["mail.google.com", "outlook.office.com", "outlook.live.com", "web.whatsapp.com", "messenger.com", "teams.microsoft.com", "slack.com", "discord.com", "zoom.us", "meet.google.com", "calendar.google.com"].map(
    (pattern) => ({ match: "domain" as const, pattern, category: "comms" as const }),
  ),
  ...["instagram.com", "tiktok.com", "x.com", "twitter.com", "facebook.com", "reddit.com", "threads.net", "snapchat.com", "pinterest.com", "linkedin.com"].map(
    (pattern) => ({ match: "domain" as const, pattern, category: "social" as const }),
  ),
  ...["youtube.com", "netflix.com", "twitch.tv", "disneyplus.com", "primevideo.com", "bbc.co.uk/iplayer", "crunchyroll.com", "laftel.net", "tving.com", "wavve.com"].map(
    (pattern) => ({ match: "domain" as const, pattern, category: "video" as const }),
  ),
  ...["amazon.co.uk", "amazon.com", "ebay.co.uk", "asos.com", "coupang.com", "vinted.co.uk", "depop.com"].map((pattern) => ({
    match: "domain" as const,
    pattern,
    category: "shopping" as const,
  })),
  ...["bbc.co.uk/news", "theguardian.com", "news.ycombinator.com", "naver.com", "nytimes.com"].map((pattern) => ({
    match: "domain" as const,
    pattern,
    category: "news" as const,
  })),
  ...["store.steampowered.com", "chess.com", "lichess.org"].map((pattern) => ({
    match: "domain" as const,
    pattern,
    category: "games" as const,
  })),
  // Apps.
  ...["Microsoft Word", "Pages", "Preview", "Notes", "Obsidian", "Notion", "Anki", "Zotero", "Microsoft PowerPoint", "Keynote", "Microsoft Excel", "Numbers", "GoodNotes", "Notability"].map(
    (pattern) => ({ match: "app" as const, pattern, category: "study" as const }),
  ),
  ...["Xcode", "Code", "Visual Studio Code", "Cursor", "Terminal", "iTerm2", "Figma", "Claude"].map((pattern) => ({
    match: "app" as const,
    pattern,
    category: "work" as const,
  })),
  ...["Mail", "Messages", "WhatsApp", "KakaoTalk", "Slack", "Discord", "Microsoft Teams", "Microsoft Outlook", "zoom.us", "FaceTime", "Calendar"].map(
    (pattern) => ({ match: "app" as const, pattern, category: "comms" as const }),
  ),
  ...["Steam", "Minecraft", "League of Legends", "Battle.net"].map((pattern) => ({
    match: "app" as const,
    pattern,
    category: "games" as const,
  })),
  ...["TV", "Netflix", "IINA", "VLC", "Music", "Spotify"].map((pattern) => ({
    match: "app" as const,
    pattern,
    category: "video" as const,
  })),
  ...["System Settings", "Finder", "1Password", "App Store"].map((pattern) => ({
    match: "app" as const,
    pattern,
    category: "admin" as const,
  })),
  // Window titles name the site when the URL is unknown.
  ...["YouTube", "Netflix", "Twitch"].map((pattern) => ({ match: "title" as const, pattern, category: "video" as const })),
  ...["Instagram", "TikTok", "Reddit", "/ X"].map((pattern) => ({ match: "title" as const, pattern, category: "social" as const })),
  ...["QMplus", "Lecture", "Seminar", "Assignment", "Coursework"].map((pattern) => ({
    match: "title" as const,
    pattern,
    category: "study" as const,
  })),
];

function domainMatches(domain: string, path: string, pattern: string): boolean {
  const [host, ...rest] = pattern.toLowerCase().split("/");
  const hostOk = domain === host || domain.endsWith(`.${host}`);
  if (!hostOk) return false;
  return rest.length === 0 || path.toLowerCase().startsWith(`/${rest.join("/")}`);
}

/**
 * Category for a piece of activity. Order: Scott's own rules, then domain, then app name,
 * then a word in the window title, else "other". University domains count as study.
 */
export function categorise(
  a: { app?: string | null; domain?: string | null; url?: string | null; title?: string | null },
  userRules: CategoryRule[] = [],
  universityDomains: string[] = [],
): Category {
  const domain = (a.domain ?? "").toLowerCase();
  let path = "";
  try {
    if (a.url) path = new URL(a.url).pathname;
  } catch {
    // ignore
  }
  const app = (a.app ?? "").toLowerCase();
  const title = (a.title ?? "").toLowerCase();
  const test = (r: CategoryRule) => {
    const p = r.pattern.toLowerCase();
    if (r.match === "domain") return domain !== "" && domainMatches(domain, path, p);
    if (r.match === "app") return app !== "" && (app === p || app.startsWith(`${p} `) || (p.length > 4 && app.includes(p)));
    return title !== "" && title.includes(p);
  };
  for (const r of userRules) if (test(r)) return r.category;
  if (domain && universityDomains.some((u) => domain === u || domain.endsWith(`.${u}`))) return "study";
  // Longer patterns first so "bbc.co.uk/news" beats a shorter match.
  const byLen = (rs: CategoryRule[]) => [...rs].sort((x, y) => y.pattern.length - x.pattern.length);
  for (const kind of ["domain", "app", "title"] as const) {
    for (const r of byLen(DEFAULT_RULES.filter((r) => r.match === kind))) if (test(r)) return r.category;
  }
  return "other";
}
