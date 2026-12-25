import type { WsServerMessage } from "../../shared/types.js";
import type { ConnectionCtx, AppCtx } from "./types.js";
import type { SessionRunnerInterface } from "../session-runner.js";
import { withWorkspaceLock } from "../services/marketplace.js";
import { formatUnresolvedConflictNotice } from "../services/conflict-marker-notice.js";
import { recordSecretBlock, clearSecretBlock } from "../services/secret-block.js";
import {
  evaluateMergedBranchPush,
  formatMergedPushAgentNotice,
  formatMergedPushNotice,
} from "../services/merged-push-guard.js";
import type { SecretFinding } from "../../shared/secret-scan.js";
import { emitNoticePostTurn } from "../chat-card-persistence.js";
import {
  formatUnreadableWorkspaceNotice,
  formatUncommittedTurnNotice,
} from "../services/unreadable-workspace-notice.js";
import { formatCommitHookNotice } from "../services/commit-hook-notice.js";
import { sessionAutoCommitAllowed } from "../services/auto-commit-gate.js";
import { readBranchSync } from "../services/branch-sync.js";
import { chownWorkspaceGitToSessionWorker } from "../session-worker-uid.js";

type PostTurnCtx = Pick<ConnectionCtx & AppCtx, "createGitManager" | "chatHistoryManager" | "sessionManager"> & {
  scheduleAutoPush: (git: ReturnType<AppCtx["createGitManager"]>, sessionId?: string) => void;
  /** docs/298 — publish a cleared broken-workspace marker; omit where no transport is at hand. */
  sseBroadcast?: (event: string, data: unknown) => void;
};

export async function postTurnCommit(
  ctx: PostTurnCtx,
  opts: {
    sessionDir: string;
    sessionId: string | undefined;
    emit: (msg: WsServerMessage) => void;
    turnSummary: string;
    turnStartHeadHash?: string | null;
    runner?: SessionRunnerInterface | null;
    /** Defer arming until after PR pushes, but decide before that flow clears mergedAt. */
    deferPushArm?: (arm: () => void) => void;
    /**
     * Re-checked once the workspace lock is held. A caller that waited on the
     * lock can be obsolete by the time it wins it — a restart's flush whose
     * runner has since been replaced would otherwise sweep the replacement's
     * edits into a commit carrying the dead turn's summary.
     */
    abortIfStale?: () => boolean;
  },
): Promise<string | null> {
  if (!sessionAutoCommitAllowed(ctx.sessionManager, opts.sessionId)) {
    return null;
  }
  // Share the install lock: path-scoped staging must not race git add -A.
  return withWorkspaceLock(opts.sessionDir, async () => {
    if (opts.abortIfStale?.()) {
      console.warn(
        `[git] abandoning a post-turn commit for ${opts.sessionId ?? "(no session)"}:`
        + " the runner it belonged to was replaced while it waited for the workspace lock.",
      );
      return null;
    }
    // Repair before git drops to the tree owner; post-commit repair would be too late.
    chownWorkspaceGitToSessionWorker(opts.sessionDir);
    try {
      return await commitInLock();
    } finally {
      chownWorkspaceGitToSessionWorker(opts.sessionDir);
    }
  });

  async function pushUnlessMerged(
    git: ReturnType<AppCtx["createGitManager"]>,
    commitHash: string | null,
  ): Promise<void> {
    const sessionId = opts.sessionId;
    const block = sessionId
      ? await evaluateMergedBranchPush(
          ctx.sessionManager.get(sessionId),
          () => ctx.sessionManager.getPrStatus(sessionId),
          git,
        )
      : null;
    if (!block || !sessionId) {
      const arm = (): void => ctx.scheduleAutoPush(git, opts.sessionId);
      if (opts.deferPushArm) opts.deferPushArm(arm);
      else arm();
      return;
    }
    if (block.atMergedHead) {
      console.log(`[merged-push-guard] ${sessionId}: HEAD is the merged pull request's head — nothing to push.`);
      return;
    }
    console.warn(
      `[merged-push-guard] auto-push refused for ${sessionId}: pull request `
        + `${block.prNumber ? `#${block.prNumber}` : "(unknown)"} already merged and this commit `
        + `${commitHash ? `(${commitHash.slice(0, 7)}) ` : ""}is stacked on the merged tip.`,
    );
    try {
      emitNoticePostTurn(
        opts.emit,
        ctx.chatHistoryManager,
        sessionId,
        formatMergedPushNotice(block, commitHash),
        "warn",
      );
    } catch (err) {
      console.error(`[merged-push-guard] notice failed for ${sessionId}:`, err);
    }
    try {
      ctx.sessionManager.appendPendingAgentNotice(sessionId, formatMergedPushAgentNotice(block, commitHash));
    } catch (err) {
      console.error(`[merged-push-guard] agent notice failed for ${sessionId}:`, err);
    }
  }

  // Local refs only: this must not add a network fetch to every clean turn.
  async function branchAheadOfRemote(
    git: ReturnType<AppCtx["createGitManager"]>,
  ): Promise<boolean> {
    try {
      const branch = await git.currentBranchOrNull();
      if (!branch) return false;
      return (await readBranchSync(git, branch))?.state === "ahead";
    } catch (err) {
      console.warn(`[git] could not compare ${opts.sessionId ?? "(no session)"} with its remote:`, err);
      return false;
    }
  }

  async function autoCommitReportingFailure(
    git: ReturnType<AppCtx["createGitManager"]>,
    summary: string,
  ): Promise<Awaited<ReturnType<typeof git.autoCommit>>> {
    try {
      return await git.autoCommit(summary);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      console.error(`[git] auto-commit failed for ${opts.sessionId ?? "(no session)"}:`, reason);
      if (opts.sessionId) {
        try {
          emitNoticePostTurn(
            opts.emit,
            ctx.chatHistoryManager,
            opts.sessionId,
            formatUncommittedTurnNotice(reason),
            "warn",
          );
        } catch (noticeErr) {
          console.error(`[git] uncommitted-turn notice failed for ${opts.sessionId}:`, noticeErr);
        }
      }
      throw err;
    }
  }

  /**
   * docs/298-broken-workspace-visibility req 6 — withdraw the marker once the
   * workspace is repaired, which the disk janitor cannot see for a session the
   * user is sitting in (an attached viewer never descends the tier ladder).
   *
   * The autoCommit result is NOT sufficient evidence on its own: it reports a
   * clean tree without looking at `MERGE_HEAD` / `CHERRY_PICK_HEAD` /
   * `REVERT_HEAD`, and a clean tree holding unfinished sequencer state is exactly
   * the shape the janitor still refuses (`ensureCheckoutDurable`). So ask git the
   * same two questions it does — only when there is a marker to withdraw, which
   * keeps these calls off the ordinary turn's path.
   */
  async function clearWorkspaceBlockIfRepaired(
    git: ReturnType<AppCtx["createGitManager"]>,
    sessionId: string,
  ): Promise<void> {
    if (await git.isRebaseInProgress()) return;
    if (await git.isMergeOrSequencerInProgress()) return;
    if (!ctx.sessionManager.setWorkspaceBlock(sessionId, null)) return;
    ctx.sseBroadcast?.("session_list", { sessions: ctx.sessionManager.list() });
  }

  /** `null` when it could not be read; the push then decides, and refuses what it cannot scan. */
  async function scanUnpublished(
    git: ReturnType<AppCtx["createGitManager"]>,
  ): Promise<SecretFinding[] | null> {
    try {
      const branch = await git.currentBranchOrNull();
      return branch ? await git.scanUnpublishedCommits(branch) : null;
    } catch (err) {
      console.warn(`[git] could not scan the unpushed commits of ${opts.sessionId ?? "(no session)"}:`, err);
      return null;
    }
  }

  async function commitInLock(): Promise<string | null> {
    const git = ctx.createGitManager(opts.sessionDir);
    // Read before the clear below: a turn that tidied the working tree retires
    // the block, and the ahead-branch repair must not be the thing that then
    // publishes the commit the scan had just refused.
    const secretBlockedAtEntry = opts.sessionId !== undefined
      && ctx.sessionManager.getSecretBlock(opts.sessionId) !== undefined;
    const parentHash = await git.getHeadHash();
    const firstLine = opts.turnSummary.split("\n")[0]?.slice(0, 120) || "Agent turn";
    const { commitHash, conflictedFiles, rebaseInProgress, secretFindings, unreadable, hookFailure } =
      await autoCommitReportingFailure(git, firstLine);
    if (hookFailure && opts.sessionId) {
      emitNoticePostTurn(
        opts.emit,
        ctx.chatHistoryManager,
        opts.sessionId,
        formatCommitHookNotice(hookFailure),
        "warn",
      );
    }
    if (unreadable && opts.sessionId) {
      emitNoticePostTurn(
        opts.emit,
        ctx.chatHistoryManager,
        opts.sessionId,
        formatUnreadableWorkspaceNotice(unreadable, { committed: commitHash !== null }),
        "warn",
      );
    }
    const currentHeadHash = commitHash || await git.getHeadHash();
    const headMoved = Boolean(commitHash)
      || Boolean(opts.turnStartHeadHash && currentHeadHash && currentHeadHash !== opts.turnStartHeadHash);
    // The auto-commit scan never sees a commit that the agent made, and one that was refused stays
    // in the branch until it is rewritten, whatever later turns commit on top of it.
    const unpublishedFindings = headMoved || secretBlockedAtEntry ? await scanUnpublished(git) : [];
    const pushHeld = unpublishedFindings !== null && unpublishedFindings.length > 0;
    const blockedBy = secretFindings.length > 0 ? secretFindings : unpublishedFindings ?? [];
    if (blockedBy.length > 0 && opts.sessionId) {
      recordSecretBlock(
        {
          sessionId: opts.sessionId,
          sessionManager: ctx.sessionManager,
          chatHistory: ctx.chatHistoryManager,
          emit: opts.emit,
          runner: opts.runner,
        },
        blockedBy,
        { committed: secretFindings.length === 0 },
      );
    }
    // These early returns skip scanning; they cannot clear an existing secret block.
    if (
      opts.sessionId
      && secretFindings.length === 0
      && unpublishedFindings?.length === 0
      && conflictedFiles.length === 0
      && !rebaseInProgress
      && unreadable?.kind !== "blocked"
    ) {
      clearSecretBlock({
        sessionId: opts.sessionId,
        sessionManager: ctx.sessionManager,
        emit: opts.emit,
      });
    }
    if (
      opts.sessionId
      && secretFindings.length === 0
      && conflictedFiles.length === 0
      && !rebaseInProgress
      // `omitted` counts as broken here, unlike for the secret block above: the
      // eviction check refuses a tree it could not read in full.
      && !unreadable
      && ctx.sessionManager.get(opts.sessionId)?.workspaceBlock !== undefined
    ) {
      await clearWorkspaceBlockIfRepaired(git, opts.sessionId);
    }
    if ((conflictedFiles.length > 0 || rebaseInProgress) && opts.sessionId) {
      emitNoticePostTurn(
        opts.emit,
        ctx.chatHistoryManager,
        opts.sessionId,
        formatUnresolvedConflictNotice({ conflictedFiles, rebaseInProgress }),
        "warn",
      );
    }
    if (!commitHash) {
      if (pushHeld) return null;
      if (headMoved) {
        await pushUnlessMerged(git, currentHeadHash);
        return null;
      }
      // Nothing moved this turn — but the branch can still carry commits that
      // never reached the remote, from a push that was never armed or failed
      // once. Arming was a side effect of *this* turn moving HEAD, so without
      // this the state is permanent: every later turn lands here and does
      // nothing, and the pull request stays unmergeable. Only `ahead` is safe
      // to heal; a diverged branch stays held and is reported when a push it
      // did arm is rejected.
      if (!secretBlockedAtEntry && await branchAheadOfRemote(git)) {
        await pushUnlessMerged(git, null);
      }
      return null;
    }

    opts.emit({ type: "git_committed", hash: commitHash, message: firstLine });
    if (!pushHeld) await pushUnlessMerged(git, commitHash);

    if (opts.sessionId && parentHash) {
      // The result handler retries this link if final history rows do not exist yet.
      if (opts.runner) {
        opts.runner.pendingCommitLink = { commitHash, parentCommitHash: parentHash };
      }
      const updatedId = ctx.chatHistoryManager.updateLastMessage(opts.sessionId, {
        commitHash,
        parentCommitHash: parentHash,
      });
      if (updatedId !== null) {
        if (opts.runner) opts.runner.pendingCommitLink = null;
        const messageIndex = ctx.chatHistoryManager.indexOfMessageId(opts.sessionId, updatedId);
        if (messageIndex >= 0) {
          opts.emit({
            type: "commit_linked",
            messageIndex,
            commitHash,
            parentCommitHash: parentHash,
          });
        }
      }
    }
    return commitHash;
  }
}
