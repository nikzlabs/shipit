import fs from "node:fs";
import path from "node:path";
import { execSync } from "node:child_process";
import { RepoGit } from "../repo-git.js";
import type { SessionManager } from "../sessions.js";

export async function makeSeededRemote(tmpDir: string) {
  const seedDir = path.join(tmpDir, "seed");
  fs.mkdirSync(seedDir, { recursive: true });
  execSync("git init -b main", { cwd: seedDir, stdio: "ignore" });
  execSync("git config user.email test@example.com", { cwd: seedDir, stdio: "ignore" });
  execSync("git config user.name Test", { cwd: seedDir, stdio: "ignore" });
  fs.writeFileSync(path.join(seedDir, "README.md"), "# test\n");
  execSync("git add . && git commit -m init --no-gpg-sign", { cwd: seedDir, stdio: "ignore" });
  const remoteDir = path.join(tmpDir, "remote.git");
  execSync(`git clone --bare ${seedDir} ${remoteDir}`, { stdio: "ignore" });
  const remoteUrl = `file://${remoteDir}`;

  const cacheDir = path.join(tmpDir, "cache");
  fs.mkdirSync(cacheDir, { recursive: true });
  await new RepoGit(cacheDir).cloneBare(remoteUrl);
  return { seedDir, remoteUrl, cacheDir };
}

export function recordViewedAtClone(sessionManager: SessionManager, id: string) {
  let viewedAt: string | undefined;
  const createRepoGit = (dir: string): RepoGit => {
    const git = new RepoGit(dir);
    const cloneFromCache = git.cloneFromCache.bind(git);
    git.cloneFromCache = (...args) => {
      viewedAt = sessionManager.get(id)?.lastViewedAt;
      return cloneFromCache(...args);
    };
    return git;
  };
  return { createRepoGit, viewedAtClone: () => viewedAt };
}
