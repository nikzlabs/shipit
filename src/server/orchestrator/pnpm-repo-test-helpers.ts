import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { gitArgsWithHooksDisabled } from "../shared/git-hooks-args.js";
import { gitSpawnOverridesForTree } from "../shared/git-tree-uid.js";

function git(dir: string, ...args: string[]): string {
  return execFileSync("git", gitArgsWithHooksDisabled(["-C", dir, ...args]), {
    encoding: "utf8",
    ...gitSpawnOverridesForTree(dir),
  }).trim();
}

export function makeRepo(files: Record<string, string>): { dir: string; commit: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pnpm-repo-"));
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "user.email", "test@ship-it.ai");
  git(dir, "config", "user.name", "test");
  for (const [rel, text] of Object.entries(files)) {
    const p = path.join(dir, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, text);
  }
  git(dir, "add", "-A", "-f");
  git(dir, "commit", "-q", "-m", "seed");
  return { dir, commit: git(dir, "rev-parse", "HEAD") };
}
