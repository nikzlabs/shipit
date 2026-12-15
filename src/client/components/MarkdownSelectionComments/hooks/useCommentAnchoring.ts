// eslint-disable-next-line no-restricted-imports -- useEffect: prune local DOM anchors when their optimistic comments leave the active review
import { useState, useMemo, useCallback, useEffect, useRef } from "react";
import { locateInBlocks } from "../utils/anchoring.js";
import type { MarkdownBlock } from "../utils/markdown.js";
import type { PendingSelection, SelectionCommentData } from "../types.js";

export function useCommentAnchoring(
  blocks: MarkdownBlock[],
  comments: SelectionCommentData[],
  pendingSelection: PendingSelection | null,
): {
  commentsByBlock: Map<number, SelectionCommentData[]>;
  orphaned: SelectionCommentData[];
  pendingBlockIndex: number | null;
  registerLocalAnchor: (id: string, blockIndex: number) => void;
} {
  // The block a comment was saved on in this view, and the document text then: trusted only while it is unchanged.
  const [localAnchors, setLocalAnchors] = useState<Record<string, { blockIndex: number; text: string }>>({});

  const { indexedBlocks, renderedText } = useMemo(() => {
    let offset = 0;
    const indexed = blocks.map((block) => {
      const startOffset = offset;
      offset += block.textContent.length;
      return { ...block, startOffset, endOffset: offset };
    });
    return { indexedBlocks: indexed, renderedText: blocks.map((block) => block.textContent).join("") };
  }, [blocks]);

  const { commentsByBlock, orphaned } = useMemo(() => {
    const byBlock = new Map<number, SelectionCommentData[]>();
    const orphans: SelectionCommentData[] = [];
    for (const comment of comments) {
      const local = localAnchors[comment.id];
      const localBlockIndex = local?.text === renderedText ? local.blockIndex : undefined;
      if (
        localBlockIndex !== undefined &&
        localBlockIndex >= 0 &&
        localBlockIndex < indexedBlocks.length
      ) {
        if (!byBlock.has(localBlockIndex)) byBlock.set(localBlockIndex, []);
        byBlock.get(localBlockIndex)!.push(comment);
        continue;
      }

      const blockIndex = locateInBlocks(indexedBlocks, renderedText, comment);
      if (blockIndex >= 0) {
        if (!byBlock.has(blockIndex)) byBlock.set(blockIndex, []);
        byBlock.get(blockIndex)!.push(comment);
      } else {
        orphans.push(comment);
      }
    }
    return { commentsByBlock: byBlock, orphaned: orphans };
  }, [comments, indexedBlocks, localAnchors, renderedText]);

  // eslint-disable-next-line no-restricted-syntax -- prune local DOM anchors when their optimistic comments leave the active review
  useEffect(() => {
    setLocalAnchors((current) => {
      const commentIds = new Set(comments.map((comment) => comment.id));
      let changed = false;
      const next: Record<string, { blockIndex: number; text: string }> = {};
      for (const [id, anchor] of Object.entries(current)) {
        if (commentIds.has(id)) {
          next[id] = anchor;
        } else {
          changed = true;
        }
      }
      return changed ? next : current;
    });
  }, [comments]);

  // The document text when each add box opened: until it changes, the box's block index is trusted as is.
  const [textAtOpen] = useState(() => new WeakMap<PendingSelection, string>());

  // A DOM block index disambiguates duplicate quoted text.
  const pendingBlockIndex = useMemo(() => {
    if (!pendingSelection) return null;
    if (!textAtOpen.has(pendingSelection)) textAtOpen.set(pendingSelection, renderedText);
    const index = pendingSelection.blockIndex;
    const inRange = index >= 0 && index < indexedBlocks.length;
    if (textAtOpen.get(pendingSelection) === renderedText) return inRange ? index : null;
    // The document changed: follow the quoted text where its context also matches (its own block first,
    // which tells duplicates apart), or return null so the box goes to the end.
    return blockWithMatchingContext(indexedBlocks, renderedText, pendingSelection, inRange ? index : null);
  }, [pendingSelection, indexedBlocks, renderedText, textAtOpen]);

  const renderedTextRef = useRef(renderedText);
  renderedTextRef.current = renderedText;
  const registerLocalAnchor = useCallback((id: string, blockIndex: number) => {
    setLocalAnchors((current) => ({ ...current, [id]: { blockIndex, text: renderedTextRef.current } }));
  }, []);

  return { commentsByBlock, orphaned, pendingBlockIndex, registerLocalAnchor };
}


function blockWithMatchingContext(
  blocks: { startOffset: number; endOffset: number }[],
  renderedText: string,
  quote: Pick<SelectionCommentData, "quotedText" | "contextBefore" | "contextAfter">,
  preferred: number | null,
): number | null {
  if (quote.quotedText === "") return null;
  let first: number | null = null;
  for (let at = renderedText.indexOf(quote.quotedText); at !== -1; at = renderedText.indexOf(quote.quotedText, at + 1)) {
    if (!contextOnEitherSide(renderedText, at, quote)) continue;
    const index = blocks.findIndex((block) => at >= block.startOffset && at < block.endOffset);
    if (index < 0) continue;
    if (index === preferred) return index;
    first ??= index;
  }
  return first;
}

// One matching side is enough: a change right next to the quote (or in the paragraph before it,
// which the context can reach into) should not move the box. The same words elsewhere match neither.
function contextOnEitherSide(
  text: string,
  at: number,
  quote: Pick<SelectionCommentData, "quotedText" | "contextBefore" | "contextAfter">,
): boolean {
  if (quote.contextBefore === "" && quote.contextAfter === "") return true;
  const end = at + quote.quotedText.length;
  const before = quote.contextBefore !== "" && text.slice(Math.max(0, at - quote.contextBefore.length), at) === quote.contextBefore;
  const after = quote.contextAfter !== "" && text.slice(end, end + quote.contextAfter.length) === quote.contextAfter;
  return before || after;
}
