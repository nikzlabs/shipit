import { RepoGit } from "../repo-git.js";
import type { SessionManager } from "../sessions.js";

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
