import type { MarkdownBlock } from "./markdown.js";
import { joinBlockText } from "../../../../server/shared/markdown-blocks.js";
import {
  indexForQuotes,
  locateQuote,
  stripWhitespace,
  type QuoteAnchor,
  type QuoteIndex,
} from "../../../../server/shared/quote-match.js";

export interface IndexedMarkdownBlock extends MarkdownBlock {
  startOffset: number;
  endOffset: number;
}

/** Match against the full rendered text before mapping to a block. */
export function locateInBlocks(blocks: IndexedMarkdownBlock[], rendered: QuoteIndex, comment: QuoteAnchor): number {
  const at = locateQuote(rendered, comment);
  return blocks.findIndex((block) => at >= block.startOffset && at < block.endOffset);
}

const CONTEXT_CHARS = 50;

/** The text shown for a range, without whitespace or the header ShipIt draws above a code block. */
function shownText(range: Range): string {
  const content = range.cloneContents();
  for (const header of content.querySelectorAll("[data-code-header]")) header.remove();
  return stripWhitespace(content.textContent ?? "");
}

/**
 * What a selection quotes, taken from the document's own text: the page also holds comment cards,
 * the frontmatter header and code-block buttons, and a selection can run across them. Falls back to
 * the selection as copied, without context, when the page does not show that text.
 */
export function quoteSelection(
  container: HTMLElement,
  range: Range,
  copiedText: string,
  blocks: MarkdownBlock[],
): QuoteAnchor {
  const asCopied = { quotedText: copiedText, contextBefore: "", contextAfter: "" };
  const wrappers = [...container.querySelectorAll("[data-markdown-block-index]")];

  /** How many document characters come before a point, or null when page and document differ there. */
  const charactersBefore = (node: Node, offset: number): number | null => {
    // The point can be in a block, in a comment card below one, or between two blocks.
    let index = -1;
    const block = document.createRange();
    for (const wrapper of wrappers) {
      if (!wrapper.firstElementChild) return null;
      const next = document.createRange();
      next.selectNodeContents(wrapper.firstElementChild);
      if (next.comparePoint(node, offset) < 0) break;
      block.setStart(next.startContainer, next.startOffset);
      block.setEnd(next.endContainer, next.endOffset);
      index += 1;
    }
    if (index === -1) return 0;
    const shown = shownText(block);
    if (!blocks[index] || shown !== stripWhitespace(blocks[index].textContent)) return null;
    const earlier = stripWhitespace(joinBlockText(blocks.slice(0, index))).length;
    if (block.comparePoint(node, offset) > 0) return earlier + shown.length;
    block.setEnd(node, offset);
    return earlier + shownText(block).length;
  };

  const from = charactersBefore(range.startContainer, range.startOffset);
  const to = charactersBefore(range.endContainer, range.endOffset);
  if (from === null || to === null || to <= from) return asCopied;
  const { text, positions } = indexForQuotes(joinBlockText(blocks));
  const start = positions[from];
  const end = positions[to - 1] + 1;
  return {
    quotedText: text.slice(start, end),
    contextBefore: text.slice(Math.max(0, start - CONTEXT_CHARS), start),
    contextAfter: text.slice(end, end + CONTEXT_CHARS),
  };
}
