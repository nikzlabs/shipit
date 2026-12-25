// The base branch before a PR exists. `RepoInfo.defaultBranch` is resolved on the server
// (services/repo-default-branch.ts).

import type { RepoInfo } from "../../server/shared/types.js";
import { useRepoStore } from "../stores/repo-store.js";
import { useSessionStore } from "../stores/session-store.js";

export const FALLBACK_DEFAULT_BRANCH = "main";

export function normalizeRepoUrl(u: string): string {
  return u.trim().toLowerCase().replace(/\/+$/, "").replace(/\.git$/, "");
}

export function findRepoByUrl(
  repos: RepoInfo[],
  url: string | undefined,
): RepoInfo | undefined {
  if (!url?.trim()) return undefined;
  const key = normalizeRepoUrl(url);
  return repos.find((r) => normalizeRepoUrl(r.url) === key);
}

export function resolveDefaultBranch(
  repos: RepoInfo[],
  remoteUrl: string | undefined,
): string {
  return findRepoByUrl(repos, remoteUrl)?.defaultBranch ?? FALLBACK_DEFAULT_BRANCH;
}

export function useSessionDefaultBranch(sessionId: string | undefined): string {
  const remoteUrl = useSessionStore((s) =>
    sessionId ? s.sessions.find((sess) => sess.id === sessionId)?.remoteUrl : undefined,
  );
  const repos = useRepoStore((s) => s.repos);
  return resolveDefaultBranch(repos, remoteUrl);
}

/**
 * Check this before showing {@link FALLBACK_DEFAULT_BRANCH}: a session without a remote, or an
 * ops or sandbox session (docs/128, docs/211), has no base to be behind.
 */
export function useSessionHasBaseBranch(sessionId: string | undefined): boolean {
  return useSessionStore((s) => {
    if (!sessionId) return false;
    const session = s.sessions.find((sess) => sess.id === sessionId);
    if (!session?.remoteUrl) return false;
    return session.kind !== "ops" && session.kind !== "sandbox";
  });
}
