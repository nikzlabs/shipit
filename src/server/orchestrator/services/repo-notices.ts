import type { RepoNotice } from "../../shared/types.js";
import type { RepoStore } from "../repo-store.js";
import { ServiceError } from "./types.js";

type Broadcast = (event: string, data: unknown) => void;

/**
 * Turns the outcomes of a repository's background tasks into notices for the user
 * (docs/358-repo-attention-notice). A task reports only a cause the user can fix; for any
 * other failure it reports nothing, which leaves an existing notice as it is.
 */
export class RepoNoticeReporter {
  private seenOnce = new Map<string, string>();

  constructor(
    private readonly repoStore: RepoStore,
    private readonly sseBroadcast: Broadcast,
  ) {}

  /** The first failure only counts; the notice appears when the same problem is met again. */
  failed(repoUrl: string, notice: RepoNotice): void {
    const key = `${notice.source} ${repoUrl}`;
    if (!this.repoStore.hasNotice(repoUrl, notice.source) && this.seenOnce.get(key) !== notice.problem) {
      this.seenOnce.set(key, notice.problem);
      return;
    }
    this.seenOnce.delete(key);
    if (this.repoStore.setNotice(repoUrl, notice)) this.broadcast();
  }

  resolved(repoUrl: string, source: RepoNotice["source"]): void {
    this.seenOnce.delete(`${source} ${repoUrl}`);
    if (this.repoStore.clearNotice(repoUrl, source)) this.broadcast();
  }

  private broadcast(): void {
    this.sseBroadcast("repo_list", { repos: this.repoStore.list() });
  }
}

export function dismissRepoNotice(
  deps: { repoStore: RepoStore; sseBroadcast: Broadcast },
  body: { url?: unknown; source?: unknown; problem?: unknown } | undefined,
): void {
  const { url, source, problem } = body ?? {};
  if (typeof url !== "string" || typeof source !== "string" || typeof problem !== "string") {
    throw new ServiceError(400, "'url', 'source' and 'problem' must be strings");
  }
  if (deps.repoStore.dismissNotice(url, source, problem)) {
    deps.sseBroadcast("repo_list", { repos: deps.repoStore.list() });
  }
}
