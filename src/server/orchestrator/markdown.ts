import fs from "node:fs/promises";
import path from "node:path";
import { parse as parseYaml } from "yaml";

import { parseIssuePointers } from "../shared/doc-issue-pointers.js";
import { compareDocsByRecency } from "../shared/doc-sort.js";
import { openWithinRoot } from "./session-file-open.js";
import { isWorkspaceSkipDir } from "../shared/fs-constants.js";
import type { DocEntry } from "../shared/types.js";

const FRONTMATTER_RE = /^---\s*\n([\s\S]*?)\n---/;

// Frontmatter that does not close within this window is not read at all.
const FRONTMATTER_READ_BYTES = 8192;

function extractFrontmatter(content: string): string | undefined {
  return FRONTMATTER_RE.exec(content)?.[1];
}

function parseFrontmatterFields(
  content: string,
): {
  issues?: string[];
  title?: string;
  description?: string;
} {
  const fm = extractFrontmatter(content);
  if (!fm) return {};

  const issues = parseIssuePointers(fm);

  return {
    issues: issues.length > 0 ? issues : undefined,
    title: textField(/^title:(.*)$/m.exec(fm)?.[1]),
    description: textField(/^description:(.*)$/m.exec(fm)?.[1]),
  };
}

function textField(raw = ""): string | undefined {
  const value = raw.trim();
  if (!/^["']/.test(value)) return value || undefined;
  try {
    const parsed: unknown = parseYaml(value);
    return typeof parsed === "string" ? parsed.trim() || undefined : value;
  } catch {
    return value;
  }
}

const GENERIC_FILENAMES = new Set(["plan", "checklist", "readme", "index"]);

const CHECKBOX_RE = /^[ \t]*[-*+]\s+\[([ xX])\]\s/gm;

export function parseChecklistProgress(content: string): { total: number; done: number } {
  let total = 0;
  let done = 0;
  for (const m of content.matchAll(CHECKBOX_RE)) {
    total++;
    if (m[1].toLowerCase() === "x") done++;
  }
  return { total, done };
}

function kebabToTitle(name: string): string {
  const stripped = name.replace(/^\d+-/, "");
  if (!stripped) return name;
  return stripped
    .split("-")
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(" ");
}

function titleFromPath(relativePath: string): string {
  const basename = path.basename(relativePath, ".md");
  if (GENERIC_FILENAMES.has(basename.toLowerCase())) {
    const dir = path.dirname(relativePath);
    if (dir && dir !== ".") {
      return kebabToTitle(path.basename(dir));
    }
  }
  return kebabToTitle(basename);
}

async function readMarkdownEntry(
  root: string,
  fullPath: string,
  relativePath: string,
  basename: string,
): Promise<DocEntry> {
  let issues: string[] | undefined;
  let title: string | undefined;
  let description: string | undefined;
  let modifiedAt: string | undefined;
  let checklist: { total: number; done: number } | undefined;

  const isChecklist = basename.toLowerCase() === "checklist.md";

  try {
    const handle = await openWithinRoot(root, path.relative(root, fullPath));
    try {
      const stat = await handle.stat();
      if (stat.isFile()) {
        let content: string;
        if (isChecklist) {
          content = (await handle.readFile()).toString("utf-8");
        } else {
          const buf = Buffer.alloc(FRONTMATTER_READ_BYTES);
          const { bytesRead } = await handle.read(buf, 0, FRONTMATTER_READ_BYTES, 0);
          content = buf.toString("utf-8", 0, bytesRead);
        }
        const fields = parseFrontmatterFields(content);
        issues = fields.issues;
        title = fields.title;
        description = fields.description;
        if (isChecklist) {
          const progress = parseChecklistProgress(content);
          if (progress.total > 0) checklist = progress;
        }
        modifiedAt = stat.mtime.toISOString();
      }
    } finally {
      await handle.close().catch(() => {});
    }
  } catch {
    // Can't read file, or it leads outside the scan root — skip frontmatter parsing
  }

  return {
    path: relativePath,
    issues,
    title: title ?? titleFromPath(relativePath),
    description,
    modifiedAt,
    checklist,
  };
}

async function scanMarkdownFiles(root: string, dir: string, prefix: string): Promise<DocEntry[]> {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const results: DocEntry[] = [];

  for (const entry of entries) {
    if (isWorkspaceSkipDir(entry.name)) continue;
    const relativePath = prefix ? `${prefix}/${entry.name}` : entry.name;
    const fullPath = path.join(dir, entry.name);

    if (entry.isDirectory()) {
      results.push(...await scanMarkdownFiles(root, fullPath, relativePath));
    } else if (entry.name.endsWith(".md")) {
      results.push(await readMarkdownEntry(root, fullPath, relativePath, entry.name));
    }
  }

  return results;
}

export async function findMarkdownFiles(dir: string, prefix = ""): Promise<DocEntry[]> {
  const results = await scanMarkdownFiles(dir, dir, prefix);

  // The viewer hides a plan's sibling checklist, so show its progress on the plan.
  const progressByDir = new Map<string, { total: number; done: number }>();
  for (const e of results) {
    if (!e.checklist) continue;
    const base = e.path.slice(e.path.lastIndexOf("/") + 1).toLowerCase();
    if (base === "checklist.md") {
      progressByDir.set(path.dirname(e.path), e.checklist);
    }
  }
  for (const e of results) {
    if (e.checklist) continue;
    const base = e.path.slice(e.path.lastIndexOf("/") + 1).toLowerCase();
    if (base !== "plan.md") continue;
    const progress = progressByDir.get(path.dirname(e.path));
    if (progress) e.checklist = progress;
  }

  return results.sort((a, b) => compareDocsByRecency(a.path, b.path));
}
