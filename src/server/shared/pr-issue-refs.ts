import { parseIssueRef, type ParsedIssueRef } from "./issue-ref.js";

export interface PrBodyIssueRefs {
  closes: ParsedIssueRef[];
  refs: ParsedIssueRef[];
}

// Emphasis can wrap the keyword; "_" is a word character, so \b alone does not find its edge.
// The pointer is only looked at, not consumed: it can be the next keyword, as after a heading.
const CLOSE_RE = /(?<=\b_{0,3})(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)(?![a-z0-9])[*_]{0,3}(?:\s*:)?[*_]{0,3}\s+(?=(\S+))/gi;
const REF_RE = /(?<=\b_{0,3})(?:references?|refs?)(?![a-z0-9])[*_]{0,3}(?:\s*:)?[*_]{0,3}\s+(?=(\S+))/gi;

/** The reference in a word, without its Markdown. A link gives its label, then its address. */
function pointersIn(raw: string): string[] {
  // Emphasis goes first and stops at a quote or a backtick: `name#12*` in a code span is no pointer.
  const token = raw
    .replace(/^[([<*_]+/, "")
    .replace(/(?<![).,;:!?\]>*_])[).,;:!?\]>*_]+$/, "")
    .replace(/^[([`"']+/, "")
    .replace(/[).,;:!?\]`"']+$/, "");
  const inCode = /^[(<*_"']*`/.test(raw);
  return inCode ? [token] : token.split("](");
}

function collect(body: string, re: RegExp, seen: Set<string>): ParsedIssueRef[] {
  const out: ParsedIssueRef[] = [];
  for (const match of body.matchAll(re)) {
    const parsed = pointersIn(match[1] ?? "")
      .map(parseIssueRef)
      .find((ref) => ref.issueId && (ref.tracker !== "unknown" || ref.trackerName));
    if (!parsed) continue;
    const key = `${parsed.trackerName ?? parsed.tracker}:${parsed.issueId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(parsed);
  }
  return out;
}

export function parsePrBodyIssueRefs(body: string | null | undefined): PrBodyIssueRefs {
  if (!body) return { closes: [], refs: [] };
  // Shared deduplication gives closing references precedence.
  const seen = new Set<string>();
  const closes = collect(body, CLOSE_RE, seen);
  const refs = collect(body, REF_RE, seen);
  return { closes, refs };
}
