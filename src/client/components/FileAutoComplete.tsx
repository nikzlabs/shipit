import { useState, useRef, useCallback } from "react";
import { useEventListener } from "../hooks/useEventListener.js";
import { FileIcon } from "@phosphor-icons/react";
import { PopoverContent } from "./ui/popover.js";
import type { FileTreeNode } from "../../server/shared/types.js";
import { isImeKeydown } from "../utils/ime.js";

export interface FileAutoCompleteProps {
  /** Query text after the @ sigil. */
  query: string;
  fileTree: FileTreeNode[];
  onSelect: (filePath: string) => void;
  onDismiss: () => void;
  /** Absolute paths under /uploads. */
  uploadPaths?: string[];
}

function flattenTree(nodes: FileTreeNode[]): string[] {
  const result: string[] = [];
  function walk(list: FileTreeNode[]) {
    for (const node of list) {
      if (node.type === "file") {
        result.push(node.path);
      }
      if (node.children) {
        walk(node.children);
      }
    }
  }
  walk(nodes);
  return result;
}

function filterFiles(allFiles: string[], query: string): string[] {
  if (!query) return allFiles.slice(0, 20);
  const lower = query.toLowerCase();
  return allFiles.filter((f) => f.toLowerCase().includes(lower)).slice(0, 20);
}

export function FileAutoComplete({
  query,
  fileTree,
  onSelect,
  onDismiss,
  uploadPaths = [],
}: FileAutoCompleteProps) {
  const [selectedIndex, setSelectedIndex] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);

  const allFiles = [...flattenTree(fileTree), ...uploadPaths];
  const matches = filterFiles(allFiles, query);

  const prevQueryRef = useRef(query);
  const lastIndex = Math.max(matches.length - 1, 0);
  if (prevQueryRef.current !== query) {
    prevQueryRef.current = query;
    setSelectedIndex(0);
  } else if (selectedIndex > lastIndex) {
    // Matches can disappear under an unchanged query, for example when the agent deletes a file.
    setSelectedIndex(lastIndex);
  }

  const scrollSelectedIntoView = useCallback((index: number) => {
    const el = listRef.current?.children[index] as HTMLElement | undefined;
    el?.scrollIntoView({ block: "nearest" });
  }, []);

  const handleKeyDown = useCallback(
    (e: KeyboardEvent) => {
      if (isImeKeydown(e)) return;
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setSelectedIndex((prev) => {
          const next = Math.min(prev + 1, lastIndex);
          scrollSelectedIntoView(next);
          return next;
        });
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        setSelectedIndex((prev) => {
          const next = Math.max(prev - 1, 0);
          scrollSelectedIntoView(next);
          return next;
        });
      } else if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        if (matches.length > 0) {
          onSelect(matches[selectedIndex]);
        }
      } else if (e.key === "Escape") {
        e.preventDefault();
        onDismiss();
      }
    },
    [matches, lastIndex, selectedIndex, onSelect, onDismiss, scrollSelectedIntoView],
  );

  useEventListener(window, "keydown", handleKeyDown);

  if (matches.length === 0) {
    return (
      <PopoverContent
        side="top"
        align="start"
        className="p-2 text-xs text-(--color-text-secondary)"
        style={{ width: "var(--radix-popover-trigger-width)" }}
        onOpenAutoFocus={(e) => e.preventDefault()}
        onCloseAutoFocus={(e) => e.preventDefault()}
        data-testid="file-autocomplete"
      >
        No matching files
      </PopoverContent>
    );
  }

  return (
    <PopoverContent
      side="top"
      align="start"
      className="max-h-48 overflow-y-auto p-0"
      style={{ width: "var(--radix-popover-trigger-width)" }}
      onOpenAutoFocus={(e) => e.preventDefault()}
      onCloseAutoFocus={(e) => e.preventDefault()}
      data-testid="file-autocomplete"
      ref={listRef}
    >
      {matches.map((filePath, i) => (
        <button
          key={filePath}
          className={`flex items-center gap-2 w-full text-left px-3 py-1.5 text-xs transition-colors ${
            i === selectedIndex
              ? "bg-(--color-accent-subtle) text-(--color-text-link)"
              : "text-(--color-text-primary) hover:bg-(--color-bg-hover)"
          }`}
          onClick={() => onSelect(filePath)}
          onMouseEnter={() => setSelectedIndex(i)}
          data-testid="file-autocomplete-item"
        >
          <FileIcon size={14} className="shrink-0 text-(--color-text-secondary)" />
          <span className="truncate">{filePath}</span>
        </button>
      ))}
    </PopoverContent>
  );
}
