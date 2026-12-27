import { parseIssuePointers } from "../../server/shared/doc-issue-pointers.js";
import { frontmatterText } from "../../server/shared/frontmatter-text.js";

const FRONTMATTER_RE = /^---\s*\n([\s\S]*?)\n---\s*\n?/;

export interface ParsedFrontmatter {

  body: string;

  hasFrontmatter: boolean;

  issues: string[];
  description?: string;

  extras: { key: string; value: string }[];
}

/**
 * Parse a YAML frontmatter block from the start of a markdown document and
 * return the typed fields plus the body with the block stripped. Mirrors the
 * server-side parser in `src/server/orchestrator/markdown.ts` — kept narrow
 * (regex-based, no YAML dep) because the frontmatter we render is shallow
 * `key: value` pairs.
 */
export function parseFrontmatter(content: string): ParsedFrontmatter {
  const match = FRONTMATTER_RE.exec(content);
  if (!match) {
    return { body: content, hasFrontmatter: false, issues: [], extras: [] };
  }

  const block = match[1];
  const body = content.slice(match[0].length);

  let description: string | undefined;
  const extras: { key: string; value: string }[] = [];

  for (const line of block.split("\n")) {
    const fieldMatch = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (!fieldMatch) continue;
    const key = fieldMatch[1].trim();
    const value = frontmatterText(fieldMatch[2]);
    if (!value) continue;

    if (key === "description") {
      description = value;
    } else if (key === "title" || key === "issue") {
      // The heading displays the title; parseIssuePointers reads the issues.
    } else {
      extras.push({ key, value });
    }
  }

  return { body, hasFrontmatter: true, issues: parseIssuePointers(block), description, extras };
}
