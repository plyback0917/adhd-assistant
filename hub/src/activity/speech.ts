/**
 * Speech that sounds like a commitment ("I need to email Dr Patel", "remember to return the
 * book", "내일 과제 내야 돼"). Only these lines go to the model as tasks; everything else said
 * out loud is used as context for guesses and then deleted with the raw data.
 */
const PATTERNS: RegExp[] = [
  /\b(i|we)\s*(really\s+)?(need|have|got|ought)\s+to\b/i,
  /\bi\s*(should|must|gotta|have\s+got\s+to)\b/i,
  /\bi('ll| will)\s+(email|text|call|send|submit|finish|book|pay|reply|message|do|write|read|buy)\b/i,
  /\b(remind me|don'?t forget|remember to|note to self|to-?do)\b/i,
  /\b(deadline|due (on|by|tomorrow|tonight|today|next))\b/i,
  /야\s*(돼|되|해|지|겠|함|한다)/,
  /(잊지\s*말|까먹지\s*말|기억해)/,
  /(마감|제출)/,
];

export function soundsLikeCommitment(text: string): boolean {
  const t = text.trim();
  if (t.length < 8) return false;
  return PATTERNS.some((p) => p.test(t));
}
