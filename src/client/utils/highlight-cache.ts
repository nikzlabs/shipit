import { highlightCode } from "../syntax-highlight.js";

/**
 * Highlight results kept outside React, because `useMemo` is lost on every remount
 * (docs/265-transcript-render-cost). Keyed by the code alone, so the text is not retained
 * twice; an entry under another language is a miss and is replaced.
 */

interface Entry {
  language: string;

  html: string | null;
}

/**
 * Both are bounded, because neither limits the other. Kept small, because the keys keep the
 * text of dropped sessions alive. The newest entry is always kept, even over budget.
 */
const MAX_ENTRIES = 64;
const MAX_CHARS = 1_000_000;

const cache = new Map<string, Entry>();
let cachedChars = 0;

function weigh(code: string, entry: Entry): number {
  // `?? 0` because `html` is legitimately null for an unregistered language.
  return code.length + (entry.html?.length ?? 0);
}

function evictToBudget(): void {
  while (cache.size > 1 && (cache.size > MAX_ENTRIES || cachedChars > MAX_CHARS)) {
    const oldest = cache.keys().next();
    if (oldest.done) return;
    drop(oldest.value);
  }
}

function drop(code: string): void {
  const entry = cache.get(code);
  if (!entry) return;
  cachedChars -= weigh(code, entry);
  cache.delete(code);
}

export function highlightCached(code: string, language: string): string | null {
  const hit = cache.get(code);
  if (hit?.language === language) {

    cache.delete(code);
    cache.set(code, hit);
    return hit.html;
  }

  const html = highlightCode(code, language);

  drop(code);
  const entry: Entry = { language, html };
  cache.set(code, entry);
  cachedChars += weigh(code, entry);
  evictToBudget();
  return html;
}

/** Test-only: drop everything, so one test's blocks cannot satisfy another's. */
export function clearHighlightCache(): void {
  cache.clear();
  cachedChars = 0;
}

/** Test-only: the retention bounds, so a capacity guard cannot drift from them. */
export const HIGHLIGHT_CACHE_LIMITS = { MAX_ENTRIES, MAX_CHARS } as const;
