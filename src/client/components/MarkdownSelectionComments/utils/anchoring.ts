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
  const lead = document.createRange();
  lead.selectNodeContents(markdown);
  lead.setEnd(range.startContainer, range.startOffset);
  const start = lead.toString().length;
  const shown = markdown.textContent ?? "";
  let earlier = 0;
  for (let at = shown.indexOf(quotedText); at !== -1 && at < start; at = shown.indexOf(quotedText, at + 1)) earlier++;

  const text = blocks.map((block) => block.textContent).join("");
  let at = blocks.slice(0, index).reduce((sum, block) => sum + block.textContent.length, 0) - 1;
  do at = text.indexOf(quotedText, at + 1); while (at !== -1 && earlier-- > 0);
  if (at === -1) return none;
  const end = at + quotedText.length;
  return { contextBefore: text.slice(Math.max(0, at - CONTEXT_CHARS), at), contextAfter: text.slice(end, end + CONTEXT_CHARS) };
}
