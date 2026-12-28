import type { RootContent } from "mdast";
import { parseMarkdownBlocks } from "../../../../server/shared/markdown-blocks.js";

export type BlockSpacing = "lg" | "md" | "sm";

export interface MarkdownBlock {
  source: string;
  textContent: string;
  topSpacing: BlockSpacing;
}

export const TOP_MARGIN_CLASS: Record<BlockSpacing, string> = {
  lg: "mt-6",
  md: "mt-4",
  sm: "mt-2",
};

export function topSpacingFor(node: RootContent): BlockSpacing {
  if (node.type === "heading") {
    return node.depth <= 2 ? "lg" : "md";
  }
  if (node.type === "paragraph") return "sm";
  return "md";
}

export function splitIntoTopLevelBlocks(content: string): MarkdownBlock[] {
  return parseMarkdownBlocks(content).map(({ node, source, textContent }) => ({
    source,
    textContent,
    topSpacing: node ? topSpacingFor(node) : "md",
  }));
}
