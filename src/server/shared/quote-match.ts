export interface QuoteAnchor {
  quotedText: string;
  contextBefore: string;
  contextAfter: string;
}

/** A text without its whitespace, and where each kept character was. */
export interface QuoteIndex {
  text: string;
  compact: string;
  positions: number[];
}

export function indexForQuotes(text: string): QuoteIndex {
  const positions: number[] = [];
  for (let i = 0; i < text.length; i++) {
    if (!/\s/.test(text[i])) positions.push(i);
  }
  return { text, compact: stripWhitespace(text), positions };
}

export function stripWhitespace(text: string): string {
  return text.replace(/\s+/g, "");
}

function normalizeWhitespace(text: string): string {
  return text.trim().replace(/\s+/g, " ");
}

export interface QuoteMatch {
  start: number;
  contextBeforeMatches: boolean;
  contextAfterMatches: boolean;
}

/**
 * Every place the quote appears, in order. A copied selection breaks lines where the page does, so
 * any run of whitespace equals any other, but "now here" is not "nowhere". The contexts only choose
 * between places, and drafts can hold them without the breaks between blocks, so there whitespace
 * does not count at all. An empty context matches anywhere.
 */
export function findQuote({ text, compact, positions }: QuoteIndex, anchor: QuoteAnchor): QuoteMatch[] {
  const quote = stripWhitespace(anchor.quotedText);
  if (quote === "") return [];
  const words = normalizeWhitespace(anchor.quotedText);
  const before = stripWhitespace(anchor.contextBefore);
  const after = stripWhitespace(anchor.contextAfter);
  const matches: QuoteMatch[] = [];
  for (let at = compact.indexOf(quote); at !== -1; at = compact.indexOf(quote, at + 1)) {
    const end = at + quote.length;
    if (normalizeWhitespace(text.slice(positions[at], positions[end - 1] + 1)) !== words) continue;
    matches.push({
      start: positions[at],
      contextBeforeMatches: compact.slice(Math.max(0, at - before.length), at) === before,
      contextAfterMatches: compact.startsWith(after, end),
    });
  }
  return matches;
}

/** The start of the match whose context fits, else of the first match, else -1. */
export function locateQuote(index: QuoteIndex, anchor: QuoteAnchor): number {
  const matches = findQuote(index, anchor);
  const exact = matches.find((m) => m.contextBeforeMatches && m.contextAfterMatches);
  return (exact ?? matches[0])?.start ?? -1;
}
