// eslint-disable-next-line no-restricted-imports -- useEffect: selection listener + DOM measurement, CSS Custom Highlight painting
import { useState, useEffect, type Dispatch, type RefObject, type SetStateAction } from "react";
import type { PendingSelection, SelectionSnapshot } from "../types.js";

const HIGHLIGHT_NAME = "shipit-pending-comment";

function blockIndexForNode(node: Node, container: HTMLElement): number | null {
  const element = node.nodeType === Node.ELEMENT_NODE
    ? node as Element
    : node.parentElement;
  const block = element?.closest("[data-markdown-block-index]");
  if (!block || !container.contains(block)) return null;
  const raw = block.getAttribute("data-markdown-block-index");
  if (raw === null) return null;
  const index = Number.parseInt(raw, 10);
  return Number.isFinite(index) ? index : null;
}

function readSelection(container: HTMLElement | null): SelectionSnapshot | null {
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || !container || sel.rangeCount === 0) return null;
  const range = sel.getRangeAt(0);
  if (!container.contains(range.commonAncestorContainer)) return null;
  const copiedText = sel.toString();
  if (!copiedText.trim()) return null;
  const rects = Array.from(range.getClientRects()).filter(
    (r) => r.width > 0 || r.height > 0,
  );
  if (rects.length === 0) return null;
  const blockIndex = blockIndexForNode(range.endContainer, container);
  if (blockIndex === null) return null;
  return {
    first: rects[0],
    last: rects[rects.length - 1],
    copiedText,
    range: range.cloneRange(),
    blockIndex,
  };
}

export function useMarkdownSelection(
  containerRef: RefObject<HTMLDivElement | null>,
  pendingSelection: PendingSelection | null,
): {
  snapshot: SelectionSnapshot | null;
  setSnapshot: Dispatch<SetStateAction<SelectionSnapshot | null>>;
} {
  const [snapshot, setSnapshot] = useState<SelectionSnapshot | null>(null);

  // eslint-disable-next-line no-restricted-syntax -- selection event subscription on document
  useEffect(() => {
    if (pendingSelection) {
      setSnapshot(null);
      return;
    }
    const handler = () => setSnapshot(readSelection(containerRef.current));
    document.addEventListener("selectionchange", handler);
    return () => document.removeEventListener("selectionchange", handler);
  }, [pendingSelection, containerRef]);

  // Keep the range visible after focus moves to the comment input.
  // eslint-disable-next-line no-restricted-syntax -- not a data effect; registers a side-effecting CSS highlight
  useEffect(() => {
    if (!pendingSelection) return;
    const HighlightCtor = (
      globalThis as { Highlight?: new (...ranges: Range[]) => unknown }
    ).Highlight;
    const highlights = (
      globalThis as { CSS?: { highlights?: Map<string, unknown> } }
    ).CSS?.highlights;
    if (!HighlightCtor || !highlights) return;
    const highlight = new HighlightCtor(pendingSelection.range);
    highlights.set(HIGHLIGHT_NAME, highlight);
    return () => {
      highlights.delete(HIGHLIGHT_NAME);
    };
  }, [pendingSelection]);

  return { snapshot, setSnapshot };
}
