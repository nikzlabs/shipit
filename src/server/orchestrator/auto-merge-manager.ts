import { noteMergePerformed } from "./services/merge-attribution.js";
import type { GitHubAuthManager } from "./github-auth.js";
import type { SessionRunnerInterface } from "./session-runner.js";
import type { PublishedBranch } from "./checkout-durability.js";
import type {
  AutoMergeManagedReason,
  AutoMergeState,
  BranchSyncStatus,
  PrAutoMergeError,
  PrStatusSummary,
} from "../shared/types/github-types.js";

interface ManagedMergeOptions {
  /** The poller could not open the session's clone, for example because it was evicted or archived. */
  checkoutMissing?: boolean;
  /** The commit ShipIt saw on GitHub, complete, before it deleted a clone; kept while no clone is known to have it. */
  publishedBranch?: PublishedBranch;
  archived?: boolean;
  /** Read again just before the merge is sent: false when the session was archived or restored meanwhile. */
  unchanged?: () => boolean;
  /** The commit that `summary.checks` describes, and the head GitHub reports, which can be newer. */
  checkedSha?: string;
  headSha?: string;
}

/** With no clone, or one that archive kept because its work may be incomplete on GitHub, a comparison proves nothing. */
function needsPublishedBranch(opts: ManagedMergeOptions): boolean {
  return opts.checkoutMissing === true || opts.archived === true;
}

/** A hold can be GitHub lagging behind a push; the user is told once it has stood this long. */
export const HOLD_SETTLE_MS = 60_000;

export class AutoMergeManager {
  private states = new Map<string, AutoMergeState>();
  private holds = new Map<string, {
    reason: string;
    since: number;
    told: boolean;
    /** Only a new merge request can end it. */
    refused: boolean;
    undelivered?: string;
  }>();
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
    /**
     * An archived session is in no list that shows its card, so it needs a message of its own.
     * Returns false when no browser got it.
     */
    private readonly onArchivedHold?: (sessionId: string, message: string) => boolean,
  ) {}

  get(sessionId: string): AutoMergeState | undefined {
    return this.states.get(sessionId);
  }

  delete(sessionId: string): void {
    this.states.delete(sessionId);
    this.holds.delete(sessionId);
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
      this.holds.delete(sessionId);
      this.busyLogged.delete(sessionId);
      this.syncLogged.delete(sessionId);
      delete state.completed;
      if (enabled || state.error?.code === "held") delete state.error;
      if (!enabled) {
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

  /** What stops the merge until someone acts, in words for the user. */
  private holdReason(summary: PrStatusSummary, opts: ManagedMergeOptions): string | undefined {
    const published = opts.publishedBranch;
    if (needsPublishedBranch(opts)) {
      const next = opts.archived
        ? "Restore the session and ask the agent to check the pull request."
        : "Open the session, and ShipIt checks again.";
      if (published?.branch !== summary.headBranch) {
        return `ShipIt could not confirm that the branch on GitHub has all of this session's work. ${next}`;
      }
      if (published.sha !== opts.headSha) {
        return "The branch on GitHub changed after ShipIt removed this session's files, so ShipIt cannot confirm that "
          + `it still has all of the session's work. ${next}`;
      }
    } else if (published) {
      return "The branch on GitHub no longer has commits that this session had before ShipIt removed its files. "
        + "Check the pull request, then turn auto-merge off and on again.";
    }
    if (!opts.archived) return undefined;
    if (summary.checks.state === "failure" && opts.checkedSha === opts.headSha) {
      return "Its checks failed, and ShipIt does not fix an archived session. It still merges if the checks pass later. "
        + "To have the agent fix it, restore the session.";
    }
    if (summary.mergeable === "conflicting") {
      return `It conflicts with ${summary.baseBranch}, and ShipIt does not fix an archived session. `
        + "To have the agent fix it, restore the session.";
    }
    return undefined;
  }

  private hold(
    sessionId: string,
    state: AutoMergeState,
    summary: PrStatusSummary,
    reason: string,
    opts: { archived?: boolean; refused?: boolean },
  ): void {
    let hold = this.holds.get(sessionId);
    if (hold?.reason !== reason) {
      hold = { reason, since: Date.now(), told: false, refused: opts.refused === true };
      this.holds.set(sessionId, hold);
    }
    if (hold.told || Date.now() - hold.since < HOLD_SETTLE_MS) return;
    hold.told = true;
    state.error = { code: "held", message: reason, settingsUrl: summary.prUrl };
    this.onChange(sessionId);
    if (!opts.archived || !this.onArchivedHold) return;
    const message = `Auto-merge could not merge pull request #${summary.prNumber}. ${reason}`;
    if (!this.onArchivedHold(sessionId, message)) hold.undelivered = message;
  }

  /** For a browser that connects now; a hold that ended meanwhile is not in it. */
  takeUndeliveredHolds(): { sessionId: string; message: string }[] {
    const taken: { sessionId: string; message: string }[] = [];
    for (const [sessionId, hold] of this.holds) {
      if (hold.undelivered === undefined) continue;
      taken.push({ sessionId, message: hold.undelivered });
      delete hold.undelivered;
    }
    return taken;
  }

  private endHold(sessionId: string, state: AutoMergeState): void {
    this.holds.delete(sessionId);
    if (state.error?.code !== "held") return;
    delete state.error;
    this.onChange(sessionId);
  }

  async handleManaged(
    sessionId: string,
    summary: PrStatusSummary,
    owner: string,
    repo: string,
    opts: ManagedMergeOptions = {},
  ): Promise<void> {
    const mergeState = this.states.get(sessionId);
    if (!mergeState?.enabled || !mergeState.managed) return;

    if (mergeState.completed) return;

    const reason = this.holdReason(summary, opts);
    if (reason) {
      if (this.holds.get(sessionId)?.reason !== reason) {
        console.log(`[auto-merge] Holding merge of PR #${summary.prNumber} (${owner}/${repo}) for ${sessionId}: ${reason}`);
      }
      this.hold(sessionId, mergeState, summary, reason, { archived: opts.archived });
      return;
    }
    // GitHub works out a conflict again whenever the base moves; until then nothing says that it ended.
    if (summary.mergeable !== "unknown" && !this.holds.get(sessionId)?.refused) this.endHold(sessionId, mergeState);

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
    if (this.resolveSync && !needsPublishedBranch(opts)) {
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
      || mergeState.mergeMethod !== mergeMethod || this.sessionBusy(sessionId) || opts.unchanged?.() === false;
    if (withdrawn()) return;

    const result = await this.githubAuth.mergePullRequest(
      owner, repo, summary.prNumber, mergeMethod, opts.checkedSha ?? (needsPublishedBranch(opts) ? opts.headSha : undefined),
      () => (withdrawn() ? "The merge was held back: auto-merge changed, or the session is busy." : null),
    );

    if (result.success) {
      // Keep enabled until the merged poll arrives, or the open PR briefly asks for attention.
      mergeState.completed = true;
      this.holds.delete(sessionId);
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
    } else if (!withdrawn() && opts.archived) {
      this.hold(sessionId, mergeState, summary, `GitHub refused the merge: ${result.message}`, { archived: true, refused: true });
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
