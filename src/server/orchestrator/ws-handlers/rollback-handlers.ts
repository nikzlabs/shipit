import { randomUUID } from "node:crypto";
import path from "node:path";
import fs from "node:fs/promises";
import type { AgentId, WsClientMessage } from "../../shared/types.js";
import type { ConnectionCtx, AppCtx, RunnerCtx } from "./types.js";
import { getErrorMessage } from "../validation.js";
import { buildConversationReplay, replaySpillDirs } from "../services/replay.js";
import type { ReplayOptions } from "../services/replay.js";
import { archiveSession, forkSession, forkReportSinks } from "../services/session.js";
import { gitRemoteCredentialResolver } from "../services/github.js";
import type { PersistedMessage, RewindSnapshotInfo } from "../chat-history.js";
import { resolveRunner } from "./resolve-runner.js";
import { codeRollbackNotice, planChatRewind } from "../services/rewind-conversation.js";
import { retireResident } from "../resident-spawn-guard.js";
import type { SessionRunnerInterface } from "../session-runner.js";
import { generateBranchSlug, generateBranchPrefix } from "../git-utils.js";
import { restoreLfsAfterTreeRewrite } from "../git-lfs.js";
import { restoreRewoundUploads, stashRewoundUploads } from "../rewound-uploads.js";
import { addForkNotices, isWorkspaceNotice } from "../workspace-notices.js";
import { onWorkspaceRewritten, type WorkspaceRewriteRunner } from "../workspace-rewrite.js";

type WsRewindAtGap = Extract<WsClientMessage, { type: "rewind_at_gap" }>;
type WsRewindPreviewRequest = Extract<WsClientMessage, { type: "rewind_preview_request" }>;
type WsRewindRestoreRequest = Extract<WsClientMessage, { type: "rewind_restore_request" }>;

type RewindCtx = ConnectionCtx & RunnerCtx & AppCtx;

/**
 * A fork leaves the replay as the only memory its agent has, so its tool payloads are
 * spilled into the child's own scratch directory, since the parent's is not mounted there.
 */
function replayOptsFor(sessionRootDir: string, containerized: boolean): ReplayOptions {
  return { spill: replaySpillDirs(sessionRootDir, { containerized }) };
}

/**
 * Read at handler entry and captured, per docs/095: a fork clones before the replay is
 * built, and a parent whose viewer disconnected can be reclaimed during that await.
 * Re-resolving then reads the absent runner as a local one and hands the child host paths
 * it cannot open. A fork's child inherits the answer — it runs wherever its parent did.
 */
const runsInContainer = (runner: { supportsRemoteTerminal?: boolean } | null | undefined): boolean =>
  runner?.supportsRemoteTerminal === true;

// A finished turn commits after `running` clears. A rewind before that commit resets away
// edits git never held, so not even the rewind snapshot can restore them (planning#636).
const SAVING_MESSAGE = "This session's work is still being saved. Try again in a moment.";

// Orchestrator git disables LFS smudging, so rollback alone leaves pointer files.
async function rollbackAndRestoreLfs(
  git: { rollback: (commitHash: string) => Promise<void> },
  workspaceDir: string | null,
  commitHash: string,
  runner?: WorkspaceRewriteRunner | null,
): Promise<void> {
  await git.rollback(commitHash);
  if (!workspaceDir) return;
  await restoreLfsAfterTreeRewrite(workspaceDir, "Rewind", (message) =>
    console.warn(`[rewind] ${message}`),
  );
  onWorkspaceRewritten(runner, "rewind");
}

function findCommitBeforeGap(messages: PersistedMessage[], gapPosition: number): string | null {
  for (let i = gapPosition - 1; i >= 0; i--) {
    const commitHash = messages[i].commitHash;
    if (commitHash) return commitHash;
  }
  for (let i = gapPosition; i < messages.length; i++) {
    const parentCommitHash = messages[i].parentCommitHash;
    if (parentCommitHash) return parentCommitHash;
  }
  return null;
}

function countTurnGroups(messages: PersistedMessage[]): number {
  let count = 0;
  let lastRole: PersistedMessage["role"] | null = null;
  for (const message of messages) {
    if (message.notice) continue;
    if (message.role !== lastRole) {
      count += 1;
      lastRole = message.role;
    }
  }
  return count;
}

function collectUploadPaths(messages: PersistedMessage[]): string[] {
  const paths = new Set<string>();
  for (const msg of messages) {
    for (const file of msg.files ?? []) {
      if (file.path.startsWith("/uploads/")) paths.add(file.path);
    }
    for (const uploadPath of msg.uploadPaths ?? []) {
      if (uploadPath.startsWith("/uploads/")) paths.add(uploadPath);
    }
  }
  return [...paths];
}

/**
 * An upload can be referenced by more than one message — it stays in the Files
 * tab and can be re-attached — so a discarded reference only earns a delete
 * when no retained message still points at the same file. The undo can still bring it back.
 */
async function stashUploadsOfMessages(
  removed: PersistedMessage[],
  retained: PersistedMessage[],
  uploadsDir: string,
  stashId: string,
): Promise<void> {
  const stillReferenced = new Set(collectUploadPaths(retained).map((p) => path.basename(p)));
  const names = collectUploadPaths(removed)
    .map((p) => path.basename(p))
    .filter((name) => !stillReferenced.has(name));
  await stashRewoundUploads(uploadsDir, stashId, names);
}

function withRenamedUploads(messages: PersistedMessage[], renamed: ReadonlyMap<string, string>): PersistedMessage[] {
  if (renamed.size === 0) return messages;
  const current = (uploadPath: string): string => {
    const name = uploadPath.startsWith("/uploads/") ? renamed.get(path.basename(uploadPath)) : undefined;
    return name ? `/uploads/${name}` : uploadPath;
  };
  return messages.map((msg) => ({
    ...msg,
    ...(msg.files ? { files: msg.files.map((file) => ({ ...file, path: current(file.path) })) } : {}),
    ...(msg.uploadPaths ? { uploadPaths: msg.uploadPaths.map(current) } : {}),
  }));
}

async function copyUploadsForFork(messages: PersistedMessage[], sourceUploadsDir: string, targetUploadsDir: string): Promise<void> {
  await fs.mkdir(targetUploadsDir, { recursive: true });
  await Promise.all(collectUploadPaths(messages).map((p) => {
    const filename = path.basename(p);
    return fs.copyFile(path.join(sourceUploadsDir, filename), path.join(targetUploadsDir, filename)).catch(() => {});
  }));
}

function clearQueuedMessages(ctx: RewindCtx, sessionId: string): void {
  const runner = resolveRunner(ctx, sessionId);
  const queuedCount = runner?.messageQueue.length ?? 0;
  if (queuedCount === 0 || !runner) return;
  runner.clearQueue();
  runner.emitMessage({
    type: "system_notice",
    sessionId,
    message: `Cleared ${queuedCount} queued message${queuedCount === 1 ? "" : "s"} as part of rewind.`,
    level: "info",
  });
}

const agentOf = (ctx: RewindCtx, sessionId: string): AgentId =>
  ctx.sessionManager.get(sessionId)?.agentId ?? ctx.getActiveAgentId();

/**
 * docs/007 reqs 4, 7 — the next spawn forks the stored conversation at the point. An idle
 * resident still holds the conversation from before, and a turn its CLI starts on its own
 * (a background task finishing) would continue that one, so it goes now.
 */
function applyChatRewind(
  ctx: RewindCtx,
  sessionId: string,
  resumeAt: string,
  runner: SessionRunnerInterface | null | undefined,
): void {
  ctx.sessionManager.setAgentResumeAt(sessionId, resumeAt);
  ctx.sessionManager.markRewound(sessionId, { chat: true });
  // A turn admitted during the rewind's awaits owns the process now; the next turn's start
  // retires it instead (`releaseResidentOnPendingRewind`).
  if (runner && !runner.running && retireResident(runner)) {
    console.log(`[rewind] retired the resident agent of ${sessionId}: its conversation predates the rewind`);
  }
}

/** A fork's rows name messages of the parent's conversation, which the child does not have. */
const withoutAgentMessageIds = (messages: PersistedMessage[]): PersistedMessage[] =>
  messages.map((message) => {
    if (message.agentMessageId === undefined) return message;
    const copy = { ...message };
    delete copy.agentMessageId;
    return copy;
  });

/** An armed timer stays with the session that set it, so its card would promise the fork a wake that never comes. */
const isNotArmedTimer = ({ timerCard }: PersistedMessage): boolean => !timerCard || timerCard.ended !== undefined;

function emitSnapshotAvailable(ctx: RewindCtx, snapshot: RewindSnapshotInfo): void {
  const message = {
    type: "rewind_snapshot_available" as const,
    sessionId: snapshot.sessionId,
    action: snapshot.action,
    expiresAt: snapshot.expiresAt,
  };
  ctx.getRunnerRegistry().get(snapshot.sessionId)?.emitMessage(message);
  ctx.send(message);
}

export async function handleRewindPreviewRequest(ctx: RewindCtx, msg: WsRewindPreviewRequest): Promise<void> {
  const sessionId = ctx.getActiveAppSessionId();
  if (!sessionId) {
    ctx.send({ type: "error", message: "No active session" });
    return;
  }

  const { action, gapPosition } = msg;
  if (!Number.isInteger(gapPosition) || gapPosition < 0 || !["chat", "code", "both", "fork"].includes(action)) {
    ctx.send({ type: "error", message: "Invalid rewind preview parameters" });
    return;
  }

  const allMessages = ctx.chatHistoryManager.load(sessionId);
  if (gapPosition > allMessages.length) {
    ctx.send({ type: "error", message: "Invalid rewind position" });
    return;
  }

  const response = {
    type: "rewind_preview" as const,
    gapPosition,
    action,
  };

  if (action === "fork") {
    ctx.send({
      ...response,
      keptTurnGroupCount: countTurnGroups(allMessages.slice(0, gapPosition)),
    });
    return;
  }

  const rollbackHash = findCommitBeforeGap(allMessages, gapPosition);
  const headHash = await ctx.getActiveGitManager().getHeadHash();
  const fileCount = rollbackHash && headHash
    ? (await ctx.getActiveGitManager().diffNameStatus(rollbackHash, headHash)).length
    : 0;
  const chatPlan = action === "chat" || action === "both"
    ? planChatRewind(agentOf(ctx, sessionId), allMessages, gapPosition)
    : null;

  ctx.send({
    ...response,
    discardedTurnGroupCount: countTurnGroups(allMessages.slice(gapPosition)),
    ...(action === "code" || action === "both" ? { fileCount } : {}),
    ...(chatPlan && "refusal" in chatPlan ? { unavailableReason: chatPlan.refusal } : {}),
  });
}

export async function handleRewindAtGap(ctx: RewindCtx, msg: WsRewindAtGap): Promise<void> {
  const sessionId = ctx.getActiveAppSessionId();
  if (!sessionId) {
    ctx.send({ type: "error", message: "No active session" });
    return;
  }
  const { action, gapPosition } = msg;
  if (!Number.isInteger(gapPosition) || gapPosition < 0 || !["chat", "code", "both", "fork"].includes(action)) {
    ctx.send({ type: "error", message: "Invalid rewind parameters" });
    return;
  }

  const runner = resolveRunner(ctx, sessionId);
  const containerized = runsInContainer(runner);
  if (runner?.running && action !== "fork") {
    ctx.send({ type: "error", message: "Cannot rewind while a turn is running." });
    return;
  }
  if (runner?.turnCommitPending && action !== "fork") {
    ctx.send({ type: "error", message: SAVING_MESSAGE });
    return;
  }

  const sessionDir = ctx.getActiveSessionDir();
  const allMessages = ctx.chatHistoryManager.load(sessionId);
  if (gapPosition > allMessages.length) {
    ctx.send({ type: "error", message: "Invalid rewind position" });
    return;
  }
  if (action !== "fork" && gapPosition === allMessages.length) {
    ctx.send({ type: "error", message: "Nothing to rewind from the current state." });
    return;
  }

  const trimmedSessionName = action === "fork" ? msg.sessionName?.trim() : undefined;
  if (action === "fork" && !trimmedSessionName) {
    ctx.send({ type: "error", message: "Session name is required to fork." });
    return;
  }

  // docs/007 reqs 6, 9 — refused before anything changes, so a refused "both" resets no code.
  const chatPlan = action === "chat" || action === "both"
    ? planChatRewind(agentOf(ctx, sessionId), allMessages, gapPosition)
    : null;
  if (chatPlan && "refusal" in chatPlan) {
    ctx.send({ type: "error", message: chatPlan.refusal });
    return;
  }
  // The pending point the undo restores: normally none, another rewind's when two run back to back.
  const priorResumeAt = ctx.sessionManager.get(sessionId)?.agentResumeAt ?? null;
  const uploadsStashId = randomUUID();

  try {
    if (action !== "fork") clearQueuedMessages(ctx, sessionId);

    if (action === "chat" && chatPlan) {
      const truncated = allMessages.slice(0, gapPosition);
      const removed = allMessages.slice(gapPosition);
      const snapshot = ctx.chatHistoryManager.createRewindSnapshot(sessionId, {
        action: "chat",
        messages: allMessages,
        resumeAt: priorResumeAt,
        uploadsStashId,
      });
      if (sessionDir) await stashUploadsOfMessages(removed, truncated, path.join(path.dirname(sessionDir), "uploads"), uploadsStashId);
      ctx.chatHistoryManager.saveMessages(sessionId, truncated);
      applyChatRewind(ctx, sessionId, chatPlan.resumeAt, runner);
      ctx.send({
        type: "rewind_complete",
        gapPosition,
        action: "chat",
        droppedMessageCount: removed.length,
        snapshotSessionId: snapshot.sessionId,
        snapshotExpiresAt: snapshot.expiresAt,
      });
      emitSnapshotAvailable(ctx, snapshot);
      return;
    }

    if (action === "fork") {
      if (!sessionDir) {
        ctx.send({ type: "error", message: "No active session directory" });
        return;
      }
      // Pin before cloning so a concurrent auto-commit cannot shift the fork base.
      const forkBase = gapPosition === allMessages.length
        ? await ctx.getActiveGitManager().getHeadHash()
        : findCommitBeforeGap(allMessages, gapPosition) ?? (await ctx.getActiveGitManager().getHeadHash());

      const parentBranch = ctx.sessionManager.get(sessionId)?.branch;
      const branchName = parentBranch?.startsWith("shipit/")
        ? `shipit/${generateBranchSlug()}`
        : parentBranch
          ? `${parentBranch}-${generateBranchSlug()}`
          : generateBranchPrefix();
      const report = forkReportSinks({ sessionManager: ctx.sessionManager });
      const result = await forkSession(
        ctx.sessionManager,
        ctx.getSharedRepoDir,
        ctx.sessionsRoot,
        ctx.githubAuthManager,
        sessionId,
        sessionDir,
        branchName,
        forkBase ?? undefined,
        trimmedSessionName,
        {
          sessionManager: ctx.sessionManager,
          runnerRegistry: ctx.getRunnerRegistry(),
          repoStore: ctx.repoStore,
          createGitManager: ctx.createGitManager,
          prStatusPoller: ctx.prStatusPoller,
          sseBroadcast: ctx.sseBroadcast,
        },
        gitRemoteCredentialResolver(ctx.githubAuthManager),
        report,
      );
      const truncatedMessages = withoutAgentMessageIds(allMessages.slice(0, gapPosition))
        .filter((m) => isNotArmedTimer(m) && !isWorkspaceNotice(m.noticeId));
      ctx.chatHistoryManager.saveMessages(result.session.id, truncatedMessages);
      // A turn that runs in the parent is not one of the fork's, whose own first turn would delete its rows.
      ctx.chatHistoryManager.finalizeInProgress(result.session.id);
      addForkNotices(ctx.chatHistoryManager, result.session.id, report.warnings);
      await copyUploadsForFork(truncatedMessages, path.join(path.dirname(sessionDir), "uploads"), path.join(ctx.sessionsRoot, result.session.id, "uploads"));
      const replay = buildConversationReplay(truncatedMessages, replayOptsFor(path.join(ctx.sessionsRoot, result.session.id), containerized));
      if (replay) ctx.sessionManager.setConversationReplay(result.session.id, replay);

      const breadcrumb: PersistedMessage = {
        role: "assistant",
        text: "",
        forkChild: { childSessionId: result.session.id, title: result.session.title, branch: branchName },
      };
      const breadcrumbMessageId = ctx.chatHistoryManager.append(sessionId, breadcrumb);
      const snapshot = ctx.chatHistoryManager.createRewindSnapshot(sessionId, {
        action: "fork",
        childSessionId: result.session.id,
        breadcrumbMessageId,
      });
      ctx.getRunnerRegistry().get(sessionId)?.emitMessage({ type: "fork_breadcrumb", parentSessionId: sessionId, message: breadcrumb });
      ctx.send({
        type: "session_forked",
        parentSessionId: sessionId,
        childSessionId: result.session.id,
        title: result.session.title,
        branch: branchName,
        snapshotSessionId: snapshot.sessionId,
        snapshotExpiresAt: snapshot.expiresAt,
        sessionId: result.session.id,
        sessionName: result.session.title,
      });
      emitSnapshotAvailable(ctx, snapshot);
      return;
    }

    const rollbackHash = findCommitBeforeGap(allMessages, gapPosition);
    if (!rollbackHash) {
      if (action === "both" && chatPlan) {
        const truncated = allMessages.slice(0, gapPosition);
        const removed = allMessages.slice(gapPosition);
        const snapshot = ctx.chatHistoryManager.createRewindSnapshot(sessionId, {
          action: "chat",
          messages: allMessages,
          resumeAt: priorResumeAt,
          uploadsStashId,
        });
        if (sessionDir) await stashUploadsOfMessages(removed, truncated, path.join(path.dirname(sessionDir), "uploads"), uploadsStashId);
        ctx.chatHistoryManager.saveMessages(sessionId, truncated);
        applyChatRewind(ctx, sessionId, chatPlan.resumeAt, runner);
        ctx.send({
          type: "rewind_complete",
          gapPosition,
          action: "both",
          droppedMessageCount: removed.length,
          snapshotSessionId: snapshot.sessionId,
          snapshotExpiresAt: snapshot.expiresAt,
        });
        emitSnapshotAvailable(ctx, snapshot);
        return;
      }
      ctx.send({ type: "error", message: "No code changes to rewind from this point." });
      return;
    }

    if (action === "code") {
      const hasCommitsAfter = allMessages.slice(gapPosition).some((m) => m.commitHash);
      if (!hasCommitsAfter) {
        ctx.send({ type: "error", message: "No code changes to rewind from this point." });
        return;
      }
      const headHash = await ctx.getActiveGitManager().getHeadHash();
      if (!headHash) {
        ctx.send({ type: "error", message: "No current code state available to restore." });
        return;
      }
      await rollbackAndRestoreLfs(ctx.getActiveGitManager(), sessionDir, rollbackHash, ctx.getRunnerRegistry().get(sessionId));
      const flippedMessageIds = ctx.chatHistoryManager.markRolledBackFromIndex(sessionId, gapPosition, rollbackHash);
      // docs/007 req 3 — the conversation stays; the next prompt says what changed under it.
      const agentNotice = codeRollbackNotice(rollbackHash);
      const alreadyPending = ctx.sessionManager.get(sessionId)?.pendingAgentNotice?.includes(agentNotice) ?? false;
      ctx.sessionManager.appendPendingAgentNotice(sessionId, agentNotice);
      const snapshot = ctx.chatHistoryManager.createRewindSnapshot(sessionId, {
        action: "code",
        headHash,
        flippedMessageIds,
        ...(alreadyPending ? {} : { agentNotice }),
      });
      ctx.sessionManager.markRewound(sessionId, { chat: false });
      ctx.send({
        type: "rewind_complete",
        gapPosition,
        action: "code",
        commitHash: rollbackHash,
        snapshotSessionId: snapshot.sessionId,
        snapshotExpiresAt: snapshot.expiresAt,
      });
      emitSnapshotAvailable(ctx, snapshot);
      return;
    }

    if (action === "both" && chatPlan) {
      const headHash = await ctx.getActiveGitManager().getHeadHash();
      if (!headHash) {
        ctx.send({ type: "error", message: "No current code state available to restore." });
        return;
      }
      const snapshot = ctx.chatHistoryManager.createRewindSnapshot(sessionId, {
        action: "both",
        messages: allMessages,
        headHash,
        resumeAt: priorResumeAt,
        uploadsStashId,
      });
      await rollbackAndRestoreLfs(ctx.getActiveGitManager(), sessionDir, rollbackHash, ctx.getRunnerRegistry().get(sessionId));
      const truncated = allMessages.slice(0, gapPosition);
      const removed = allMessages.slice(gapPosition);
      if (sessionDir) await stashUploadsOfMessages(removed, truncated, path.join(path.dirname(sessionDir), "uploads"), uploadsStashId);
      ctx.chatHistoryManager.saveMessages(sessionId, truncated);
      ctx.chatHistoryManager.append(sessionId, {
        role: "assistant",
        text: `Code rolled back to ${rollbackHash.slice(0, 7)}. The changes from the previous response have been reverted.`,
        notice: true,
        noticeLevel: "info",
      });
      applyChatRewind(ctx, sessionId, chatPlan.resumeAt, runner);
      ctx.send({
        type: "rewind_complete",
        gapPosition,
        action: "both",
        droppedMessageCount: removed.length,
        commitHash: rollbackHash,
        snapshotSessionId: snapshot.sessionId,
        snapshotExpiresAt: snapshot.expiresAt,
      });
      emitSnapshotAvailable(ctx, snapshot);
    }
  } catch (err) {
    const label = action === "fork" ? "Fork failed" : "Rewind failed";
    ctx.send({ type: "error", message: `${label}: ${getErrorMessage(err)}` });
  }
}

export async function handleRewindRestoreRequest(ctx: RewindCtx, msg: WsRewindRestoreRequest): Promise<void> {
  const targetSessionId = msg.sessionId?.trim();
  if (!targetSessionId) {
    ctx.send({ type: "error", message: "No rewind snapshot selected." });
    return;
  }

  const runner = resolveRunner(ctx, targetSessionId);
  if (runner?.running) {
    ctx.send({ type: "error", message: "Cannot recover rewind while a turn is running." });
    return;
  }
  if (runner?.turnCommitPending) {
    ctx.send({ type: "error", message: SAVING_MESSAGE });
    return;
  }

  const snapshot = ctx.chatHistoryManager.consumeRewindSnapshot(targetSessionId);
  if (!snapshot) {
    ctx.send({ type: "error", message: "No recent rewind is available to recover." });
    return;
  }

  try {
    if (snapshot.action === "chat" || snapshot.action === "both") {
      const workspaceDir = ctx.sessionManager.get(targetSessionId)?.workspaceDir;
      if (snapshot.uploadsStashId && workspaceDir) {
        const renamed = restoreRewoundUploads(path.join(path.dirname(workspaceDir), "uploads"), snapshot.uploadsStashId);
        snapshot.messages = withRenamedUploads(snapshot.messages, renamed);
      }
    }
    // docs/007 req 4 — no turn ran since the rewind (D8), so the stored conversation still
    // holds every restored message; only the point the rewind left goes.
    if (snapshot.action === "chat") {
      ctx.chatHistoryManager.saveMessages(targetSessionId, snapshot.messages);
      ctx.sessionManager.setAgentResumeAt(targetSessionId, snapshot.resumeAt ?? null);
      ctx.send({ type: "rewind_restored", sessionId: targetSessionId, action: "chat" });
      return;
    }

    const targetSession = ctx.sessionManager.get(targetSessionId);
    const git = targetSession?.workspaceDir
      ? ctx.createGitManager(targetSession.workspaceDir)
      : targetSessionId === ctx.getActiveAppSessionId()
        ? ctx.getActiveGitManager()
        : null;
    const restoreDir = targetSession?.workspaceDir ?? ctx.getActiveSessionDir();

    if (snapshot.action === "code") {
      if (!git) throw new Error("No workspace available for code restore");
      await rollbackAndRestoreLfs(git, restoreDir, snapshot.headHash, ctx.getRunnerRegistry().get(targetSessionId));
      ctx.chatHistoryManager.clearRolledBack(targetSessionId, snapshot.flippedMessageIds);
      if (snapshot.agentNotice) ctx.sessionManager.removePendingAgentNotice(targetSessionId, snapshot.agentNotice);
      ctx.send({ type: "rewind_restored", sessionId: targetSessionId, action: "code" });
      return;
    }

    if (snapshot.action === "both") {
      ctx.chatHistoryManager.saveMessages(targetSessionId, snapshot.messages);
      ctx.sessionManager.setAgentResumeAt(targetSessionId, snapshot.resumeAt ?? null);
      if (!git) throw new Error("No workspace available for code restore");
      await rollbackAndRestoreLfs(git, restoreDir, snapshot.headHash, ctx.getRunnerRegistry().get(targetSessionId));
      ctx.send({ type: "rewind_restored", sessionId: targetSessionId, action: "both" });
      return;
    }

    const result = await archiveSession(
      ctx.sessionManager,
      ctx.getRunnerRegistry(),
      ctx.getSharedRepoDir,
      snapshot.childSessionId,
      undefined,
      // Without this the fork's agent container survives an archive that gives it no way
      // back: an archived session is refused a runner, so nothing reclaims the container.
      ctx.containerManager,
      ctx.removeSessionLogs,
      ctx.createGitManager,
      ctx.stopRetainedStack,
    );
    ctx.chatHistoryManager.deleteMessageById(targetSessionId, snapshot.breadcrumbMessageId);
    ctx.sseBroadcast("session_list", { sessions: result.sessions });
    ctx.send({
      type: "rewind_restored",
      sessionId: targetSessionId,
      action: "fork",
      archivedSessionId: snapshot.childSessionId,
    });
  } catch (err) {
    ctx.chatHistoryManager.createRewindSnapshot(targetSessionId, snapshot);
    ctx.send({ type: "error", message: `Recover rewind failed: ${getErrorMessage(err)}` });
  }
}
