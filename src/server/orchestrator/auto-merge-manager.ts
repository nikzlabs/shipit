import { randomUUID } from "node:crypto";
import { noteMergePerformed } from "./services/merge-attribution.js";
import type { GitHubAuthManager } from "./github-auth.js";
import type { MergeCheckFailure, MergeCheckGate, MergeCheckGatekeeper } from "./services/merge-check.js";
import type { SessionRunnerInterface } from "./session-runner.js";
import type { PublishedBranch } from "./checkout-durability.js";
import type {
  AutoMergeManagedReason,
  AutoMergeState,
  BranchSyncStatus,
  PrAutoMergeError,
  PrStatusSummary,
} from "../shared/types/github-types.js";

export interface ManagedOptions {
  /** Without it, the merge belongs to the first open pull request that a poll finds. */
  prNumber?: number;
  settingsUrl?: string;
  reason?: string;
  managedReason?: AutoMergeManagedReason;
}

interface ManagedMergeOptions {
  /** The session was evicted, or the poller could not open its clone. */
  checkoutMissing?: boolean;
  /** The commit ShipIt saw on GitHub, complete, before it deleted the clone. */
  publishedBranch?: PublishedBranch;
  archived?: boolean;
  /** Read again just before the merge is sent: false when the session was archived or restored meanwhile. */
  unchanged?: () => boolean;
  /** The commit that `summary.checks` describes, and the head GitHub reports, which can be newer. */
  checkedSha?: string;
  headSha?: string;
  workspaceDir?: string;
}

type HoldKind = "unverified" | "checks" | "conflict" | "review" | "refused" | "other-pr" | "uncommitted" | "unknown" | "uncompared" | "unchecked";
interface HoldReason { kind: HoldKind; text: string }

/**
 * What a restart keeps of a merge that waits for ShipIt. Not `error`, which the next poll finds again, and not `completed`,
 * which would stop the merge for ever if the pull request is still open.
 */
export interface StoredAutoMerge
  extends Pick<AutoMergeState, "mergeMethod" | "managedReason" | "settingsUrl" | "reason" | "nativePr" | "afterPr"> {
  /** Absent for a merge that the user turned on before ShipIt knew the pull request. */
  prNumber?: number;
  /** The problems that the user knows, so that a restart does not repeat them. */
  told?: HoldKind[];
  /** The message that no browser got yet. */
  undelivered?: string;
  /** Nobody confirmed that the branch on GitHub is complete, and a new clone would hide that. */
  unverified?: boolean;
}

export type LeftAtRestart = "working" | "unknown" | "uncommitted" | "nothing";

/** With no clone, or one that archive kept because its work may be incomplete on GitHub, a comparison proves nothing. */
function needsPublishedBranch(opts: ManagedMergeOptions): boolean {
  return opts.checkoutMissing === true || opts.archived === true;
}

/** A hold can be GitHub lagging behind a push; the user is told once it has stood this long. */
export const HOLD_SETTLE_MS = 60_000;

export class AutoMergeManager {
  mergeCheck?: Pick<MergeCheckGatekeeper, "guard" | "takeFailure" | "leave">;
  private states = new Map<string, AutoMergeState>();
  private holds = new Map<string, { kind: HoldKind; since: number; told: Set<HoldKind>; undelivered?: string }>();
  private busyLogged = new Set<string>();
  private syncLogged = new Set<string>();
  private sending = new Set<string>();

  constructor(
    private readonly githubAuth: GitHubAuthManager,
    private readonly onChange: (sessionId: string) => void,
    private readonly getRunner?: (sessionId: string) => SessionRunnerInterface | undefined,
    private readonly resolveSync?: (
      sessionId: string,
      headBranch: string,
    ) => Promise<BranchSyncStatus | undefined>,
    /** Returns false when no browser got the message. */
    private readonly tellUser?: (sessionId: string, message: string) => boolean,
    /** Null when there is no managed merge to keep. */
    private readonly store?: (sessionId: string, stored: StoredAutoMerge | null) => void,
    private readonly leftAtRestart?: (sessionId: string) => Promise<LeftAtRestart>,
  ) {}

  get(sessionId: string): AutoMergeState | undefined {
    return this.states.get(sessionId);
  }

  delete(sessionId: string): void {
    this.mergeCheck?.leave(sessionId, "card");
    this.states.delete(sessionId);
    this.holds.delete(sessionId);
    this.busyLogged.delete(sessionId);
    this.syncLogged.delete(sessionId);
    this.save(sessionId);
  }

  private save(sessionId: string): void {
    if (!this.store) return;
    const state = this.states.get(sessionId);
    const managed = state?.enabled && state.managed && state.prNumber !== undefined;
    if (!state || (!managed && !this.isPending(sessionId))) {
      this.store(sessionId, null);
      return;
    }
    const { prNumber, mergeMethod, managedReason, settingsUrl, reason, nativePr, afterPr } = state;
    const hold = this.holds.get(sessionId);
    this.store(sessionId, {
      prNumber, mergeMethod, managedReason, settingsUrl, reason, nativePr, afterPr,
      ...(hold?.told.size ? { told: [...hold.told] } : {}),
      ...(hold?.undelivered === undefined ? {} : { undelivered: hold.undelivered }),
      ...(hold?.kind === "unverified" ? { unverified: true } : {}),
    });
  }

  restore(sessionId: string, stored: StoredAutoMerge, opts: { evicted: boolean }): void {
    const { told = [], undelivered, unverified: wasUnverified, ...arming } = stored;
    // GitHub can have changed the branch during the restart. If the session is opened before a poll compared it
    // with the saved commit, the new clone hides that, so this hold then turns auto-merge off.
    const managed = arming.prNumber !== undefined;
    const unverified = managed && (opts.evicted || wasUnverified === true);
    this.states.set(sessionId, {
      ...arming, enabled: true, managed, unseenWork: !unverified, unreadGitHub: true,
    });
    const kind = unverified ? "unverified" : told.at(-1);
    if (!kind) return;
    this.holds.set(sessionId, {
      kind, since: Date.now(), told: new Set(told), ...(undelivered === undefined ? {} : { undelivered }),
    });
    this.save(sessionId);
  }

  setEnabled(sessionId: string, enabled: boolean, finishedPr?: number): AutoMergeState {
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
      delete state.unseenWork;
      delete state.mergeCheck;
      delete state.mergeCheckOf;
      if (enabled) {
        delete state.error;
      } else {
        this.mergeCheck?.leave(sessionId, "card");
        state.managed = false;
        delete state.prNumber;
        delete state.managedReason;
        delete state.settingsUrl;
        delete state.reason;
      }
    }
    state.afterPr = enabled ? finishedPr : undefined;

    this.save(sessionId);
    this.onChange(sessionId);
    return state;
  }

  /** ShipIt saves only a merge of its own, so after a restart GitHub can hold an auto-merge that ShipIt does not know. */
  syncNative(
    sessionId: string,
    armed: { mergeMethod: AutoMergeState["mergeMethod"]; pr: NonNullable<AutoMergeState["nativePr"]> } | undefined,
  ): void {
    const state = this.states.get(sessionId);
    const replaced = armed !== undefined && this.isForOther(state, armed.pr.number)
      // GitHub can still show the previous pull request.
      && armed.pr.number > (state?.prNumber ?? 0);
    if (state && !state.followsGitHub && !replaced) {
      delete state.unreadGitHub;
      // The user can turn it on here before the first poll; turning it off must still reach GitHub.
      if (
        armed && state.enabled && state.nativePr?.number !== armed.pr.number
        // GitHub can still show the previous pull request.
        && armed.pr.number >= (state.prNumber ?? 0) && !this.waitsForLaterThan(sessionId, armed.pr.number)
      ) {
        state.nativePr = armed.pr;
        this.save(sessionId);
      }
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
    if (replaced) {
      this.holds.delete(sessionId);
      this.save(sessionId);
    }
    this.onChange(sessionId);
  }

  setManaged(
    sessionId: string,
    managed: boolean,
    opts: ManagedOptions = {},
  ): void {
    const managedReason = managed ? opts.managedReason ?? "native-unavailable" : undefined;
    const prNumber = managed ? opts.prNumber : undefined;
    let state = this.states.get(sessionId);
    if (!state) {
      state = {
        enabled: false,
        mergeMethod: "squash",
        managed,
        prNumber,
        managedReason,
        settingsUrl: opts.settingsUrl,
        reason: opts.reason,
      };
      this.states.set(sessionId, state);
    } else {
      state.managed = managed;
      delete state.followsGitHub;
      delete state.afterPr;
      state.prNumber = prNumber;
      state.managedReason = managedReason;
      state.settingsUrl = opts.settingsUrl;
      state.reason = opts.reason;
    }
    this.save(sessionId);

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
    this.save(sessionId);

    this.onChange(sessionId);
  }

  /** Turned on when ShipIt knew no open pull request, so it is for the next one. */
  isPending(sessionId: string): boolean {
    const state = this.states.get(sessionId);
    return state?.enabled === true && !state.managed && !state.followsGitHub
      && state.prNumber === undefined && state.nativePr === undefined;
  }

  /** A poll found that pull request. GitHub could not see a turn that still runs, so ShipIt merges it. */
  bindPending(sessionId: string, prNumber: number): boolean {
    if (!this.isPending(sessionId) || this.waitsForLaterThan(sessionId, prNumber)) return false;
    this.setManaged(sessionId, true, { prNumber, managedReason: "session-live" });
    return true;
  }

  /** GitHub can still show a finished pull request as open, and one that closed can open again. */
  waitsForLaterThan(sessionId: string, prNumber: number): boolean {
    return this.isPending(sessionId) && prNumber <= (this.states.get(sessionId)?.afterPr ?? 0);
  }

  private isForOther(state: AutoMergeState | undefined, prNumber: number): boolean {
    return state?.managed === true && state.prNumber !== undefined && state.prNumber !== prNumber;
  }

  /** ShipIt opened `prNumber` on the branch. True when auto-merge was on for another one, and is off now. */
  turnOffForOther(sessionId: string, prNumber: number): boolean {
    const state = this.states.get(sessionId);
    if (!state?.enabled || !this.isForOther(state, prNumber)) return false;
    this.turnOff(sessionId, prNumber, `It was turned on for pull request #${state.prNumber}.`);
    return true;
  }

  /** agentBusy covers post-turn commits and pushes; the session hold covers branch rewrites. */
  private sessionBusy(sessionId: string): boolean {
    const runner = this.getRunner?.(sessionId);
    return Boolean(runner?.agentBusy || runner?.sessionHold);
  }

  /** What stops the merge until someone acts, in words for the user. */
  private holdReason(summary: PrStatusSummary, opts: ManagedMergeOptions): HoldReason | undefined {
    if (needsPublishedBranch(opts)) {
      const published = opts.publishedBranch;
      if (published?.branch !== summary.headBranch) {
        return { kind: "unverified", text: "ShipIt could not confirm that the branch on GitHub has all of this session's work." };
      }
      if (published.sha !== opts.headSha) {
        return {
          kind: "unverified",
          text: "The branch on GitHub changed after ShipIt removed this session's files, so ShipIt cannot confirm that "
            + "it still has all of the session's work.",
        };
      }
    }
    if (!opts.archived) return undefined;
    if (summary.checks.state === "failure" && opts.checkedSha === opts.headSha) {
      return { kind: "checks", text: "Its checks failed. It still merges if they pass later." };
    }
    if (summary.mergeable === "conflicting") {
      return { kind: "conflict", text: `It conflicts with ${summary.baseBranch}.` };
    }
    if (summary.reviewDecision === "changes_requested") return { kind: "review", text: "A reviewer asked for changes." };
    return undefined;
  }

  private logBusy(sessionId: string, prNumber: number, owner: string, repo: string): void {
    if (this.busyLogged.has(sessionId)) return;
    this.busyLogged.add(sessionId);
    console.log(`[auto-merge] Holding merge of PR #${prNumber} (${owner}/${repo}) for ${sessionId}: agent busy`);
  }

  /** The message comes last, so that one that could not be saved is tried again at the next poll. */
  private hold(sessionId: string, prNumber: number, reason: HoldReason, archived: boolean): void {
    let hold = this.holds.get(sessionId);
    if (hold?.kind !== reason.kind) {
      // One poll can show another problem and the next the first one again, which the user knows by then.
      hold = { ...hold, kind: reason.kind, since: Date.now(), told: hold?.told ?? new Set() };
      this.holds.set(sessionId, hold);
      this.save(sessionId);
      console.log(`[auto-merge] Holding merge of PR #${prNumber} for ${sessionId}: ${reason.text}`);
    }
    if (hold.told.has(reason.kind) || Date.now() - hold.since < HOLD_SETTLE_MS) return;
    // Another pull request never becomes the one that auto-merge was turned on for.
    if ((archived && reason.kind !== "other-pr") || reason.kind === "uncompared" || reason.kind === "unchecked") {
      const message = archived
        ? `Auto-merge could not merge pull request #${prNumber}. ${reason.text} `
          + "ShipIt does not work in an archived session. Restore it to have the agent finish the pull request."
        : `Auto-merge is on for pull request #${prNumber}, but did not merge it. ${reason.text}`;
      if (this.tellUser?.(sessionId, message) === false) hold.undelivered = message;
      hold.told.add(reason.kind);
      this.save(sessionId);
      return;
    }
    this.turnOff(sessionId, prNumber, reason.text);
  }

  checkRunning(sessionId: string, command: string): void {
    const state = this.states.get(sessionId);
    if (!state?.enabled || (state.mergeCheck?.state === "running" && state.mergeCheck.command === command)) return;
    state.mergeCheck = { state: "running", command };
    this.onChange(sessionId);
  }

  /** What the run says is read at the next poll, which can come late or find another reason to wait. */
  checkEnded(sessionId: string): void {
    const state = this.states.get(sessionId);
    if (state?.mergeCheck?.state !== "running") return;
    delete state.mergeCheck;
    this.onChange(sessionId);
  }

  private endForFailedCheck(sessionId: string, failure: MergeCheckFailure): void {
    this.checkFailed(sessionId, failure);
    this.tellUser?.(
      sessionId,
      `ShipIt did not merge pull request #${failure.prNumber}, and auto-merge is now off. ${failure.summary} The card of the pull request shows the end of the output.`,
    );
  }

  /** Like an agent's request, a failure ends the merge; the user can merge anyway, or ask again. */
  checkFailed(sessionId: string, { prNumber, headSha, summary, output }: MergeCheckFailure): void {
    const state = this.setEnabled(sessionId, false);
    state.followsGitHub = true;
    delete state.error;
    state.mergeCheck = { state: "failed", id: randomUUID(), summary, output };
    state.mergeCheckOf = { prNumber, headSha };
    this.onChange(sessionId);
  }

  /** An opened session gets a new clone from GitHub, which matches the branch whatever it lost, so a hold would end. */
  private turnOff(sessionId: string, prNumber: number, why: string): void {
    this.tellUser?.(
      sessionId,
      `Auto-merge is now off for pull request #${prNumber}. ${why} Check the pull request, then turn auto-merge on again.`,
    );
    delete this.states.get(sessionId)?.error;
    // The next poll can still show an auto-merge that GitHub holds.
    this.setEnabled(sessionId, false).followsGitHub = true;
  }

  private endHold(sessionId: string): void {
    if (this.holds.delete(sessionId)) this.save(sessionId);
  }

  /** For a browser that connects now; a hold that ended meanwhile is not in it. */
  takeUndeliveredHolds(): { sessionId: string; message: string }[] {
    const taken: { sessionId: string; message: string }[] = [];
    for (const [sessionId, hold] of this.holds) {
      if (hold.undelivered === undefined) continue;
      taken.push({ sessionId, message: hold.undelivered });
      delete hold.undelivered;
      this.save(sessionId);
    }
    return taken;
  }

  async handleManaged(
    sessionId: string,
    summary: PrStatusSummary,
    owner: string,
    repo: string,
    opts: ManagedMergeOptions = {},
  ): Promise<void> {
    const mergeState = this.states.get(sessionId);
    if (mergeState?.mergeCheck?.state === "failed" && opts.headSha && mergeState.mergeCheckOf?.headSha !== opts.headSha) {
      delete mergeState.mergeCheck;
      delete mergeState.mergeCheckOf;
      this.onChange(sessionId);
    }
    if (!mergeState?.enabled || !mergeState.managed) return;

    // Before all that can hold the merge: a failure is told also to a session that stays busy, or while CI is red.
    const failure = this.mergeCheck?.takeFailure(sessionId, "card", summary.prNumber, opts.headSha);
    if (failure) {
      this.endForFailedCheck(sessionId, failure);
      return;
    }

    if (mergeState.completed && !this.isForOther(mergeState, summary.prNumber)) return;

    if (mergeState.unseenWork && !needsPublishedBranch(opts)) {
      const left = await this.leftAtRestart?.(sessionId);
      if (this.states.get(sessionId) !== mergeState || !mergeState.enabled || !mergeState.managed) return;
      if (left === "working") {
        const kind = this.holds.get(sessionId)?.kind;
        if (kind === "unknown" || kind === "uncommitted") this.endHold(sessionId);
        this.logBusy(sessionId, summary.prNumber, owner, repo);
        return;
      }
      if (left === "uncommitted" || left === "unknown") {
        this.hold(sessionId, summary.prNumber, {
          kind: left,
          text: left === "uncommitted"
            ? "ShipIt restarted, and the session now has changes that are not committed, so the pull request does not have them."
            : "ShipIt restarted, and could not check whether the pull request has all of the session's work.",
        }, false);
        return;
      }
      delete mergeState.unseenWork;
    }
    if (mergeState.prNumber === undefined) {
      mergeState.prNumber = summary.prNumber;
      this.save(sessionId);
    }

    const held = this.holds.get(sessionId)?.kind;
    // GitHub can say nothing on a problem for a while: it works out conflicts again when the base moves, and a new
    // head first shows older checks. That does not end the problem.
    if (held === "conflict" && summary.mergeable === "unknown") return;
    if (held === "checks" && opts.checkedSha !== opts.headSha) return;
    if (held === "unverified" && !needsPublishedBranch(opts)) {
      this.turnOff(
        sessionId, summary.prNumber,
        "Before you opened the session, ShipIt could not confirm that the branch on GitHub has all of its work.",
      );
      return;
    }
    // GitHub can show the previous pull request for a while, so another one is a hold too.
    const other: HoldReason | undefined = this.isForOther(mergeState, summary.prNumber)
      ? { kind: "other-pr", text: `It was turned on for pull request #${mergeState.prNumber}.` }
      : undefined;
    // An evicted session can be opened, and then only the "unverified" hold still knows that work can be lost.
    const reason = opts.archived ? other ?? this.holdReason(summary, opts) : this.holdReason(summary, opts) ?? other;
    if (reason) {
      this.hold(sessionId, summary.prNumber, reason, opts.archived === true);
      return;
    }
    // Only a merge that GitHub accepts ends a refusal, and only an answer ends a failed comparison or a failed read.
    if (held !== "refused" && held !== "uncompared" && held !== "unchecked") this.endHold(sessionId);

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
      this.logBusy(sessionId, summary.prNumber, owner, repo);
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
        this.hold(sessionId, summary.prNumber, {
          kind: "uncompared",
          text: `ShipIt could not compare the session's files with ${summary.headBranch} on GitHub. It tries again.`,
        }, false);
        return;
      }
      if (this.holds.get(sessionId)?.kind === "uncompared") this.endHold(sessionId);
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
      || this.isForOther(mergeState, summary.prNumber)
      || mergeState.mergeMethod !== mergeMethod || this.sessionBusy(sessionId) || opts.unchanged?.() === false;
    if (withdrawn()) return;
    // Polls overlap, most of all at startup, and GitHub refuses the second merge.
    if (mergeState.completed || this.sending.has(sessionId)) return;

    const send = async (expectedSha: string | undefined) => {
      // Asked again: the gate waits for other merges in the repository, and reads GitHub.
      if (withdrawn() || mergeState.completed || this.sending.has(sessionId)) return null;
      this.sending.add(sessionId);
      return this.githubAuth.mergePullRequest(
        owner, repo, summary.prNumber, mergeMethod, expectedSha,
        () => (withdrawn() ? "The merge was held back: auto-merge changed, or the session is busy." : null),
      ).finally(() => { this.sending.delete(sessionId); });
    };
    const expectedSha = opts.checkedSha ?? (needsPublishedBranch(opts) ? opts.headSha : undefined);
    // At the start of ShipIt, polls can run before the gatekeeper is attached.
    if (!this.mergeCheck) return;
    const gate: MergeCheckGate<Awaited<ReturnType<typeof send>>> = await this.mergeCheck.guard(
        { sessionId, owner, repo, prNumber: summary.prNumber, headSha: opts.checkedSha ?? opts.headSha },
        {
          gitDir: opts.workspaceDir ?? "",
          asker: "card",
          merge: async (checkedSha, baseMoved) => {
            const sent = await send(checkedSha ?? expectedSha);
            if (sent?.success || sent?.indeterminate) baseMoved();
            return sent;
          },
        },
      );
    // The user can have turned auto-merge off while the gate answered.
    if (gate.gate !== "open" && (this.states.get(sessionId) !== mergeState || !mergeState.enabled)) {
      this.mergeCheck?.leave(sessionId, "card");
      return;
    }
    if (gate.gate === "running") {
      this.checkRunning(sessionId, gate.command);
      return;
    }
    if (gate.gate === "unreadable") {
      this.hold(sessionId, summary.prNumber, { kind: "unchecked", text: `${gate.message}. It tries again.` }, opts.archived === true);
      return;
    }
    if (this.holds.get(sessionId)?.kind === "unchecked") this.endHold(sessionId);
    if (gate.gate === "failed") {
      this.endForFailedCheck(sessionId, gate);
      return;
    }
    const result = gate.result;
    if (!result) return;
    delete mergeState.mergeCheck;

    if (result.success) {
      // Keep enabled until the merged poll arrives, or the open PR briefly asks for attention.
      if (!this.isForOther(mergeState, summary.prNumber)) mergeState.completed = true;
      this.endHold(sessionId);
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
      this.hold(sessionId, summary.prNumber, { kind: "refused", text: `GitHub refused the merge: ${result.message}.` }, true);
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
