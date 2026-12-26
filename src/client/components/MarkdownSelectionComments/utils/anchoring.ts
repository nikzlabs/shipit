import type { MarkdownBlock } from "./markdown.js";
import type { SelectionCommentData } from "../types.js";

export interface IndexedMarkdownBlock extends MarkdownBlock {
  startOffset: number;
  endOffset: number;
}

export function contextMatches(
  text: string,
  idx: number,
  comment: Pick<SelectionCommentData, "quotedText" | "contextBefore" | "contextAfter">,
): boolean {
  const before = text.slice(Math.max(0, idx - comment.contextBefore.length), idx);
  const after = text.slice(
    idx + comment.quotedText.length,
    idx + comment.quotedText.length + comment.contextAfter.length,
  );
  return (
    (comment.contextBefore === "" || before.endsWith(comment.contextBefore)) &&
    (comment.contextAfter === "" || after.startsWith(comment.contextAfter))
  );
}

/** Match against the full rendered text before mapping to a block. */
export function locateInBlocks(
  blocks: IndexedMarkdownBlock[],
  renderedText: string,
  comment: Pick<SelectionCommentData, "quotedText" | "contextBefore" | "contextAfter">,
): number {
  if (comment.quotedText === "") return -1;
  let from = 0;
  let firstMatchBlock = -1;
  while (from <= renderedText.length) {
    const idx = renderedText.indexOf(comment.quotedText, from);
    if (idx === -1) break;
    const blockIndex = blocks.findIndex(
      (block) => idx >= block.startOffset && idx < block.endOffset,
    );
    if (firstMatchBlock === -1) firstMatchBlock = blockIndex;
    if (blockIndex >= 0 && contextMatches(renderedText, idx, comment)) {
      return blockIndex;
    }
    from = idx + 1;
  }
  return firstMatchBlock;
}

const CONTEXT_CHARS = 50;

function occurrences(text: string, quote: string): number[] {
  const found: number[] = [];
  for (let at = text.indexOf(quote); at !== -1; at = text.indexOf(quote, at + 1)) found.push(at);
  return found;
}

/** The text shown for a range, without the label and button that ShipIt draws above a code block. */
function documentText(range: Range): string {
  const content = range.cloneContents();
  for (const header of content.querySelectorAll("[data-code-header]")) header.remove();
  return content.textContent ?? "";
}

/**
 * The text around a selection, taken from the same text `locateInBlocks` searches: the page also
 * holds comment cards, the frontmatter header and code-block buttons. Empty when that text does
 * not contain the quote as selected.
 */
export function selectionContext(
  container: HTMLElement,
  range: Range,
  quotedText: string,
  blocks: MarkdownBlock[],
): Pick<SelectionCommentData, "contextBefore" | "contextAfter"> {
  const none = { contextBefore: "", contextAfter: "" };
  const wrappers = [...container.querySelectorAll("[data-markdown-block-index]")];
  const index = wrappers.findIndex((wrapper) => wrapper.contains(range.startContainer));
  const markdown = wrappers[index]?.firstElementChild;
  if (!markdown?.contains(range.startContainer)) return none;

  // The same words can repeat within the block, so count the ones before the selection.
  const block = document.createRange();
  block.selectNodeContents(markdown);
  const lead = block.cloneRange();
  lead.setEnd(range.startContainer, range.startOffset);
  const start = documentText(lead).length;
  const earlier = occurrences(documentText(block), quotedText).filter((at) => at < start).length;
  const inBlock = occurrences(blocks[index].textContent, quotedText)[earlier];
  if (inBlock === undefined) return none;

  const text = blocks.map((block) => block.textContent).join("");
  const at = blocks.slice(0, index).reduce((sum, block) => sum + block.textContent.length, 0) + inBlock;
  const end = at + quotedText.length;
  return { contextBefore: text.slice(Math.max(0, at - CONTEXT_CHARS), at), contextAfter: text.slice(end, end + CONTEXT_CHARS) };
}
