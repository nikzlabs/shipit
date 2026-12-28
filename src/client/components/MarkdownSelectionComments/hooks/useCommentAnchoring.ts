// eslint-disable-next-line no-restricted-imports -- useEffect: prune local DOM anchors when their optimistic comments leave the active review
import { useState, useMemo, useCallback, useEffect, useRef } from "react";
import { joinBlockText } from "../../../../server/shared/markdown-blocks.js";
import { findQuote, indexForQuotes, type QuoteIndex } from "../../../../server/shared/quote-match.js";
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

  const { indexedBlocks, rendered } = useMemo(() => {
    let offset = 0;
    const indexed = blocks.map((block) => {
      const startOffset = offset;
      const endOffset = offset + block.textContent.length;
      offset = endOffset + 1; // The line break joinBlockText puts between blocks.
      return { ...block, startOffset, endOffset };
    });
    return { indexedBlocks: indexed, rendered: indexForQuotes(joinBlockText(blocks)) };
  }, [blocks]);
  // Equal only while every block keeps its text and its index.
  const layout = useMemo(() => blocks.map((block) => block.textContent).join("\0"), [blocks]);

  const { commentsByBlock, orphaned } = useMemo(() => {
    const byBlock = new Map<number, SelectionCommentData[]>();
    const orphans: SelectionCommentData[] = [];
    for (const comment of comments) {
      const local = localAnchors[comment.id];
      const trusted = local?.text === layout
        && local.blockIndex >= 0 && local.blockIndex < indexedBlocks.length;
      const blockIndex = trusted ? local.blockIndex : locateInBlocks(indexedBlocks, rendered, comment);
      if (blockIndex < 0) {
        orphans.push(comment);
        continue;
      }
      if (!byBlock.has(blockIndex)) byBlock.set(blockIndex, []);
      byBlock.get(blockIndex)!.push(comment);
    }
    return { commentsByBlock: byBlock, orphaned: orphans };
  }, [comments, indexedBlocks, localAnchors, rendered, layout]);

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
    if (!textAtOpen.has(pendingSelection)) textAtOpen.set(pendingSelection, layout);
    const index = pendingSelection.blockIndex;
    const inRange = index >= 0 && index < indexedBlocks.length;
    if (textAtOpen.get(pendingSelection) === layout) return inRange ? index : null;
    // The document changed: follow the quoted text where its context also matches (its own block first,
    // which tells duplicates apart), or return null so the box goes to the end.
    return blockWithMatchingContext(indexedBlocks, rendered, pendingSelection, inRange ? index : null);
  }, [pendingSelection, indexedBlocks, rendered, layout, textAtOpen]);

  const layoutRef = useRef(layout);
  layoutRef.current = layout;
  const registerLocalAnchor = useCallback((id: string, blockIndex: number) => {
    setLocalAnchors((current) => ({ ...current, [id]: { blockIndex, text: layoutRef.current } }));
  }, []);

  return { commentsByBlock, orphaned, pendingBlockIndex, registerLocalAnchor };
}


function blockWithMatchingContext(
  blocks: { startOffset: number; endOffset: number }[],
  rendered: QuoteIndex,
  quote: Pick<SelectionCommentData, "quotedText" | "contextBefore" | "contextAfter">,
  preferred: number | null,
): number | null {
  // One matching side is enough: a change right next to the quote (or in the paragraph before it,
  // which the context can reach into) should not move the box. The same words elsewhere match neither.
  const noContext = quote.contextBefore === "" && quote.contextAfter === "";
  let first: number | null = null;
  for (const match of findQuote(rendered, quote)) {
    const before = quote.contextBefore !== "" && match.contextBeforeMatches;
    const after = quote.contextAfter !== "" && match.contextAfterMatches;
    if (!noContext && !before && !after) continue;
    const index = blocks.findIndex((block) => match.start >= block.startOffset && match.start < block.endOffset);
    if (index < 0) continue;
    if (index === preferred) return index;
    first ??= index;
  }
  return first;
}
