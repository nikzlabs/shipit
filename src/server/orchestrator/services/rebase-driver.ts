import { randomUUID } from "node:crypto";
import type { GitManager, RebaseConflictFile } from "../../shared/git.js";
import type { GitHubAuthManager } from "../github-auth.js";
import type { AgentProcess, BranchSyncedCard } from "../../shared/types.js";
import type { ChatHistoryManager } from "../chat-history.js";
import type { SessionManager } from "../sessions.js";
import type { SessionRunnerInterface } from "../session-runner.js";
import { residentBackgroundWork } from "../turn-admission.js";
import { takeSessionHold, type SessionHold } from "../session-hold.js";
import { requeueUndeliveredSteers } from "../ws-handlers/agent-listeners.js";
import { finalizeTurnRows } from "../chat-card-persistence.js";
import { ServiceError } from "./types.js";
import { agentLogAppend } from "../log-emit.js";
import { emitNoticePostTurn } from "../chat-card-persistence.js";
import { releaseQueuedTurn } from "../queue-drain.js";
import {
  classifyPushFailure,
  formatPathList,
  isNonFastForwardError,
  isUntrackedFilesRefusal,
  isWorkflowScopeRefusal,
  summarizeGitError,
  untrackedDirectoryPaths,
  untrackedOverwritePaths,
} from "./git.js";
import { findSharedBranchRefusal, isForeignBranch } from "./push-target-guard.js";
import {
  pluginSkillCopiesGone,
  presentPluginSkillCopies,
  restorePluginSkills,
  retryClearingPluginSkills,
} from "./plugin-skill-clearing.js";
import {
  formatLockAge,
  isStaleIndexLockKept,
  retryRemovingStaleIndexLock,
  STALE_INDEX_LOCK_MS,
  type IndexLockState,
} from "./stale-index-lock.js";
import { withWorkspaceLock } from "./marketplace.js";
import { getErrorMessage } from "../validation.js";
import { handWorkspaceBackToWorker } from "../session-worker-uid.js";
import { restoreLfsAfterTreeRewrite } from "../git-lfs.js";
import {
  AUTO_RESOLVE_DEFER_BACKGROUND_WORK,
  type AutoResolveResult,
} from "../auto-conflict-resolve-manager.js";
import { prepareDispatch } from "../prepared-dispatch.js";
import { onWorkspaceRewritten } from "../workspace-rewrite.js";
import type { AgentMergeClaimStore } from "../agent-merge-claims.js";
import {
  closeFollowupWindow,
  deliverRebaseFollowup,
  openFollowupWindow,
  type RebaseFollowup,
} from "./rebase-followup.js";

export const MAX_REBASE_ITERATIONS = 10;

export interface RebaseDriverDeps {
  git: GitManager;
  githubAuthManager: GitHubAuthManager;
  runner: SessionRunnerInterface;
  sessionManager: SessionManager;
  chatHistoryManager: ChatHistoryManager;
  /** Marks the dispatch boundary for automatic attempt accounting. */
  onAgentSpawned?: () => void;
  /** Automatic attempts: an up-to-date branch that cannot be pushed is an error, or it would retry for ever. */
  failOnUnpushableRemote?: boolean;
  /** The auto-resolve deadline closes the window itself; a hanging turn never reaches `finally`. */
  onFollowupWindowOpened?: (attemptId: string) => void;
  /** The auto-resolve deadline releases the flow's own hold, never a later one. */
  onSessionHoldTaken?: (hold: SessionHold) => void;
  /** Tests only; `STEP_PROCESS_EXIT_TIMEOUT_MS` otherwise. */
  stepExitTimeoutMs?: number;
  drainQueue?: () => Promise<void> | void;
  /** Manual sync: persist no-op confirmations and notify the agent of rewrites. */
  recordSyncCard?: boolean;
  /** docs/322 — the user started this flow (Sync, or Retry on the resolver), so its turns are theirs. */
  userStarted?: boolean;
  prStatusPoller?: RebasePrStatusPoller | null;
  /** Called after a push, so that the auto-push scheduler reports a later divergence again. */
  onBranchPublished?: ((sessionId: string) => void) | undefined;
  /** Manual sync only. Hand over the push arm before later commit bookkeeping can throw. */
  commitPendingWork?: (
    deferPushArm: (arm: () => void) => void,
  ) => Promise<{ commitHash: string | null }>;
  /** docs/343-agent-merge-cancel-notice — a pending merge request follows the commit this flow pushes. */
  agentMergeClaims?: Pick<AgentMergeClaimStore, "get" | "retarget"> | undefined;
}

interface RebasePrStatusPoller {
  notifyAutoPush(sessionId: string): void;
  forceRefreshSession(sessionId: string): Promise<void>;
}

export type RebaseFlowOutcome = {
  forcePushed: boolean;
  /** The branch head after the flow, and the base commit it contains. */
  headSha: string | null;
  baseSha: string | null;
} & (
  | { status: "up_to_date" }
  | { status: "rebased" }
  | {
    status: "conflicts_resolved";
    iterations: number;
    /** Present only when the agent armed a note during conflict resolution. */
    followup?: RebaseFollowup;
  }
);

/** A pending `gh pr merge --auto` request armed at the commit the rebase started from. */
interface ArmedMerge {
  prNumber: number;
  sha: string;
}

export function buildRebaseConflictPrompt(
  baseBranch: string,
  conflicts: RebaseConflictFile[],
  armedMerge: ArmedMerge | null = null,
): string {
  const fileList = conflicts.map((c) => `- \`${c.path}\``).join("\n");
  const armed = armedMerge
    ? [
      "",
      `A merge of pull request #${armedMerge.prNumber} is armed at ${armedMerge.sha.slice(0, 8)}. When ShipIt`,
      "pushes the rebased branch, it moves that request to the rebased commit and merges it once the",
      "checks pass on it, so you do not need to arm it again.",
    ]
    : [];
  // Without markers the agent has nothing to edit, and staging all keeps every copy of a renamed file.
  const unmarked = conflicts.some((c) => !c.content.includes("<<<<<<<"))
    ? ["", "A listed file that is missing or has no markers was renamed or deleted on one side, or is binary.",
      "After a rename or a deletion, keep the content under the name that the merged result needs, and",
      "delete the other copies. A binary file holds the version of only one side. Say in your reply which",
      "changes are lost when it stays that way."]
    : [];
  return [
    `Rebasing onto \`${baseBranch}\` — ${conflicts.length} conflict${conflicts.length === 1 ? "" : "s"} to resolve:`,
    fileList,
    ...unmarked,
    "",
    `${unmarked.length > 0 ? "The other files have" : "Each file has"} standard git conflict markers (\`<<<<<<<\`, \`=======\`, \`>>>>>>>\`).`,
    "Edit them to produce the correct merged result. Don't run any git commands —",
    "just edit the files. After you finish, the orchestrator will stage your changes",
    "and continue the rebase.",
    "",
    "Your agent process ends with this turn, so start no background work in it.",
    "",
    "This turn ends BEFORE the rebase does. If finishing the job properly needs work once the",
    "rebase concludes — re-running codegen or the tests over the merged result, fixing a",
    "semantic conflict the markers do not show, updating the PR body — arm it now, in this turn:",
    "",
    '  shipit session continue-after-rebase --note "<what to do once the rebase lands>"',
    "",
    "ShipIt gives that note back to you as a turn once the rebase concludes. Arm nothing if the",
    "resolved files are the whole job.",
    ...armed,
  ].join("\n");
}

function armedMergeAt(deps: RebaseDriverDeps, sha: string | null): ArmedMerge | null {
  if (!sha || !deps.agentMergeClaims) return null;
  try {
    const claim = deps.agentMergeClaims.get(deps.runner.sessionId);
    if (claim?.state !== "pending" || claim.origin !== "auto" || claim.expectedSha !== sha) return null;
    return { prNumber: claim.prNumber, sha };
  } catch (err) {
    console.error("[rebase] reading the armed merge request failed:", getErrorMessage(err));
    return null;
  }
}

/**
 * docs/343-agent-merge-cancel-notice req 3 — the push was leased on the armed commit, so it
 * replaced exactly that commit and no one else's. Runs under the flow's session hold, which keeps
 * the executor from reading the pushed head against the old commit.
 */
function followArmedMerge(deps: RebaseDriverDeps, armed: ArmedMerge, to: string | null): void {
  if (!to || to === armed.sha || !deps.agentMergeClaims) return;
  try {
    const moved = deps.agentMergeClaims.retarget(deps.runner.sessionId, armed.sha, to);
    if (!moved) return;
    console.log(
      `[rebase] ${deps.runner.sessionId}: moved the merge request for PR #${moved.prNumber} `
      + `from ${armed.sha.slice(0, 8)} to ${to.slice(0, 8)}`,
    );
    emitNoticePostTurn(
      (m) => deps.runner.emitMessage(m),
      deps.chatHistoryManager,
      deps.runner.sessionId,
      `ShipIt rebased this branch, so the merge request for pull request #${moved.prNumber} now `
      + `targets the rebased commit ${to.slice(0, 8)}. It merges once the checks pass on that commit.`,
      "info",
    );
  } catch (err) {
    console.error("[rebase] moving the merge request to the rebased commit failed:", getErrorMessage(err));
  }
}

interface LocalBaseMove {
  from: string | null;
  to: string;
}

// Fetch advances only the remote-tracking ref; local base comparisons need this move.
async function syncLocalBaseRef(git: GitManager, baseBranch: string): Promise<LocalBaseMove | null> {
  try {
    const to = await git.getRefHash(`origin/${baseBranch}`);
    if (!to) return null;
    const from = await git.getRefHash(baseBranch);
    if (from === to) return { from, to };
    const current = await git.getCurrentBranch();
    if (current !== baseBranch) {
      await git.forceUpdateBranchRef(baseBranch, `origin/${baseBranch}`);
    }
    return { from, to };
  } catch (err) {
    console.error("[rebase] local base ref sync failed:", getErrorMessage(err));
    return null;
  }
}

// Resolution turns are finalized before this card is appended to history.
function emitSyncCard(
  deps: RebaseDriverDeps,
  opts: { baseBranch: string; headFrom: string | null; headTo: string | null; baseMove: LocalBaseMove | null; forcePushed: boolean },
): boolean {
  const { runner, chatHistoryManager } = deps;
  const card: BranchSyncedCard = {
    cardId: `sync-${randomUUID()}`,
    base: opts.baseBranch,
    headFromSha: opts.headFrom ?? "",
    headToSha: opts.headTo ?? "",
    baseFromSha: opts.baseMove?.from ?? null,
    baseToSha: opts.baseMove?.to ?? "",
    forcePushed: opts.forcePushed,
    createdAt: new Date().toISOString(),
  };
  try {
    chatHistoryManager.append(runner.sessionId, { role: "assistant", text: "", branchSynced: card });
    runner.emitMessage({ type: "branch_synced_card", sessionId: runner.sessionId, card });
    return true;
  } catch (err) {
    console.error("[rebase] emitting the branch-synced card failed:", getErrorMessage(err));
    return false;
  }
}

function recordAgentNotice(
  deps: RebaseDriverDeps,
  opts: { baseBranch: string; headFrom: string | null; headTo: string | null; forcePushed: boolean; resolvedConflicts: boolean },
): void {
  try {
    deps.sessionManager.setPendingAgentNotice(
      deps.runner.sessionId,
      buildBranchSyncAgentNotice(opts),
    );
  } catch (err) {
    console.error("[rebase] recording the agent sync notice failed:", getErrorMessage(err));
  }
}

export function buildBranchSyncAgentNotice(opts: {
  baseBranch: string;
  headFrom: string | null;
  headTo: string | null;
  forcePushed: boolean;
  resolvedConflicts: boolean;
}): string {
  const shas = opts.headFrom && opts.headTo
    ? ` (was ${opts.headFrom.slice(0, 7)} → now ${opts.headTo.slice(0, 7)})`
    : "";
  const conflicts = opts.resolvedConflicts ? ", resolving conflicts along the way" : "";
  const pushed = opts.forcePushed ? " and force-pushed" : "";
  return (
    `[System] While you were idle, this branch was rebased onto the latest `
    + `origin/${opts.baseBranch}${shas}${conflicts}${pushed}. Your working tree was `
    + `rewritten from outside the session: files you read earlier in this conversation `
    + `may have changed, and commit SHAs you noted are stale. Re-read any file before `
    + `editing it rather than relying on an earlier read, and do not try to undo the `
    + `sync or re-apply anything it brought in.`
  );
}

const MID_REBASE_TEXT =
  "Aborting the rebase FAILED — the workspace is still mid-rebase; run `git rebase --abort` to recover.";

/** What a failed sync left behind, when that is not a clean abort; `null` means git could not say. */
export function rebaseLeftoverText(rebaseInProgress: boolean | null): string | null {
  if (rebaseInProgress === false) return null;
  return rebaseInProgress
    ? MID_REBASE_TEXT
    : "ShipIt could not check whether the rebase was aborted; run `git status` in the terminal, and "
      + "`git rebase --abort` if a rebase is still in progress.";
}

/** The chat notice for a manual sync failure the flow did not explain itself. */
export function buildSyncFailureNotice(
  baseBranch: string,
  errorMessage: string,
  rebaseInProgress: boolean | null,
  indexLock: IndexLockState | null = null,
): string {
  const leftover = rebaseLeftoverText(rebaseInProgress);
  if (indexLock) return indexLockNotice(baseBranch, indexLock, leftover);
  const paths = untrackedOverwritePaths(errorMessage);
  if (paths && paths.length > 0) {
    return `Sync with \`${baseBranch}\` failed: a commit being replayed adds files at paths where this `
      + "workspace already has untracked files, and git will not overwrite them. These are usually files "
      + `this branch ignores but \`${baseBranch}\` does not, such as build caches: ${formatPathList(paths)}. `
      + `${leftover ?? "The rebase did not change your branch."} To sync, delete those `
      + "files if they can be regenerated, squash this branch so the commit that adds them and the later one "
      + `that stops tracking them cancel out, or add the ignore rule to \`${baseBranch}\` first.`;
  }
  const dirs = untrackedDirectoryPaths(errorMessage);
  if (dirs && dirs.length > 0) {
    return `Sync with \`${baseBranch}\` failed: the rebase replaces ${formatPathList(dirs)} with a file or symlink, `
      + "and git will not delete the untracked files still inside. They are usually ignored files, which "
      + `\`git status\` does not show. ${leftover ?? "The rebase did not change your branch."} To sync, move or `
      + "delete those files, then sync again.";
  }
  const summary = summarizeGitError(errorMessage).replace(/[.:]$/, "");
  const state = leftover ?? "The rebase did not change your branch; check the workspace state and try again.";
  return `Sync with \`${baseBranch}\` failed: ${summary}. ${state}`;
}

function indexLockNotice(baseBranch: string, lock: IndexLockState, leftover: string | null): string {
  const unchanged = leftover ?? "The rebase did not change your branch.";
  const found = `Sync with \`${baseBranch}\` failed: git found this workspace's index lock, \`.git/index.lock\``;
  if (lock.ageMs === null) return `${found}, and it was gone when ShipIt looked again. ${unchanged} Sync again.`;
  const intro = `${found} (${formatLockAge(lock.ageMs)} old). A git command is still running, or one stopped `
    + `without removing the lock. ${unchanged}`;
  const deleteIt = "If no git command is running in this workspace, delete that file, then sync again.";
  if (lock.removeError) return `${intro} ShipIt could not remove this stale lock (${lock.removeError}). ${deleteIt}`;
  if (lock.ageMs < STALE_INDEX_LOCK_MS) {
    return `${intro} ShipIt removes the lock only once it is ${formatLockAge(STALE_INDEX_LOCK_MS)} old, so that `
      + `it does not stop a running command. Wait for the command to finish, then sync again. ${deleteIt}`;
  }
  return `${intro} ${deleteIt}`;
}

// The container's file watcher may miss a rewrite from the orchestrator.
function reevaluateSessionAfterRewrite(runner: SessionRunnerInterface): void {
  onWorkspaceRewritten(runner, "rebase");
}

/**
 * Between resolution turns, and from the last one through the force-push and the
 * branch-synced card, `running` is false — so only this lease keeps the runner out of
 * the idle enforcer's reach. It feeds `agentBusy` and the non-forced `dispose()` guards
 * from one flag, which is what CLAUDE.md's post-turn invariant 5 asks of post-turn-shaped
 * work (planning#556). It is dropped while a resolution turn runs, where `running`
 * guards instead.
 *
 * `take()` re-arms at every segment boundary rather than holding once: POST_TURN_HOLD_MAX_MS
 * caps a hold at 120s, and past the deadline `begin()` zeroes the count, so neither our
 * flag nor the aggregate proves we still contribute one. The cover is therefore bounded: a SINGLE segment that outruns the
 * deadline reads idle again until the next boundary.
 */
class RebaseRunnerHold {
  private held = false;
  private lease = 0;
  constructor(private readonly runner: SessionRunnerInterface) {}
  take(): void {
    if (this.held && this.runner.holdsPostTurnWork(this.lease)) return;
    this.held = true;
    this.lease = this.runner.beginPostTurnWork();
  }
  release(): void {
    if (!this.held) return;
    this.held = false;
    this.runner.endPostTurnWork(this.lease);
  }
}

/** The automatic path repeats; see `lastAbortNotice`. */
const lastLfsNotice = new WeakMap<SessionRunnerInterface, string>();

// The runner is no longer running; hold it against disposal during restoration.
async function restoreLfsForSync(
  deps: RebaseDriverDeps, baseBranch: string, opts: { report: boolean },
): Promise<void> {
  const { runner } = deps;
  const lease = runner.beginPostTurnWork();
  try {
    let warning: string | undefined;
    await restoreLfsAfterTreeRewrite(runner.sessionDir, `Sync with ${baseBranch}`, (message) => {
      console.warn(`[rebase] ${message}`);
      warning = message;
    });
    if (opts.report) persistLfsNotice(deps, warning);
  } finally {
    runner.endPostTurnWork(lease);
  }
}

function persistLfsNotice(deps: RebaseDriverDeps, warning: string | undefined): void {
  const { runner } = deps;
  if (!warning) {
    lastLfsNotice.delete(runner);
    return;
  }
  if (!deps.recordSyncCard && lastLfsNotice.get(runner) === warning) return;
  try {
    // A final row also when the automatic path's released queue has a turn running by now: that
    // turn's setup resets the cards it records, and would drop the warning.
    emitNoticePostTurn(
      (m) => runner.emitMessage(m), deps.chatHistoryManager, runner.sessionId, warning, "warn",
    );
    lastLfsNotice.set(runner, warning);
  } catch (err) {
    console.error("[rebase] LFS notice failed:", getErrorMessage(err));
  }
}

// HTTP 409 defers automatic resolution without consuming an attempt.
function refuseSync(deps: RebaseDriverDeps, baseBranch: string, reason: string): ServiceError {
  const message = `Sync with \`${baseBranch}\` did not start — ${reason}`;
  const explained = persistSyncNotice(deps, message);
  const err = new ServiceError(409, message);
  return explained ? markSyncFailureExplained(err) : err;
}

/**
 * The automatic path retries the same interruption on a timer, so an identical warning per
 * retry is noise rather than information (nikzlabs/shipit#2751). Keyed by runner object so
 * the entry dies with the session and a re-created runner reports afresh.
 */
const lastAbortNotice = new WeakMap<SessionRunnerInterface, string>();

// Returns whether the failure is explained in the transcript, not whether it wrote a row.
function persistAbortNotice(deps: RebaseDriverDeps, message: string): boolean {
  const { runner } = deps;
  // A manual sync is one deliberate click; it always gets its own answer.
  const dedupe = !deps.recordSyncCard;
  if (dedupe && lastAbortNotice.get(runner) === message) return true;
  try {
    emitNoticePostTurn(
      (m) => runner.emitMessage(m),
      deps.chatHistoryManager,
      runner.sessionId,
      message,
      "warn",
    );
  } catch (err) {
    console.error("[rebase] abort notice failed:", getErrorMessage(err));
    return false;
  }
  if (dedupe) lastAbortNotice.set(runner, message);
  return true;
}

function persistSyncNotice(deps: RebaseDriverDeps, message: string): boolean {
  if (!deps.recordSyncCard) return false;
  try {
    emitNoticePostTurn(
      (m) => deps.runner.emitMessage(m),
      deps.chatHistoryManager,
      deps.runner.sessionId,
      message,
      "warn",
    );
    return true;
  } catch (err) {
    console.error("[rebase] sync notice failed:", getErrorMessage(err));
    return false;
  }
}

// Prevent duplicate notices without wrapping the error and changing its classification.
const SYNC_FAILURE_EXPLAINED = Symbol("shipit.syncFailureExplained");

export function markSyncFailureExplained<T>(err: T): T {
  if (err !== null && typeof err === "object") {
    Object.defineProperty(err, SYNC_FAILURE_EXPLAINED, { value: true, enumerable: false });
  }
  return err;
}

export function syncFailureAlreadyExplained(err: unknown): boolean {
  return (
    err !== null
    && typeof err === "object"
    && (err as Record<symbol, unknown>)[SYNC_FAILURE_EXPLAINED] === true
  );
}

/** A step that failed after the rebase had already rewritten the branch. */
export interface PostRebaseFailure {
  step: string;
  forcePushed: boolean;
}

const POST_REBASE_FAILURE = Symbol("shipit.postRebaseFailure");

function markPostRebaseFailure<T>(err: T, failure: PostRebaseFailure): T {
  if (err !== null && typeof err === "object") {
    Object.defineProperty(err, POST_REBASE_FAILURE, { value: failure, enumerable: false, configurable: true });
  }
  return err;
}

export function postRebaseFailureOf(err: unknown): PostRebaseFailure | null {
  if (err === null || typeof err !== "object") return null;
  return ((err as Record<symbol, unknown>)[POST_REBASE_FAILURE] as PostRebaseFailure | undefined) ?? null;
}

export function buildPostRebaseFailureNotice(
  baseBranch: string,
  failure: PostRebaseFailure,
  errorMessage: string,
): string {
  const pushed = failure.forcePushed ? " and force-pushed it" : "";
  const summary = summarizeGitError(errorMessage).replace(/[.:]$/, "");
  return `Sync with \`${baseBranch}\` rebased this branch onto \`${baseBranch}\`${pushed}, but a later step `
    + `failed: ${failure.step} (${summary}). The rebase is done and was not undone.`;
}

function unreadableReason(detail: string): string {
  return (
    `git cannot read \`${detail}\` in this workspace, so a rebase would rewrite the `
    + "working tree over content it cannot see. Fix the permissions on that path, then sync again."
  );
}

// Share the post-turn commit mutex, then recheck under the rebase lock after fetch.
async function prepareWorkspaceForRebase(
  deps: RebaseDriverDeps,
  baseBranch: string,
  deferPushArm: (arm: () => void) => void,
): Promise<{ savedCommit: string | null }> {
  const { git, runner } = deps;
  const inWorkspace = <T>(fn: () => Promise<T>): Promise<T> =>
    withWorkspaceLock(runner.sessionDir, fn);

  if (await inWorkspace(() => git.isRebaseInProgress())) {
    throw refuseSync(
      deps,
      baseBranch,
      "a rebase is already in progress in this workspace. Finish or abort it "
      + "(the Abort button on the rebase banner, or `git rebase --abort` in the terminal), then sync again.",
    );
  }

  let state = await inWorkspace(() => git.inspectWorkingTree());
  if (state.unreadable) throw refuseSync(deps, baseBranch, unreadableReason(state.unreadable.detail));
  if (state.clean) return { savedCommit: null };

  if (!deps.commitPendingWork) {
    throw refuseSync(
      deps,
      baseBranch,
      "this session has uncommitted changes. Nothing was changed; commit or revert them, then sync again.",
    );
  }

  const saved = await deps.commitPendingWork(deferPushArm);
  state = await inWorkspace(() => git.inspectWorkingTree());
  if (state.unreadable || !state.clean) {
    throw refuseSync(
      deps,
      baseBranch,
      state.unreadable
        ? unreadableReason(state.unreadable.detail)
        : "ShipIt could not save this session's uncommitted changes, so the rebase was never "
          + "started and your work is untouched. The notice just above says what the commit was "
          + "refused for — a likely secret in the diff, or unresolved conflict markers. Fix that, then sync again.",
    );
  }
  return { savedCommit: saved.commitHash };
}

/** A state that only the user or the agent can change, so an automatic attempt must report it. */
class RemoteBranchRefusal extends Error {}

/** The remote head that the push may replace; null when none is known, which makes it a plain push. */
async function replaceableRemoteHead(git: GitManager, baseRef?: string): Promise<string | null> {
  const branch = await git.currentBranchOrNull();
  if (!branch) throw new RemoteBranchRefusal("this session's checkout is not on a branch");
  // Not the tracking ref, which can outlive a branch that was deleted on the remote.
  const remoteHead = await git.remoteBranchSha("origin", branch);
  if (!remoteHead) return null;
  // Git fails on a commit that this clone does not have at all.
  if (!(await git.branchHasContained(branch, remoteHead, baseRef).catch(() => false))) {
    throw new RemoteBranchRefusal(
      "the branch on GitHub has commits that this session does not have, so ShipIt did not rebase over them. "
      + "Pull them into this session first (you can ask the agent), then try again",
    );
  }
  return remoteHead;
}

/**
 * docs/312-base-branch-push-protection req 1: before the rebase, so that the checkout is not
 * rewritten for a push that cannot happen.
 */
async function refuseForeignCheckout(deps: RebaseDriverDeps, baseBranch: string): Promise<void> {
  const { git, runner, sessionManager } = deps;
  if (!deps.githubAuthManager.authenticated) return;
  const branch = await git.currentBranchOrNull();
  if (!branch) return;
  // On the base itself a manual sync only brings in new commits, and never pushes.
  if (branch === baseBranch && !deps.failOnUnpushableRemote) return;
  const own = sessionManager.get(runner.sessionId)?.branch;
  const shared = await findSharedBranchRefusal(git, branch, baseBranch);
  if (!shared && !(await isForeignBranch(git, branch, own))) return;
  const what = shared ? "is a shared branch" : "was already on the remote";
  const target = own && own !== branch ? `\`${own}\`` : "a new branch";
  const reason = `this session is checked out on \`${branch}\`, which ${what} and is not the session's own branch. A sync `
    + "force-pushes the branch, which could remove other people's commits, so nothing was rebased or pushed. "
    + `Check out ${target} in the terminal, then sync again.`;
  throw deps.recordSyncCard ? refuseSync(deps, baseBranch, reason) : new RemoteBranchRefusal(reason);
}

export async function runRebaseFlow(
  deps: RebaseDriverDeps,
  baseBranch: string,
): Promise<RebaseFlowOutcome> {
  const { git, runner } = deps;
  const recordSync = deps.recordSyncCard ?? false;
  let worktreeRewritten = false;
  // Any other ending re-arms the notice, so a later recurrence is reported again.
  let abortNoticeReached = false;

  if (runner.running) {
    throw new ServiceError(409, "Cannot rebase while an agent turn is in progress");
  }
  if (runner.sessionHold) {
    throw new ServiceError(409, "Cannot rebase while ShipIt is working on this session's branch");
  }

  // Keep other turns queued from here through the final push; no turn releases it.
  const sessionHold = takeSessionHold(runner);
  deps.onSessionHoldTaken?.(sessionHold);

  // Defer auto-push so it cannot race the force-push. The object avoids TS callback narrowing.
  const pendingPush: { arm: (() => void) | null } = { arm: null };
  // Object-held so the `finally` reads what the conflict loop wrote.
  const followupAttempt: { id: string | null } = { id: null };
  const hold = new RebaseRunnerHold(runner);
  let published = false;
  let pushProhibited = false;
  // From here a failure must not be reported as a sync that left the branch unchanged.
  let rebaseConcluded = false;
  let savedCommit: string | null = null;
  // Our sweep removes them where git 2.39 refuses; newer git deletes ignored files itself.
  let pluginSkillsBefore: string[] = [];

  try {
    hold.take();
    await refuseForeignCheckout(deps, baseBranch);
    savedCommit = (await prepareWorkspaceForRebase(
      deps,
      baseBranch,
      (arm) => { pendingPush.arm = arm; },
    )).savedCommit;

    await git.fetch("origin");

    const baseRef = await git.resolveBaseBranchRef(baseBranch);
    if (!baseRef) {
      throw new ServiceError(400, `Cannot resolve base branch: ${baseBranch}`);
    }

    const baseSha = await git.getRefHash(baseRef);
    const headBefore = await git.getHeadHash();
    const baseMove = await syncLocalBaseRef(git, baseBranch);

    const isAncestor = await git.isAncestor(baseRef, "HEAD");
    if (isAncestor) {
      const remoteHead = deps.failOnUnpushableRemote ? await replaceableRemoteHead(git, baseRef) : null;
      if (remoteHead && !(await git.isAncestor(remoteHead, "HEAD"))) {
        throw new RemoteBranchRefusal(
          "the branch on GitHub was moved back to commits that this session has replaced, or this session's "
          + "rewritten commits were never pushed. Push or pull the branch, then retry",
        );
      }
      // GitHub computes mergeability from the pushed head, which may still be behind.
      const pushOutcome = await pushIfAheadOfRemote(deps, baseBranch);
      const forcePushed = pushOutcome === "pushed";
      published = forcePushed;
      pushProhibited = pushOutcome === "refused";
      const cardEmitted = recordSync
        ? emitSyncCard(deps, { baseBranch, headFrom: headBefore, headTo: headBefore, baseMove, forcePushed })
        : false;
      runner.emitMessage({ type: "rebase_complete", sessionId: runner.sessionId, forcePushed, upToDate: true, baseMoved: cardEmitted });
      return { status: "up_to_date", forcePushed, headSha: headBefore, baseSha };
    }

    const remoteHead = await replaceableRemoteHead(git, baseRef).catch((err: unknown) => {
      throw recordSync && err instanceof RemoteBranchRefusal ? refuseSync(deps, baseBranch, `${err.message}.`) : err;
    });

    runner.emitMessage({ type: "rebase_started", sessionId: runner.sessionId, baseBranch });

    // Inspect and rebase under one lock: editor saves can dirty the tree during fetch.
    let result = await withWorkspaceLock(runner.sessionDir, async () => {
      const state = await git.inspectWorkingTree();
      if (state.unreadable) throw refuseSync(deps, baseBranch, unreadableReason(state.unreadable.detail));
      if (!state.clean) {
        throw refuseSync(
          deps,
          baseBranch,
          "this session's working tree changed while the sync was preparing, so it now has "
          + "uncommitted changes again. Nothing was rebased and your work is untouched — sync again.",
        );
      }
      worktreeRewritten = true;
      pluginSkillsBefore = presentPluginSkillCopies(runner.sessionDir);
      return retryRemovingStaleIndexLock(
        runner.sessionDir,
        () => runner.running,
        () => retryClearingPluginSkills(git, runner.sessionDir, () => git.rebase(baseRef)),
      );
    });

    if (result.status === "clean") {
      rebaseConcluded = true;
      // Nothing refreshed the lease since the flow started; fetch and rebase alone can
      // outrun POST_TURN_HOLD_MAX_MS on a large repo.
      hold.take();
      reevaluateSessionAfterRewrite(runner);
      const armed = armedMergeAt(deps, headBefore);
      const pushOutcome = await tryForcePush(deps, baseBranch, armed?.sha ?? remoteHead);
      const forcePushed = pushOutcome === "pushed";
      published = forcePushed;
      pushProhibited = pushOutcome === "refused";
      const headAfter = await git.getHeadHash();
      if (armed && forcePushed) followArmedMerge(deps, armed, headAfter);
      emitSyncCard(deps, { baseBranch, headFrom: headBefore, headTo: headAfter, baseMove, forcePushed });
      if (recordSync) {
        recordAgentNotice(deps, { baseBranch, headFrom: headBefore, headTo: headAfter, forcePushed, resolvedConflicts: false });
      }
      runner.emitMessage({ type: "rebase_complete", sessionId: runner.sessionId, forcePushed });
      return { status: "rebased", forcePushed, headSha: headAfter, baseSha };
    }

    let iter = 0;
    while (result.status === "conflicts") {
      iter++;
      // One window per attempt: notes append across rounds rather than replacing.
      if (followupAttempt.id === null) {
        followupAttempt.id = openFollowupWindow(runner.sessionId);
        deps.onFollowupWindowOpened?.(followupAttempt.id);
      }
      if (iter > MAX_REBASE_ITERATIONS) {
        try { await git.rebaseAbort(); } catch { /* may already be aborted */ }
        throw new ServiceError(
          500,
          `Too many conflict iterations (>${MAX_REBASE_ITERATIONS}) — rebase aborted`,
        );
      }

      // Reconcile git and worktree ownership before the worker edits conflict files. Before the
      // message: the user can abort on it, and the turn below must have started by then.
      await handWorkspaceBackToWorker(runner.sessionDir);

      runner.emitMessage({
        type: "rebase_conflicts",
        sessionId: runner.sessionId,
        conflicts: result.conflicts.map((c) => ({ path: c.path })),
      });

      const prompt = buildRebaseConflictPrompt(baseBranch, result.conflicts, armedMergeAt(deps, headBefore));
      try {
        const step = await runRebaseResolutionTurn(deps, prompt, hold, sessionHold);
        // docs/322 — the next resolution prompt would land on the agent's question.
        if (runner.answerHold) {
          throw new ServiceError(409, "the agent asked a question and is waiting for your answer");
        }
        // A streaming turn that the user stops ends with a result too; it resolved nothing.
        if (step.stopped) throw new Error("the conflict-resolution turn was stopped before it finished");
        if (step.errored) throw new Error("the agent reported an error in the conflict-resolution turn");
      } catch (err) {
        // Abort before rethrowing; verify failures before reporting the branch unchanged.
        let stillInProgress = false;
        try {
          await git.rebaseAbort();
        } catch {
          try {
            stillInProgress = await git.isRebaseInProgress();
          } catch {
            stillInProgress = true;
          }
        }
        const outcomeText = stillInProgress
          ? MID_REBASE_TEXT
          : "The rebase was aborted — the branch is unchanged.";
        abortNoticeReached = true;
        const explained = persistAbortNotice(
          deps,
          `Rebase onto \`${baseBranch}\` was interrupted before the conflicts were resolved (${getErrorMessage(err)}). ${outcomeText}`,
        );
        throw explained ? markSyncFailureExplained(err) : err;
      }

      try {
        // Keep another commit from changing the index between staging and continuing.
        result = await withWorkspaceLock(runner.sessionDir, async () => {
          await git.stageAll();
          return git.rebaseContinue();
        });
      } catch (err) {
        try { await git.rebaseAbort(); } catch { /* may already be aborted */ }
        throw err;
      }
    }

    rebaseConcluded = true;
    hold.take();
    reevaluateSessionAfterRewrite(runner);
    const armed = armedMergeAt(deps, headBefore);
    const resolvedPushOutcome = await tryForcePush(deps, baseBranch, armed?.sha ?? remoteHead);
    const forcePushed = resolvedPushOutcome === "pushed";
    published = forcePushed;
    pushProhibited = resolvedPushOutcome === "refused";
    const headAfterResolve = await git.getHeadHash();
    if (armed && forcePushed) followArmedMerge(deps, armed, headAfterResolve);
    emitSyncCard(deps, { baseBranch, headFrom: headBefore, headTo: headAfterResolve, baseMove, forcePushed });
    if (recordSync) {
      recordAgentNotice(deps, { baseBranch, headFrom: headBefore, headTo: headAfterResolve, forcePushed, resolvedConflicts: true });
    }
    runner.emitMessage({ type: "rebase_complete", sessionId: runner.sessionId, forcePushed });
    // Capture at the return point: the success paths return from inside the `try`.
    const notes = followupAttempt.id
      ? closeFollowupWindow(runner.sessionId, followupAttempt.id)
      : [];
    followupAttempt.id = null;
    return {
      status: "conflicts_resolved",
      iterations: iter,
      forcePushed,
      headSha: headAfterResolve,
      baseSha,
      ...(notes.length > 0
        ? {
          followup: {
            notes,
            baseBranch,
            headFrom: headBefore,
            headTo: headAfterResolve,
            forcePushed,
          },
        }
        : {}),
    };
  } catch (err) {
    throw rebaseConcluded
      ? markPostRebaseFailure(err, { step: "finishing the sync after the rebase", forcePushed: published })
      : err;
  } finally {
    let cleanupStep = "cleaning up after the rebase";
    // Released last, so a throw in this teardown cannot strand the lease. Re-taken
    // first: restoreLfsForSync's own begin/end would otherwise zero an expired depth
    // and then drop it, leaving the handback and the queue drain uncovered.
    try {
      hold.take();
      // Any other ending discards the arm: an unconcluded rebase leaves nothing to follow up.
      if (followupAttempt.id) closeFollowupWindow(runner.sessionId, followupAttempt.id);
      if (!abortNoticeReached) lastAbortNotice.delete(runner);
      // Aborts also restore LFS pointers; recover content before releasing queued turns.
      // The automatic path restores again after this flow, so only that result is worth a warning.
      if (worktreeRewritten) await restoreLfsForSync(deps, baseBranch, { report: deps.recordSyncCard === true });
      // Consume successful or prohibited pushes; a fallback on base would bypass the PR.
      if (published) {
        pendingPush.arm = null;
      } else if (pushProhibited) {
        pendingPush.arm = null;
        if (savedCommit) {
          const branch = await deps.git.currentBranchOrNull() ?? "HEAD";
          persistSyncNotice(
            deps,
            `Your uncommitted changes were saved as a local commit (${savedCommit.slice(0, 7)}), but it was `
            + `NOT pushed: this session is checked out on \`${branch}\`, and a sync never pushes that branch, `
            + "because that could put commits on it without a pull request. Publish the commit deliberately when you mean to.",
          );
        }
      } else {
        const arm = pendingPush.arm;
        pendingPush.arm = null;
        if (arm) {
          try {
            arm();
          } catch (err) {
            console.error("[rebase] arming the auto-push for the pre-sync commit failed:", getErrorMessage(err));
          }
        }
      }
      cleanupStep = "handing the workspace files back to the session";
      await handWorkspaceBackToWorker(runner.sessionDir);
      cleanupStep = "cleaning up after the rebase";
      // After the handback, since the worker may write into a root the rebase created; before
      // the queue drains, since a turn started now would spawn without the skills.
      if (pluginSkillCopiesGone(pluginSkillsBefore)) {
        hold.take();
        await restorePluginSkills(runner);
      }
    } catch (err) {
      // eslint-disable-next-line no-unsafe-finally -- the cleanup's own error, which left this `finally` before; only annotated
      throw rebaseConcluded ? markPostRebaseFailure(err, { step: cleanupStep, forcePushed: published }) : err;
    } finally {
      try {
        // In a `finally` of its own, so a throw in the cleanup above cannot leave the session
        // held with no owner. A no-op when the attempt's deadline released it already.
        sessionHold.release();
        // `releaseQueuedTurn` declines on its own while a turn, a hold or a merge holds the
        // session, so it starts a turn only when nothing else can.
        try {
          releaseQueuedTurn(runner);
        } catch (releaseErr) {
          console.error("[rebase] post-flow queue release failed:", getErrorMessage(releaseErr));
        }
      } finally {
        hold.release();
      }
    }
  }
}

/**
 * "refused" is distinct from "not-pushed" on purpose: the caller must consume
 * the pending auto-push rather than let it fall through. A plain fallback push
 * of a shared branch is the very thing the refusal exists to prevent, and it
 * would land the saved commit on that branch with no pull request.
 */
async function tryForcePush(
  deps: RebaseDriverDeps,
  baseBranch: string,
  /** Lease against the verified SHA so a later remote commit cannot be overwritten; null pushes without force. */
  expectedRemoteSha: string | null,
): Promise<UpToDatePushOutcome> {
  const { git, githubAuthManager, runner, sessionManager } = deps;
  if (!githubAuthManager.authenticated) return "not-pushed";
  try {
    const branch = await git.getCurrentBranch();
    // Refuse before checking anything else, exactly as `pushIfAheadOfRemote`
    // does. The base this sync targets is not the only shared branch: rebasing
    // against `stable` while checked out on `main` would still publish `main`.
    const shared = await findSharedBranchRefusal(git, branch, baseBranch);
    if (shared) {
      console.warn(`[rebase] refusing to force-push '${branch}': ${shared.role}, not a session branch`);
      return "refused";
    }
    // The terminal can check out another branch after `refuseForeignCheckout`.
    if (await isForeignBranch(git, branch, sessionManager.get(runner.sessionId)?.branch)) {
      console.warn(`[rebase] refusing to force-push '${branch}': not a branch of this session`);
      persistSyncNotice(
        deps,
        `The sync with \`${baseBranch}\` finished in this session, but nothing was pushed: \`${branch}\` was already on `
        + "the remote and is not the session's own branch.",
      );
      return "refused";
    }
    const message = await git.forcePushWithLease("origin", branch, expectedRemoteSha);
    runner.emitMessage({ type: "github_push_result", success: true, message, branch });
    notifyPrStatusPollerOfPush(deps);
    deps.onBranchPublished?.(runner.sessionId);
    return "pushed";
  } catch (err) {
    const errMsg = getErrorMessage(err);
    const failure = classifyPushFailure(err);
    console.error(`[rebase] force push failed [${failure}]:`, errMsg);
    if (isNonFastForwardError(err)) {
      runner.emitMessage({
        type: "git_push_rejected",
        reason: "non_fast_forward",
        message: "Force push rejected — remote moved since the last fetch. Try rebasing again.",
      });
      // The client drops that event while the rebase banner is up.
      persistSyncNotice(
        deps,
        `The sync with \`${baseBranch}\` finished in this session, but the branch was not pushed: the branch on GitHub `
        + "changed in the meantime, or ShipIt could not check it. Nothing on GitHub was overwritten. Ask the agent "
        + "to compare the two versions of the branch and bring them together.",
      );
    } else {
      const text = failure === "lfs"
        ? "Force push rejected: the remote refused it because its Git LFS objects were not uploaded (GH008). Run `git lfs push origin HEAD` in the terminal, then push again."
        : isWorkflowScopeRefusal(err)
          ? "Force push failed: your GitHub token needs the `workflow` scope to push GitHub Actions workflow files. Update your token at https://github.com/settings/tokens."
          : `Force push failed (${failure}): ${errMsg}`;
      runner.emitMessage({ type: "github_push_result", success: false, message: text });
      runner.emitMessage(agentLogAppend("server", text));
      persistSyncNotice(
        deps,
        `The sync with \`${baseBranch}\` finished in this session, but the branch was not pushed. ${summarizeGitError(text)}`,
      );
    }
    return "not-pushed";
  }
}

type UpToDatePushOutcome =
  | "pushed"
  | "not-pushed"
  | "refused";

async function pushIfAheadOfRemote(
  deps: RebaseDriverDeps,
  baseBranch: string,
): Promise<UpToDatePushOutcome> {
  const { git } = deps;
  try {
    const branch = await git.getCurrentBranch();
    // Refuse before checking auth: the caller must also suppress its fallback push.
    if (branch === baseBranch) return "refused";
    if (!deps.githubAuthManager.authenticated) return "not-pushed";
    const localHead = await git.getHeadHash();
    if (!localHead) return "not-pushed";
    // getCurrentBranch() reports a placeholder on detached HEAD ("HEAD", or its
    // own "main" fallback), which names a ref that is not what HEAD points at.
    // Verify the named ref really is the checked-out commit before pushing it.
    if ((await git.getRefHash(branch)) !== localHead) return "not-pushed";
    const remoteHead = await git.getRefHash(`origin/${branch}`);
    if (remoteHead === localHead) return "not-pushed";
    if (remoteHead && (await git.isAncestor(remoteHead, "HEAD"))) return await tryForcePush(deps, baseBranch, remoteHead);
    if (!deps.recordSyncCard) return "not-pushed";
    const replaceable = await replaceableRemoteHead(git);
    if (!replaceable && !remoteHead) return "not-pushed";
    // Without a commit of its own, this branch only moved back, and a push would only delete commits.
    if (replaceable && (await git.isAncestor("HEAD", replaceable))) return "not-pushed";
    return await tryForcePush(deps, baseBranch, replaceable);
  } catch (err) {
    if (err instanceof RemoteBranchRefusal) throw refuseSync(deps, baseBranch, `${err.message}.`);
    console.error("[rebase] up-to-date push check failed:", getErrorMessage(err));
    return "not-pushed";
  }
}

// Refresh now and keep polling quickly while GitHub recomputes mergeability.
function notifyPrStatusPollerOfPush(deps: RebaseDriverDeps): void {
  const poller = deps.prStatusPoller;
  if (!poller) return;
  const sessionId = deps.runner.sessionId;
  try {
    poller.notifyAutoPush(sessionId);
    void poller.forceRefreshSession(sessionId).catch((err: unknown) => {
      console.error("[rebase] PR status refresh after push failed:", getErrorMessage(err));
    });
  } catch (err) {
    console.error("[rebase] notifying the PR poller after push failed:", getErrorMessage(err));
  }
}

interface ResolutionStep {
  stopped: boolean;
  errored: boolean;
}

interface StepProcess {
  agent: AgentProcess | null;
}

/** The process tree gets SIGKILL 5 s after SIGTERM (`shared/kill-child.ts`). */
const STEP_PROCESS_EXIT_TIMEOUT_MS = 15_000;

/**
 * docs/329-user-steers-every-turn — the step is an ordinary turn, so the user can steer it.
 * The flow, not the turn, makes sure that no agent writes to the workspace while git runs:
 * it starts the step on a process of its own and ends that process before it goes on.
 */
async function runRebaseResolutionTurn(
  deps: RebaseDriverDeps,
  prompt: string,
  hold: RebaseRunnerHold,
  sessionHold: SessionHold,
): Promise<ResolutionStep> {
  const step: StepProcess = { agent: null };
  const timeoutMs = deps.stepExitTimeoutMs ?? STEP_PROCESS_EXIT_TIMEOUT_MS;
  let ended: ResolutionStep;
  try {
    refuseStepOverResidentWork(deps.runner);
    ended = await dispatchRebaseResolutionTurn(deps, prompt, hold, sessionHold, step);
  } catch (err) {
    // The step failed already; the flow aborts the rebase either way, and says why.
    hold.take();
    await endStepProcess(deps, step, sessionHold, timeoutMs).catch((exitErr: unknown) => {
      console.warn("[rebase] ending the process of a failed conflict-resolution turn:", getErrorMessage(exitErr));
    });
    throw err;
  }
  // The turn executor releases its own lease as this continuation is queued.
  hold.take();
  await endStepProcess(deps, step, sessionHold, timeoutMs);
  // The attempt's deadline released the hold meanwhile, and a turn may run now.
  if (deps.runner.sessionHold !== sessionHold) {
    throw new Error("the rebase was stopped while its conflict-resolution turn ran");
  }
  return ended;
}

/**
 * The gate retires the resident when it admits the step (`underHold`), which would end the
 * resident's background work. A running turn is left to the gate, which refuses the step.
 */
function refuseStepOverResidentWork(runner: SessionRunnerInterface): void {
  if (runner.running) return;
  const work = residentBackgroundWork(runner);
  if (work.length === 0) return;
  // Transient: 409 defers the automatic retry without spending an attempt.
  throw new ServiceError(
    409,
    "Cannot resolve conflicts right now — the resident agent has background work in flight "
      + `(${work.join(", ")}), which replacing it would end`,
  );
}

/**
 * Without its listeners no event of the process can start a turn or take a message; the
 * steers it had not read went back to the queue at its result. A process that is no longer
 * in the slot exited (its `done` cleared it) or was taken out by something else (an adapter
 * error, the abort route), which gives no proof of an exit, as before this flow.
 */
async function endStepProcess(
  deps: RebaseDriverDeps,
  step: StepProcess,
  sessionHold: SessionHold,
  timeoutMs: number,
): Promise<void> {
  const { runner } = deps;
  const { agent } = step;
  if (!agent || runner.getAgent() !== agent) return;
  agent.removeAllListeners();
  // An adapter emits `error` with no listener as a throw.
  agent.on("error", () => { /* ending */ });
  const exited = new Promise<void>((resolve) => { agent.once("done", () => resolve()); });
  try {
    agent.kill();
  } catch {
    // Already gone.
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<"timeout">((resolve) => { timer = setTimeout(() => resolve("timeout"), timeoutMs); });
  const ended = await Promise.race([exited, timedOut]) !== "timeout";
  if (timer) clearTimeout(timer);
  // The attempt's deadline released the hold during the wait: what runs now is not this flow's.
  if (runner.sessionHold !== sessionHold) return;
  // A turn the CLI began on this process after the step's result; nothing else runs under the
  // hold, and its listeners are gone. What it took and did not read goes back to the queue.
  if (runner.running) {
    requeueUndeliveredSteers(runner, (m) => runner.emitMessage(m));
    finalizeTurnRows(deps.chatHistoryManager, runner, runner.sessionId, { skipEmpty: true });
    runner.clearTurnEventBuffer();
    runner.running = false;
  }
  // The slot and the streaming state stay until the exit, which the runner routes through them.
  if (runner.getAgent() === agent) runner.setAgent(null);
  runner.isStreamingActive = false;
  runner.appliedSpawnIdentity = undefined;
  runner.clearBackgroundTasks();
  if (!ended) {
    throw new Error(
      `the agent process of the conflict-resolution turn did not exit within ${timeoutMs / 1000}s`,
    );
  }
}

function dispatchRebaseResolutionTurn(
  deps: RebaseDriverDeps,
  prompt: string,
  hold: RebaseRunnerHold,
  sessionHold: SessionHold,
  step: StepProcess,
): Promise<ResolutionStep> {
  const { runner } = deps;

  return new Promise<ResolutionStep>((resolve, reject) => {
    let turnSettled = false;

    deps.onAgentSpawned?.();

    // Never queued: nothing drains the queue under this flow's own hold, so a queued step
    // would settle only after the hold it waits to release (planning#297).
    runner.dispatch(prepareDispatch({
      text: prompt,
      agentInterface: undefined,
      activity: "Resolving conflicts...",
      // Rebase owns the commits, push, and queue drain.
      postTurn: "none",
      automatic: deps.userStarted !== true,
      heldId: undefined,
      execution: undefined,
      images: undefined,
      files: undefined,
      uploads: undefined,
      permissionMode: undefined,
      deliveryId: undefined,
      dictated: undefined,
      resetMergedBranch: undefined,
      compactContext: undefined,
      silent: undefined,
      onTurnComplete: (outcome) => {
        if (turnSettled) return;
        turnSettled = true;
        // Synchronous, while an unexpired turn lease is still held: nothing reads idle between.
        hold.take();
        // A streaming process is still in the slot at its result; a one-shot one has exited.
        if (outcome.status !== "refused") step.agent = runner.getAgent();
        if (outcome.status === "completed") {
          resolve({ stopped: outcome.stoppedByUser === true, errored: outcome.resultErrored === true });
          return;
        }
        if (outcome.status === "refused") {
          // Transient in every case: 409 defers the automatic retry without spending an attempt.
          reject(new ServiceError(
            409,
            `Cannot resolve conflicts right now — ${outcome.detail ?? "the turn could not be started"}`,
          ));
          return;
        }
        reject(new Error(
          outcome.status === "errored"
            ? "Agent error during rebase conflict resolution"
            : `the conflict-resolution turn ended as "${outcome.status}"${outcome.detail ? ` — ${outcome.detail}` : ""}`,
        ));
      },
    }), { whenBusy: "refuse", underHold: sessionHold });

    // dispatch claims the turn synchronously, so `running` now says whether it started.
    // A refusal settled inside the call above, and its hold must survive to the flow.
    if (runner.running && !turnSettled) hold.release();
  });
}

const AUTO_RESOLVE_ATTEMPT_TIMEOUT_MS = 10 * 60 * 1000;

// A deferred failure retries every minute, so log each distinct raw error once per runner.
const lastLoggedAutoResolveFailure = new WeakMap<SessionRunnerInterface, string>();

/** `lastError` reaches the PR card, so it carries git's summary; the console keeps the raw text. */
function autoResolveFailureText(runner: SessionRunnerInterface, stage: string, err: unknown): string {
  const summary = summarizeGitError(getErrorMessage(err));
  const key = `${stage}:${summary}`;
  if (lastLoggedAutoResolveFailure.get(runner) !== key) {
    lastLoggedAutoResolveFailure.set(runner, key);
    console.error(`[auto-resolve] ${stage} failed for session ${runner.sessionId}:`, err);
  }
  return summary;
}

export async function runAutoResolveAttempt(
  deps: RebaseDriverDeps & {
    timeoutMs?: number;
    now?: () => number;
  },
  baseBranch: string,
): Promise<AutoResolveResult> {
  const { git, githubAuthManager, runner } = deps;

  if (!githubAuthManager.authenticated) {
    return { outcome: "deferred", lastError: "no_github_auth", didWork: false };
  }

  // The resolution turn would be refused anyway; without this the flow fetches, rebases
  // and aborts under a running agent once per retry (nikzlabs/shipit#2751).
  if (residentBackgroundWork(runner).length > 0) {
    return { outcome: "deferred", lastError: AUTO_RESOLVE_DEFER_BACKGROUND_WORK, didWork: false };
  }

  // docs/322 — the tree must not move under a question the agent is waiting on.
  if (!deps.userStarted && runner.answerHold) {
    return { outcome: "deferred", didWork: false, suppressEmit: true };
  }

  try {
    const clean = await git.isClean();
    if (!clean) {
      return { outcome: "deferred", lastError: "dirty_tree", didWork: false };
    }
  } catch (err) {
    return {
      outcome: "deferred",
      lastError: `is_clean_failed: ${autoResolveFailureText(runner, "is_clean", err)}`,
      didWork: false,
    };
  }

  try {
    if (await git.isRebaseInProgress()) {
      try { await git.rebaseAbort(); } catch { /* may already be aborted */ }
      await handWorkspaceBackToWorker(runner.sessionDir);
      return { outcome: "deferred", lastError: "stale_rebase", didWork: false };
    }
  } catch (err) {
    return {
      outcome: "deferred",
      lastError: `is_rebase_in_progress_failed: ${autoResolveFailureText(runner, "is_rebase_in_progress", err)}`,
      didWork: false,
    };
  }

  let didSpawn = false;
  let settled = false;
  let timedOut = false;
  const followupAttempt: { id: string | null } = { id: null };
  let flowHold: SessionHold | null = null;
  const wrappedDeps: RebaseDriverDeps = {
    ...deps,
    failOnUnpushableRemote: true,
    onAgentSpawned: () => { didSpawn = true; },
    onSessionHoldTaken: (taken) => { flowHold = taken; },
    onFollowupWindowOpened: (attemptId) => {
      // The deadline may already have fired: the flow is raced, not cancelled, so it can reach
      // its first conflict afterwards, with no deadline left to close what it opens.
      if (timedOut) {
        closeFollowupWindow(runner.sessionId, attemptId);
        return;
      }
      followupAttempt.id = attemptId;
    },
  };

  const timeoutMs = deps.timeoutMs ?? AUTO_RESOLVE_ATTEMPT_TIMEOUT_MS;

  let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
  const timeoutPromise = new Promise<AutoResolveResult>((resolve) => {
    timeoutHandle = setTimeout(() => {
      if (settled) return;
      settled = true;
      timedOut = true;
      // A hanging agent leaves the resolution turn's promise pending for ever, so the flow's
      // `finally` never runs. Without this the arm would wake on a later, unrelated rebase.
      if (followupAttempt.id) closeFollowupWindow(runner.sessionId, followupAttempt.id);
      void (async () => {
        // The flow dropped its lease when the turn started, so `running` was the only
        // cover; clearing it below hands the runner to the idle enforcer, which
        // onAgentFinished() invokes synchronously through the runner's `idle` event.
        const lease = runner.beginPostTurnWork();
        try {
          try { runner.getAgent()?.kill(); } catch { /* defensive */ }
          runner.setAgent(null);
          runner.running = false;
          // The flow's own hold: a flow that wakes later can no longer start a step.
          flowHold?.release();
          runner.onAgentFinished();
          try { await git.rebaseAbort(); } catch { /* may already be aborted */ }
          runner.emitMessage({ type: "rebase_aborted", sessionId: runner.sessionId });
        } finally {
          runner.endPostTurnWork(lease);
        }
        resolve({ outcome: "error", lastError: "timeout", didWork: true });
      })();
    }, timeoutMs);
  });

  const concluded: { outcome: RebaseFlowOutcome | null } = { outcome: null };
  const flowPromise = (async (): Promise<AutoResolveResult> => {
    try {
      const result = await runRebaseFlow(wrappedDeps, baseBranch);
      concluded.outcome = result;
      if (result.status === "up_to_date" && !result.forcePushed) {
        // rebase_complete already cleared the banner; avoid a contradictory deferred event.
        return { outcome: "deferred", didWork: false, suppressEmit: true };
      }
      // A push needs the settle window even when no rebase was needed.
      return result.forcePushed
        ? {
          outcome: "success",
          forcePushed: true,
          pushedHeadSha: result.headSha,
          pushedBaseSha: result.baseSha,
          didWork: true,
        }
        : { outcome: "success", forcePushed: false, didWork: true };
    } catch (err) {
      if (err instanceof ServiceError && err.statusCode === 409) {
        // Background work started inside the pre-flight window: the same persistent
        // refusal, so it takes the same long cooldown rather than the transient one.
        return residentBackgroundWork(runner).length > 0
          ? { outcome: "deferred", lastError: AUTO_RESOLVE_DEFER_BACKGROUND_WORK, didWork: false }
          : { outcome: "deferred", didWork: false };
      }
      if (!didSpawn) {
        const lastError = autoResolveFailureText(runner, "rebase flow", err);
        // A free deferral of a refusal that repeats every time retries forever, and silently.
        return isUntrackedFilesRefusal(getErrorMessage(err)) || isStaleIndexLockKept(err) || err instanceof RemoteBranchRefusal
          ? { outcome: "error", lastError, didWork: true }
          : { outcome: "deferred", lastError, didWork: false };
      }
      try { await git.rebaseAbort(); } catch { /* may already be aborted */ }
      return { outcome: "error", lastError: autoResolveFailureText(runner, "rebase flow", err), didWork: true };
    }
  })();

  // Once the deadline fires, the attempt IS a timeout. The abort it performs runs
  // against a tree the flow may still be rebasing, so the interrupted flow reports
  // the wreckage ("your local changes would be overwritten by merge") and, being
  // pre-spawn, reports it as `deferred` — which costs no attempt and retries into
  // the same timeout every minute. Whoever wins the race, the timeout's verdict is
  // the true one; awaiting it also waits for its abort to finish.
  let winner = await Promise.race([flowPromise, timeoutPromise]);
  if (timedOut) winner = await timeoutPromise;
  settled = true;
  if (timeoutHandle) clearTimeout(timeoutHandle);
  // The flow and the timeout have both ended their leases.
  const lease = runner.beginPostTurnWork();
  try {
    await handWorkspaceBackToWorker(runner.sessionDir);
    // Timeout aborts can outlast the flow's restoration. Restore again before draining.
    await restoreLfsForSync(deps, baseBranch, { report: true });
  } finally {
    runner.endPostTurnWork(lease);
  }
  try {
    await deps.drainQueue?.();
  } catch (err) {
    console.error("[auto-resolve] drainQueue failed:", err);
  }
  // After this path's own cleanup, not merely after the flow's: LFS restoration rewrites files
  // in place, and a follow-up turn started before it would edit a tree still being rewritten.
  const outcome = concluded.outcome;
  if (!timedOut && outcome?.status === "conflicts_resolved" && outcome.followup) {
    deliverRebaseFollowup(deps, outcome.followup);
  }
  return winner;
}
