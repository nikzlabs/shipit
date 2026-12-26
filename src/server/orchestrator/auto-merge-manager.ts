import { noteMergePerformed } from "./services/merge-attribution.js";
import type { GitHubAuthManager } from "./github-auth.js";
import type { SessionRunnerInterface } from "./session-runner.js";
import type {
  AutoMergeManagedReason,
  AutoMergeState,
  BranchSyncStatus,
  PrAutoMergeError,
  PrStatusSummary,
} from "../shared/types/github-types.js";

export class AutoMergeManager {
  private states = new Map<string, AutoMergeState>();
  private busyLogged = new Set<string>();
  private syncLogged = new Set<string>();

  constructor(
    private readonly githubAuth: GitHubAuthManager,
    private readonly onChange: (sessionId: string) => void,
    private readonly getRunner?: (sessionId: string) => SessionRunnerInterface | undefined,
    private readonly resolveSync?: (
      sessionId: string,
      headBranch: string,
    ) => Promise<BranchSyncStatus | undefined>,
  ) {}

  get(sessionId: string): AutoMergeState | undefined {
    return this.states.get(sessionId);
  }

  delete(sessionId: string): void {
    this.states.delete(sessionId);
    this.busyLogged.delete(sessionId);
    this.syncLogged.delete(sessionId);
  }

  setEnabled(sessionId: string, enabled: boolean): AutoMergeState {
    let state = this.states.get(sessionId);
    if (!state) {
      state = { enabled, mergeMethod: "squash" };
      this.states.set(sessionId, state);
    } else {
      state.enabled = enabled;
      delete state.followsGitHub;
      this.busyLogged.delete(sessionId);
      this.syncLogged.delete(sessionId);
      delete state.completed;
      if (enabled) {
        delete state.error;
      } else {
        state.managed = false;
        delete state.managedReason;
        delete state.settingsUrl;
        delete state.reason;
      }
    }

    this.onChange(sessionId);
    return state;
  }

  /** The state is only in memory, so after a restart GitHub can hold an auto-merge that ShipIt does not know. */
  syncNative(
    sessionId: string,
    armed: { mergeMethod: AutoMergeState["mergeMethod"]; pr: NonNullable<AutoMergeState["nativePr"]> } | undefined,
  ): void {
    const state = this.states.get(sessionId);
    if (state && !state.followsGitHub) {
      // The user can turn it on here before the first poll; turning it off must still reach GitHub.
      if (armed && state.enabled) state.nativePr = armed.pr;
      return;
    }
    // Without a state, "off" is recorded too: a browser that stayed open can still show "on".
    if (
      state?.enabled === Boolean(armed)
      && state.nativePr?.number === armed?.pr.number
      && (!armed || state.mergeMethod === armed.mergeMethod)
    ) return;

    this.states.set(sessionId, {
      enabled: Boolean(armed),
      mergeMethod: armed?.mergeMethod ?? state?.mergeMethod ?? "squash",
      nativePr: armed?.pr,
      followsGitHub: true,
    });
    this.onChange(sessionId);
  }

  setManaged(
    sessionId: string,
    managed: boolean,
    opts: { settingsUrl?: string; reason?: string; managedReason?: AutoMergeManagedReason } = {},
  ): void {
    const managedReason = managed ? opts.managedReason ?? "native-unavailable" : undefined;
    let state = this.states.get(sessionId);
    if (!state) {
      state = {
        enabled: false,
        mergeMethod: "squash",
        managed,
        managedReason,
        settingsUrl: opts.settingsUrl,
        reason: opts.reason,
      };
      this.states.set(sessionId, state);
    } else {
      state.managed = managed;
      delete state.followsGitHub;
      state.managedReason = managedReason;
      state.settingsUrl = opts.settingsUrl;
      state.reason = opts.reason;
    }

    this.onChange(sessionId);
  }

  setError(sessionId: string, error: PrAutoMergeError): void {
    let state = this.states.get(sessionId);
    if (!state) {
      state = { enabled: false, mergeMethod: "squash", error };
      this.states.set(sessionId, state);
    } else {
      state.error = error;
    }

    this.onChange(sessionId);
  }

  setMergeMethod(sessionId: string, method: "squash" | "merge" | "rebase"): void {
    let state = this.states.get(sessionId);
    if (!state) {
      state = { enabled: false, mergeMethod: method, followsGitHub: true };
      this.states.set(sessionId, state);
    } else {
      state.mergeMethod = method;
      if (state.enabled) delete state.followsGitHub;
    }

    this.onChange(sessionId);
  }

  /** agentBusy covers post-turn commits and pushes; the session hold covers branch rewrites. */
  private sessionBusy(sessionId: string): boolean {
    const runner = this.getRunner?.(sessionId);
    return Boolean(runner?.agentBusy || runner?.sessionHold);
  }

  /**
   * `opts.checkoutMissing`: the poller could not open the session's clone (for example, evicted or archived).
   * It holds the merge, because without a clone `branchSync` is undefined, which the poll-time gate below reads as
   * "don't block", so unpushed commits could be left out of the merge.
   */
  async handleManaged(
    sessionId: string,
    summary: PrStatusSummary,
    owner: string,
    repo: string,
    opts: {
      checkoutMissing?: boolean;
      /** The commit that `summary.checks` describes, and the head GitHub reports, which can be newer. */
      checkedSha?: string;
      headSha?: string;
    } = {},
  ): Promise<void> {
    const mergeState = this.states.get(sessionId);
    if (!mergeState?.enabled || !mergeState.managed) return;

    if (mergeState.completed) return;

    if (opts.checkoutMissing) {
      if (!this.syncLogged.has(sessionId)) {
        this.syncLogged.add(sessionId);
        console.log(
          `[auto-merge] Holding merge of PR #${summary.prNumber} (${owner}/${repo}) for ${sessionId}:`
          + " the session's checkout is not on disk, so its branch cannot be verified against GitHub",
        );
      }
      return;
    }

    if (summary.checks.state !== "success" && summary.checks.state !== "none") return;
    if (opts.checkedSha && opts.headSha && opts.checkedSha !== opts.headSha) return;

    if (
      summary.reviewDecision === "review_required" ||
      summary.reviewDecision === "changes_requested"
    ) {
      return;
    }

    if (summary.mergeable === "conflicting") {
      if (mergeState.error) {
        delete mergeState.error;
        this.onChange(sessionId);
      }
      return;
    }

    if (summary.mergeable !== "mergeable") return;

    // A failed push can leave unshipped commits after agentBusy clears.
    const syncState = summary.branchSync?.state;
    if (syncState === "ahead" || syncState === "diverged") {
      if (!this.syncLogged.has(sessionId)) {
        this.syncLogged.add(sessionId);
        console.log(
          `[auto-merge] Holding merge of PR #${summary.prNumber} (${owner}/${repo}) for ${sessionId}:`
          + ` local branch is ${syncState} of ${summary.headBranch} on GitHub`,
        );
      }
      return;
    }
    this.syncLogged.delete(sessionId);

    if (this.sessionBusy(sessionId)) {
      if (!this.busyLogged.has(sessionId)) {
        this.busyLogged.add(sessionId);
        console.log(
          `[auto-merge] Holding merge of PR #${summary.prNumber} (${owner}/${repo}) for ${sessionId}: agent busy`,
        );
      }
      return;
    }
    this.busyLogged.delete(sessionId);

    const { mergeMethod } = mergeState;
    // Fetch before merging: another clone can move the remote without updating our tracking ref.
    if (this.resolveSync) {
      const fresh = await this.resolveSync(sessionId, summary.headBranch)
        .catch(() => undefined);
      // Unlike at the poll-time gate, no answer holds the merge: a failed fetch gives none, and the same
      // outage can have kept commits from being pushed. A merge cannot be undone; a later poll tries again.
      if (!fresh) {
        console.log(
          `[auto-merge] Holding merge of PR #${summary.prNumber} (${owner}/${repo}) for ${sessionId}:`
          + ` the branch could not be compared with ${summary.headBranch} on GitHub`,
        );
        return;
      }
      if (fresh.state !== "in-sync" && fresh.state !== "behind") {
        console.log(
          `[auto-merge] Holding merge of PR #${summary.prNumber} (${owner}/${repo}) for ${sessionId}:`
          + ` the branch is ${fresh.state} of ${summary.headBranch} on GitHub (verified against the remote)`,
        );
        return;
      }
    }

    // The user can change auto-merge, or a turn can start, during the awaits before the merge is sent.
    const withdrawn = (): boolean =>
      this.states.get(sessionId) !== mergeState || !mergeState.enabled || !mergeState.managed
      || mergeState.mergeMethod !== mergeMethod || this.sessionBusy(sessionId);
    if (withdrawn()) return;

    const result = await this.githubAuth.mergePullRequest(
      owner, repo, summary.prNumber, mergeMethod, opts.checkedSha,
      () => (withdrawn() ? "The merge was held back: auto-merge changed, or the session is busy." : null),
    );

    if (result.success) {
      // Keep enabled until the merged poll arrives, or the open PR briefly asks for attention.
      mergeState.completed = true;
      delete mergeState.error;
      noteMergePerformed(owner, repo, summary.prNumber);
      console.log(
        `[auto-merge] Merged PR #${summary.prNumber} (${owner}/${repo}) for ${sessionId}`
        + ` via managed merge (${mergeState.mergeMethod}, reason=${mergeState.managedReason ?? "native-unavailable"})`,
      );
      // A turn can start during the awaited merge; report why its later push will be refused.
      if (this.getRunner?.(sessionId)?.agentBusy) {
        console.warn(
          `[auto-merge] PR #${summary.prNumber} for ${sessionId} merged as a turn began`
          + " — later commits will be refused by merged-push-guard",
        );
      }
      this.onChange(sessionId);
    } else if (!withdrawn()) {
      mergeState.error = {
        code: "no_branch_protection",
        message: result.message,
        settingsUrl: summary.prUrl,
      };
      this.onChange(sessionId);
    }
  }
}
