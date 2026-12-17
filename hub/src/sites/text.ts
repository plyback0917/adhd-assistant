/** Turns Moodle HTML (assignment intros, forum posts) into short plain text. */
export function htmlToText(html: string | null | undefined): string {
  if (!html) return "";
  return html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|h[1-6]|tr)>/gi, "\n")
    .replace(/<li[^>]*>/gi, "• ")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&#(\d+);/g, (_m, n) => String.fromCharCode(Number(n)))
    .replace(/[ \t]+/g, " ")
    .replace(/\n\s*\n+/g, "\n")
    .trim();
}

export const DETAILS_MAX = 6000;

/** Caps text at about 6 KB, cutting at a line break where possible. */
export function cap(text: string, max = DETAILS_MAX): string {
  if (text.length <= max) return text;
  const cut = text.lastIndexOf("\n", max - 20);
  return `${text.slice(0, cut > max / 2 ? cut : max - 20).trimEnd()}\n… (cut)`;
}
