import type { Dirent } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import type { FileTreeNode } from "./types.js";

import { isBuildOutputDir } from "./build-output-dir.js";
import { isWorkspaceSkipDir, WORKSPACE_HIDDEN_FILES } from "./fs-constants.js";

export async function scanFileTree(dir: string, prefix = ""): Promise<FileTreeNode[]> {
  return buildNodes(dir, await readEntries(dir), prefix);
}

async function readEntries(dir: string): Promise<Dirent[]> {
  try {
    return await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

async function buildNodes(dir: string, entries: Dirent[], prefix: string): Promise<FileTreeNode[]> {
  const dirs: FileTreeNode[] = [];
  const files: FileTreeNode[] = [];

  for (const entry of entries) {
    if (isWorkspaceSkipDir(entry.name)) continue;
    if (WORKSPACE_HIDDEN_FILES.has(entry.name)) continue;

    const relativePath = prefix ? `${prefix}/${entry.name}` : entry.name;

    if (entry.isDirectory()) {
      const childDir = path.join(dir, entry.name);
      const childEntries = await readEntries(childDir);
      if (isBuildOutputDir(childDir, childEntries)) continue;
      const children = await buildNodes(childDir, childEntries, relativePath);
      dirs.push({
        name: entry.name,
        path: relativePath,
        type: "directory",
        children,
      });
    } else {
      files.push({
        name: entry.name,
        path: relativePath,
        type: "file",
      });
    }
  }

  dirs.sort((a, b) => a.name.localeCompare(b.name));
  files.sort((a, b) => a.name.localeCompare(b.name));

  return [...dirs, ...files];
}
