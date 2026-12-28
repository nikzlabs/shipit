import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";
import type { Root, RootContent } from "mdast";
import { FRONTMATTER_RE } from "./frontmatter-text.js";

export interface ParsedMarkdownBlock {
  /** Absent for text that parses to no block at all. */
  node?: RootContent;
  source: string;
  /** The text the document viewer shows for the block. */
  textContent: string;
}

const parser = unified().use(remarkParse).use(remarkGfm);

const HOLDS_BLOCKS = new Set(["root", "blockquote", "list", "listItem"]);

function visibleText(node: RootContent | Root): string {
  switch (node.type) {
    case "html":
    case "footnoteDefinition":
      return "";
    case "break":
      return "\n";
    case "table": {
      // Cells beyond the header's are not shown.
      const columns = node.children[0]?.children.length ?? 0;
      return node.children.map((row) => row.children.slice(0, columns).map(visibleText).join("\n")).join("\n");
    }
  }
  if ("value" in node) return node.value;
  if ("children" in node) return node.children.map(visibleText).join(HOLDS_BLOCKS.has(node.type) ? "\n" : "");
  return "";
}

/** Splits a markdown body, without its frontmatter, into the blocks the viewer draws one by one. */
export function parseMarkdownBlocks(body: string): ParsedMarkdownBlock[] {
  const { children } = parser.parse(body);
  if (children.length === 0 && body.trim() !== "") return [{ source: body, textContent: body }];
  // The viewer draws each block alone. That changes a `[text][ref]` defined in another block, which
  // stays as written, and a block whose first line loses its indent.
  const mayHaveDefinitions = /^[ \t>*+\-\d.)]*\[[^\]\n]+\]:/m.test(body);
  return children.map((node) => {
    const source = body.slice(node.position?.start.offset ?? 0, node.position?.end.offset ?? body.length);
    return { node, source, textContent: visibleText(mayHaveDefinitions || (node.position?.start.column ?? 1) > 1 ? parser.parse(source) : node) };
  });
}

export function joinBlockText(blocks: { textContent: string }[]): string {
  return blocks.map((block) => block.textContent).join("\n");
}

/** The text a reader sees in a markdown document, which is what a selection comment quotes. */
export function renderedMarkdownText(content: string): string {
  return joinBlockText(parseMarkdownBlocks(content.replace(FRONTMATTER_RE, "")));
}
