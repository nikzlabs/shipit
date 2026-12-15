import type { WsServerMessage, ImageAttachment, FileAttachment, PermissionMode } from "../../shared/types.js";
import type { AgentCapabilities } from "../../shared/types/agent-types.js";
import type { ConnectionCtx, RunnerCtx, AppCtx } from "./types.js";
import { getErrorMessage, resolveFileAttachments, resolveUploadRefs, formatFileContext } from "../validation.js";
import type { AgentListenerDeps } from "./agent-listeners.js";
import { finalizeTurnRows } from "../chat-card-persistence.js";
import { postTurnCommit } from "./post-turn.js";
import { billingModeForRoute } from "../sessions.js";
import { resolveRunner } from "./resolve-runner.js";
import { parseCompactCommand } from "../../shared/compact-command.js";
import { parseGoalCommand } from "../../shared/goal-command.js";
import {
  shouldCompactBeforeTurn,
  compactionCardBefore,
  noteMissedCompaction,
  POST_MERGE_COMPACT_PROMPT,
} from "../compact-before-turn.js";
import { emitResetEligible } from "../services/pre-turn-reset.js";
import { applyPreTurnReset, type PreTurnResetHookResult } from "../pre-turn-reset-hook.js";
import { buildBugOutcomeNotice } from "../services/bug-report.js";
import { prepareCardOutcomeNotices } from "../services/card-kinds.js";
import { prepareRepoSessionOutcomeNotice } from "../services/repo-session-outcome-notice.js";
import { prepareSessionMessageOutcomeNotice } from "../services/session-message-outcome-notice.js";
import { containerPredatesShipIt, prepareInboxNotice } from "../services/session-inbox-notice.js";
import { routeVoiceNote } from "../voice/voice-note-router.js";
import type { SessionRunnerInterface, SystemTurnDeps, QueuedMessage } from "../session-runner.js";
import { startQueuedMessage, takeRunnableQueuedTurn } from "../queue-drain.js";
import { requeueDisplacedTurn, type SteerDeliveryDeps } from "../dispatch-steering.js";
import { nextSendOrder, queueEntryId } from "../queue-identity.js";
import {
  agentEnvTurnArgs,
  prepareSessionAgentEnvironment,
  finalizeSessionAgentEnvironment,
  repushSessionAgentToken,
  selectAgentEnvForPush,
} from "../session-agent-env.js";
import { buildAgentRunParams } from "../session-agent-run-params.js";
import { emitPrLifecycleAfterCommit } from "../services/pr-lifecycle.js";
import { detectAndReArmMergedSession, detectAndReArmResetSession } from "../services/pr-rearm.js";
import { buildPostTurnReleaseFlow } from "../services/release-flow.js";
import { executeAgentTurn } from "../turn-executor.js";
import { createPromptRepark, createPromptTakeLedger, type PromptTakeLedger } from "../turn-settlement.js";
import { claimTakenBeforeSubmit, currentTurnPhase, endOwnClaim } from "../turn-stop-request.js";
import {
  releaseResidentOnPendingRewind,
  releaseResidentOnSpawnChange,
  releaseResidentOnStatusCardChange,
  releaseResidentOnMcpSignInChange,
  releaseResidentOnServiceMcpChange,
} from "../resident-spawn-guard.js";
import { mcpSignInKey } from "../mcp-sign-in-spawn-record.js";
import { desiredSpawnIdentity, residentRouteNeedsRelease } from "../service-routing.js";
import { codeModeFor, withCodeMode } from "../code-mode.js";
import { autoMemoryFor, withAutoMemory } from "../claude-memory.js";
import { saveImagesToUploadsDir, assembleAgentPrompt } from "../prompt-assembly.js";
import { takeRoleStandingInstructions } from "../services/session-role.js";
import { dependencyGapAgentPrefix } from "../dependency-staleness.js";
import { locateStatusContext, sessionStatusTurnContext } from "../services/session-status.js";
import { imageHash, imageUrl } from "../transcript-projection.js";

export { selectAgentEnvForPush };

export { saveImagesToUploadsDir, assembleAgentPrompt };

type FullCtx = ConnectionCtx & RunnerCtx & AppCtx;

// Finalize partial rows before the next turn replaces in-progress history.
function persistInterruptedTurn(
  ctx: FullCtx,
  sessionId: string,
  runner: SessionRunnerInterface,
): void {
  try {
    finalizeTurnRows(ctx.chatHistoryManager, runner, sessionId);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes("database connection is not open")) return;
    throw err;
  }
}

export async function drainNextQueuedMessage(
  ctx: FullCtx,
  runner: SessionRunnerInterface | null,
  capturedSessionId: string | undefined,
  capturedSessionDir: string | null | undefined,
  emit: (msg: WsServerMessage) => void,
): Promise<void> {
  if (!runner) return;

  // A rebase or a restart can take the session during the awaited commit; it releases the queue.
  if (runner.sessionHold) return;

  // The Stop emptied the queue itself (docs/330): what waits now was sent after it.
  if (runner.messageQueue.length === 0) return;

  // Gate before the entry leaves the queue: past this point it is claimed, not queued.
  const next = takeRunnableQueuedTurn(runner);
  if (!next) return;
  emit({
    type: "queue_updated",
    sessionId: runner.sessionId,
    queue: runner.getQueueSnapshot(),
    dequeued: { id: queueEntryId(next), text: next.text },
  });
  runner.running = true;
  const claim = currentTurnPhase(runner);

  await startQueuedMessage(runner, next, (queued) =>
    runQueuedInteractiveMessage(ctx, runner, capturedSessionId, capturedSessionDir, emit, queued, claim),
  ).catch((err: unknown) => {
    console.error("[queue] Error processing queued message:", getErrorMessage(err));
    endOwnClaim(runner, claim);
  });
}

/**
 * docs/297 — true when the message is a `/goal` action this harness answers by
 * letting the user's own text reach the CLI. The CLI treats it as a command only
 * when it is the whole message, so nothing may be added before or after it.
 */
export function ridesTurnGoalCommand(
  text: string,
  capabilities: Pick<AgentCapabilities, "supportsGoals" | "goalActions"> | undefined,
): boolean {
  if (!(capabilities?.supportsGoals ?? false)) return false;
  const command = parseGoalCommand(text);
  return command !== null && capabilities?.goalActions?.[command.action] === "turn";
}

function isCompactCommandFor(ctx: FullCtx, text: string): boolean {
  const capable =
    ctx.agentRegistry.get(ctx.getActiveAgentId())?.capabilities.supportsCompaction ?? false;
  return capable && parseCompactCommand(text).match;
}

/**
 * planning#700 — before what reads the process's background work, and the spawn guards. Only
 * where this path reuses a resident process at all: with live steering on.
 */
async function attachIdleResidentForTurn(ctx: FullCtx, runner: SessionRunnerInterface | null | undefined): Promise<void> {
  if (!runner?.residentToAttach) return;
  const steering = ctx.agentRegistry.get(ctx.getActiveAgentId())?.capabilities.supportsSteering ?? false;
  if (ctx.credentialStore.getLiveSteering() && steering) await runner.attachIdleResident?.();
}

// Runs under the caller's claim on `running`, which keeps other turns out until the compaction.
export async function decideCompactBeforeTurn(
  ctx: FullCtx,
  runner: SessionRunnerInterface,
  sessionId: string,
  sessionDir: string,
  intent: boolean | undefined,
): Promise<boolean> {
  await attachIdleResidentForTurn(ctx, runner);
  return shouldCompactBeforeTurn({
    deps: {
      getSession: (id) => ctx.sessionManager.get(id),
      getPrStatus: (id) => ctx.sessionManager.getPrStatus(id),
      createGitManager: ctx.createGitManager,
      getAutoResetMergedBranch: () => ctx.credentialStore.getAutoResetMergedBranch(),
      markCompacted: (id, anchor) => ctx.sessionManager.setMergeContinueCompacted(id, anchor),
      getContextTokens: (id) =>
        ctx.usageManager.latestContextTokens(id, ctx.chatHistoryManager.latestCompactionCard(id)),
      mergeRecheckDeps: {
        verifyPrState: (id) =>
          ctx.prStatusPoller.forceVerifySessionPrState(id, { armAbsentDebounce: false }),
        awaitMergeHandling: (id) => ctx.prStatusPoller.awaitMergeHandling(id),
      },
    },
    runner,
    agentId: ctx.getActiveAgentId(),
    sessionId,
    sessionDir,
    ...(intent !== undefined ? { intent } : {}),
  });
}

export async function runCompactionAhead(
  ctx: FullCtx,
  runner: SessionRunnerInterface,
  queued: QueuedMessage,
  permissionMode: PermissionMode | undefined,
  claim: object | undefined,
): Promise<void> {
  const entry = { ...queued, compactContext: false, sendOrder: queued.sendOrder ?? nextSendOrder() };
  // planning#703 — the decision awaited: a turn of the CLI's own may hold the process now.
  if (claimTakenBeforeSubmit(runner, claim)) {
    requeueDisplacedTurn(runner, entry, steerDeliveryDeps(ctx));
    return;
  }
  runner.messageQueue.unshift(entry);
  runner.emitMessage({
    type: "message_queued",
    sessionId: runner.sessionId,
    id: queueEntryId(entry),
    text: queued.text,
    position: 1,
  });
  runner.running = true;
  await runAgentWithMessage(ctx, {
    userText: POST_MERGE_COMPACT_PROMPT,
    images: undefined,
    validatedFiles: [],
    agentSessionId: undefined,
    permissionMode,
    isNewSession: false,
    compact: true,
    silent: true,
    claim,
  });
}

function steerDeliveryDeps(ctx: FullCtx): SteerDeliveryDeps {
  return {
    steerInputs: () => ({
      liveSteering: ctx.credentialStore.getLiveSteering(),
      steeringCapable: ctx.agentRegistry.get(ctx.getActiveAgentId())?.capabilities.supportsSteering ?? false,
    }),
    listenerDeps: { chatHistoryManager: ctx.chatHistoryManager },
  };
}

async function runQueuedInteractiveMessage(
  ctx: FullCtx,
  runner: SessionRunnerInterface,
  capturedSessionId: string | undefined,
  capturedSessionDir: string | null | undefined,
  emit: (msg: WsServerMessage) => void,
  next: QueuedMessage,
  claim: object | undefined,
): Promise<void> {
  if (
    capturedSessionId && capturedSessionDir && !isCompactCommandFor(ctx, next.text)
    && await decideCompactBeforeTurn(ctx, runner, capturedSessionId, capturedSessionDir, next.compactContext)
  ) {
    await runCompactionAhead(ctx, runner, next, next.permissionMode, claim);
    return;
  }
  const nextImages = next.images && next.images.length > 0 ? next.images : undefined;
  const nextFileRefs = next.files && next.files.length > 0 ? next.files : undefined;
  let nextValidatedFiles: FileAttachment[] = [];
  if (nextFileRefs) {
    const dir = capturedSessionDir ?? ctx.workspaceDir;
    const fileResult = await resolveFileAttachments(nextFileRefs, dir);
    if (fileResult.error) {
      emit({ type: "error", message: fileResult.error });
      endOwnClaim(runner, claim);
      return;
    }
    nextValidatedFiles = fileResult.files;
  }
  let allNextImages = nextImages;
  const nextUploadRefs = next.uploads && next.uploads.length > 0 ? next.uploads : undefined;
  if (nextUploadRefs) {
    const dir = capturedSessionDir ?? ctx.workspaceDir;
    const uploadResult = await resolveUploadRefs(nextUploadRefs, dir);
    if (uploadResult.error) {
      emit({ type: "error", message: uploadResult.error });
      endOwnClaim(runner, claim);
      return;
    }
    nextValidatedFiles = [...nextValidatedFiles, ...uploadResult.files];
    if (uploadResult.images.length > 0) {
      allNextImages = [...(allNextImages ?? []), ...uploadResult.images];
    }
  }
  const nextSession = capturedSessionId
    ? ctx.sessionManager.get(capturedSessionId)
    : undefined;
  try {
    await runAgentWithMessage(ctx, {
      userText: next.text,
      images: allNextImages,
      validatedFiles: nextValidatedFiles,
      agentSessionId: nextSession?.agentSessionId,
      permissionMode: next.permissionMode,
      isNewSession: false,
      uploadPaths: nextUploadRefs?.map((u) => u.path),
      ...(next.dictated ? { dictated: true } : {}),
      ...(next.resetMergedBranch !== undefined ? { resetMergedBranch: next.resetMergedBranch } : {}),
      ...(isCompactCommandFor(ctx, next.text) ? { compact: true } : {}),
      // A viewer that did not send it has the text alone from `dequeued`; the echo carries
      // the attachments to the bubble with this id (planning#691).
      userEcho: { clientRequestId: queueEntryId(next) },
      queued: next,
      claim,
    });
  } catch (err) {
    console.error("[queue] Error processing queued message:", getErrorMessage(err));
    endOwnClaim(runner, claim);
  }
}

interface RunAgentWithMessageOpts {
  userText: string;
  images?: ImageAttachment[];
  validatedFiles: FileAttachment[];
  agentSessionId?: string;
  permissionMode?: PermissionMode;
  isNewSession: boolean;
  uploadPaths?: string[];
  /** docs/298 — the harness reads this text as its own command only when the prompt
   *  is exactly the command, so nothing may be prepended or appended. */
  verbatim?: boolean;
  userReview?: { filePaths: string[]; commentCount: number };
  compact?: boolean;
  /** false skips reset; true/undefined follows the global setting. */
  resetMergedBranch?: boolean;
  silent?: boolean;
  dictated?: boolean;
  /** Presence enables echo. */
  userEcho?: { clientRequestId?: string };
  /** planning#703 — the message as it waits in the queue, when it must wait for a turn after all. */
  queued?: QueuedMessage;
  /** planning#703 — the turn phase the caller claimed `running` with, before its own awaits. */
  claim: object | undefined;
}

/**
 * planning#609 — the takes below are performed one at a time and handed over in one go at
 * the end, so composition owns them for its whole length. A throw in that window — an
 * image written to disk, a read of a database shutdown has closed — would otherwise spend
 * a take on a turn no agent ever saw.
 */
export async function runAgentWithMessage(ctx: FullCtx, opts: RunAgentWithMessageOpts): Promise<void> {
  const takes = createPromptTakeLedger();
  try {
    await composeAndRunAgentTurn(ctx, opts, takes);
  } finally {
    takes.reparkIfNotHandedOver();
  }
}

async function composeAndRunAgentTurn(
  ctx: FullCtx,
  opts: RunAgentWithMessageOpts,
  takes: PromptTakeLedger,
): Promise<void> {
  const { userText, images, validatedFiles, permissionMode, isNewSession, uploadPaths, userReview } = opts;

  // Capture before awaits: the user can switch sessions during this turn.
  const capturedSessionId = ctx.getActiveAppSessionId();
  const capturedSessionDir = ctx.getActiveSessionDir();
  const runner = resolveRunner(ctx, capturedSessionId);
  const { claim } = opts;
  const turnStartHeadHash = capturedSessionDir
    ? await ctx.createGitManager(capturedSessionDir).getHeadHash()
    : null;

  if (capturedSessionId) ctx.sessionManager.track(capturedSessionId);

  const agentId = ctx.getActiveAgentId();

  const effectivePermissionMode: PermissionMode | undefined =
    permissionMode === "guarded" && (runner?.guardedUnavailable ?? false) ? undefined : permissionMode;

  const agentInfo = ctx.agentRegistry.get(agentId);
  const useStreaming = ctx.credentialStore.getLiveSteering() && (agentInfo?.capabilities.supportsSteering ?? false);
  await attachIdleResidentForTurn(ctx, runner);

  const emit = (m: WsServerMessage): void => {
    if (runner) runner.emitMessage(m);
    else ctx.send(m);
  };
  const sessionId = capturedSessionId ?? runner?.sessionId ?? "";

  const historyImages = images?.map((img) => ({ data: img.data, mediaType: img.mediaType }));
  const historyFiles = validatedFiles.length > 0
    ? validatedFiles.map((f) => ({
        path: f.path,
        contentPreview: f.content.slice(0, 200),
        startLine: f.startLine,
        endLine: f.endLine,
      }))
    : undefined;
  const persistUserMessage = (sessionId: string): number | undefined => {
    if (opts.silent) return undefined;
    return ctx.chatHistoryManager.append(sessionId, {
      role: "user",
      text: userText,
      images: historyImages,
      files: historyFiles,
      uploadPaths: uploadPaths && uploadPaths.length > 0 ? uploadPaths : undefined,
      ...(userReview ? { userReview } : {}),
      // Match the echo's identity so identical messages remain distinct.
      ...(opts.userEcho?.clientRequestId ? { clientRequestId: opts.userEcho.clientRequestId } : {}),
    });
  };

  // Emit after persistence: image URLs resolve against the stored row.
  const userEcho = opts.userEcho
    ? {
        ...(opts.userEcho.clientRequestId ? { clientRequestId: opts.userEcho.clientRequestId } : {}),
        ...(historyImages && sessionId
          ? {
              images: historyImages.map((img) => ({
                mediaType: img.mediaType,
                src: imageUrl(sessionId, imageHash(img.data)),
              })),
            }
          : {}),
        ...(historyFiles ? { files: historyFiles } : {}),
        ...(uploadPaths && uploadPaths.length > 0 ? { uploadPaths } : {}),
        ...(userReview ? { userReview } : {}),
      }
    : undefined;

  // docs/297 — a goal command the harness runs as a turn is a NATIVE CLI command:
  // the CLI reads it only when it is the whole message, and reads everything after
  // `/goal ` as the objective. So it is delivered verbatim, and the notices that
  // would otherwise ride it are left pending for the next turn rather than eaten.
  const ridesTurnAsCommand =
    !opts.compact && (opts.verbatim ?? ridesTurnGoalCommand(userText, agentInfo?.capabilities));

  // docs/303 req 36 — the harness answers this turn by compacting the conversation, so it
  // produces no work of the agent's own. A verbatim `/goal` is deliberately not one: it is
  // delivered whole for the same reason, but the harness answers it by starting work.
  const harnessCommand = opts.compact === true;

  // Compaction must neither move the branch nor receive instructions to resume work.
  let resetHook: PreTurnResetHookResult = { agentPrefix: "" };
  if (capturedSessionId && capturedSessionDir && runner && !opts.compact && !ridesTurnAsCommand) {
    resetHook = await applyPreTurnReset({
      deps: {
        sessionManager: ctx.sessionManager,
        prStatusPoller: ctx.prStatusPoller,
        createGitManager: ctx.createGitManager,
        sseBroadcast: ctx.sseBroadcast,
        chatHistoryManager: ctx.chatHistoryManager,
        getAutoResetMergedBranch: () => ctx.credentialStore.getAutoResetMergedBranch(),
      },
      runner,
      sessionId: capturedSessionId,
      sessionDir: capturedSessionDir,
      ...(opts.resetMergedBranch !== undefined ? { intent: opts.resetMergedBranch } : {}),
    });
  }
  const resetAgentPrefix = resetHook.agentPrefix;

  const pendingAgentNotice =
    capturedSessionId && !opts.compact && !ridesTurnAsCommand
      ? ctx.sessionManager.consumePendingAgentNotice(capturedSessionId) ?? ""
      : "";
  // Consumption clears the notice; a turn that never reaches an agent must put it back
  // (planning#609). Appended, so a notice recorded while this turn ran keeps its place.
  takes.add(resetHook.repark);
  if (capturedSessionId && pendingAgentNotice) {
    takes.add(createPromptRepark(
      `the pending agent notice for ${capturedSessionId}`,
      () => { ctx.sessionManager.appendPendingAgentNotice(capturedSessionId, pendingAgentNotice); },
    ));
  }

  // planning#703 — after the last await of the setup, so nothing can come between this and the
  // take below, and before the spawn guards, which could end that turn's process.
  if (runner && claimTakenBeforeSubmit(runner, claim)) {
    requeueDisplacedTurn(runner, opts.queued, steerDeliveryDeps(ctx));
    if (sessionId) resetHook.ensureRecorded?.(sessionId);
    return;
  }

  // Release stale credentials before the executor captures a process to write into.
  const failoverSession = capturedSessionId ? ctx.sessionManager.get(capturedSessionId) : undefined;
  if (
    useStreaming &&
    residentRouteNeedsRelease(failoverSession, agentId, runner, {
      credentialStore: ctx.credentialStore,
      ...(ctx.providerAccountManager ? { providerAccountManager: ctx.providerAccountManager } : {}),
    })
  ) {
    const resident = runner?.getAgent() ?? null;
    if (resident) {
      // Settle before removing the listener that handles superseded.
      resident.emit("superseded");
      // Late done/error events must not finalize the next turn's state.
      try {
        resident.removeAllListeners();
      } catch {
        // Best-effort: an adapter without listeners is already the state we want.
      }
      try {
        resident.kill();
      } catch {
        // Already gone is the state we wanted.
      }
      runner?.setAgent(null);
    }
  }
  if (useStreaming && capturedSessionId) {
    releaseResidentOnSpawnChange(
      runner,
      withAutoMemory(
        withCodeMode(
          desiredSpawnIdentity(ctx.sessionManager, capturedSessionId, agentId),
          codeModeFor(agentId, ctx.credentialStore, ctx.sessionManager.get(capturedSessionId)),
        ),
        autoMemoryFor(agentId, ctx.credentialStore),
      ),
    );
    releaseResidentOnPendingRewind(runner, ctx.sessionManager.get(capturedSessionId)?.agentResumeAt);
  }
  if (useStreaming) {
    releaseResidentOnStatusCardChange(runner, ctx.credentialStore.getSessionStatusCard());
    releaseResidentOnServiceMcpChange(runner, runner?.serviceMcp?.()?.servers ?? null);
    releaseResidentOnMcpSignInChange(runner, mcpSignInKey(ctx.credentialStore));
  }
  const existingAgent = useStreaming ? (runner?.getAgent() ?? null) : null;
  const currentAgent = existingAgent ?? ctx.agentFactory(agentId);
  if (!existingAgent && runner) runner.setAgent(currentAgent);
  if (existingAgent) {
    existingAgent.emit("reused");
    existingAgent.removeAllListeners();
  }

  const bugOutcomeNotice =
    capturedSessionId && !opts.compact && !ridesTurnAsCommand
      ? buildBugOutcomeNotice(ctx.chatHistoryManager.consumeUnreportedBugOutcomes(capturedSessionId))
      : "";

  // Read, never consumed here (docs/299-agent-settings-access req 8): the receipt
  // below is settled by the turn, so an outcome that never reaches the agent
  // rides the next turn instead of being lost.
  //
  // req 8 says "the next turn" and names no kind, so an automatic turn carries it
  // too. The two exclusions are turns with nowhere to put it — compaction, whose
  // prompt is an instruction to summarise and whose result replaces the context,
  // and a verbatim command, which the harness reads only when the prompt is
  // exactly the command.
  const cardOutcomes =
    capturedSessionId && !opts.compact && !ridesTurnAsCommand
      ? prepareCardOutcomeNotices(
          {
            chatHistoryManager: ctx.chatHistoryManager,
            settingsProposals: ctx.settingsProposals,
            scheduleProposals: ctx.scheduleProposals,
            scheduleNotesRequests: ctx.scheduleNotesRequests,
          },
          capturedSessionId,
        )
      : [];
  // docs/303-cross-repo-session-proposal req 11 — at-least-once, with the same
  // exclusions as the card outcomes above.
  const repoSessionOutcome =
    capturedSessionId && !opts.compact && !ridesTurnAsCommand
      ? prepareRepoSessionOutcomeNotice({ chatHistoryManager: ctx.chatHistoryManager }, capturedSessionId)
      : null;
  // docs/314-session-message-proposal req 14 — the same again.
  const sessionMessageOutcome =
    capturedSessionId && !opts.compact && !ridesTurnAsCommand
      ? prepareSessionMessageOutcomeNotice({ chatHistoryManager: ctx.chatHistoryManager }, capturedSessionId)
      : null;
  // docs/328-session-message-inbox — the same again.
  const inboxNotice =
    capturedSessionId && ctx.sessionInboxStore && !opts.compact && !ridesTurnAsCommand
      ? prepareInboxNotice(ctx.sessionInboxStore, capturedSessionId, {
          inline: containerPredatesShipIt(ctx.containerManager, capturedSessionId),
        })
      : null;
  const noticeDeliveries = [...cardOutcomes, repoSessionOutcome, sessionMessageOutcome, inboxNotice]
    .filter((d) => d !== null);

  const activeDir = ctx.getActiveDir();
  const fileContext = validatedFiles.length > 0 ? formatFileContext(validatedFiles) : "";
  const imageContext =
    images && images.length > 0 && activeDir ? saveImagesToUploadsDir(images, activeDir) : "";
  const dependencyPrefix = opts.compact ? "" : dependencyGapAgentPrefix(runner?.dependencyGap);
  // docs/303 req 35 — read, never consumed: the card is standing state, so it rides
  // every turn. Last in the prefix, so the one-shot notices keep the top.
  const statusContext =
    capturedSessionId && !opts.compact && !ridesTurnAsCommand
      ? sessionStatusTurnContext(
          { sessionManager: ctx.sessionManager, credentialStore: ctx.credentialStore },
          capturedSessionId,
        )
      : "";
  const agentPrefix = [
    pendingAgentNotice,
    bugOutcomeNotice,
    ...cardOutcomes.map((o) => o.notice),
    repoSessionOutcome?.notice,
    sessionMessageOutcome?.notice,
    inboxNotice?.notice,
    resetAgentPrefix,
    dependencyPrefix,
    statusContext,
  ]
    .filter(Boolean)
    .join("\n\n");
  // docs/303 req 35 — where a retry of this turn swaps its own rendering in. The prefix
  // heads the prompt, so its offset is the prompt's.
  const insertedStatusContext = locateStatusContext(agentPrefix, statusContext);
  // takeRoleStandingInstructions is a take: reading it on a verbatim turn, which
  // cannot carry it, would destroy the role's brief for good.
  const role = capturedSessionId && !ridesTurnAsCommand
    ? takeRoleStandingInstructions(capturedSessionId, {
        sessionManager: ctx.sessionManager,
        credentialStore: ctx.credentialStore,
      })
    : { instructions: "" };
  const roleContext = role.instructions;
  takes.add(role.repark);
  const prompt = ridesTurnAsCommand
    ? userText.trim()
    : (agentPrefix ? `${agentPrefix}\n\n` : "") +
      assembleAgentPrompt({
        userText,
        fileContext,
        imageContext,
        dictated: opts.dictated,
        ...(roleContext ? { roleContext } : {}),
      });

  const afterUserMessagePersisted = resetHook.afterUserMessagePersisted;

  const listenerDeps: AgentListenerDeps = {
    sessionManager: ctx.sessionManager,
    chatHistoryManager: ctx.chatHistoryManager,
    usageManager: ctx.usageManager,
    sseBroadcast: ctx.sseBroadcast,
    broadcastLog: ctx.broadcastLog,
    getSelectedModel: ctx.getSelectedModel,
    recordAgentRateLimits: ctx.recordAgentRateLimits,
    getSubscriptionLimitsSnapshot: ctx.getSubscriptionLimitsSnapshot,
    markSessionAccountExhausted: ctx.markSessionAccountExhausted,
    nudgeClaudeOAuthRefresh: ctx.nudgeClaudeOAuthRefresh,
    onAgentAuthRequired: ctx.onAgentAuthRequired,
    deliverVoiceNote: (payload, runner, source) =>
      void routeVoiceNote(payload, {
        runner,
        sessionId: runner.sessionId,
        credentialStore: ctx.credentialStore,
        source,
        chatHistoryManager: ctx.chatHistoryManager,
      }),
  };

  const continuation = ctx.quotaContinuation;
  const deps: SystemTurnDeps = {
    answerHold: ctx.sessionManager,
    agentFactory: (id) => ctx.agentFactory(id),
    ...(ctx.ensureAgentTokenFresh ? { ensureAgentTokenFresh: ctx.ensureAgentTokenFresh } : {}),
    autoCommit: async (sessionDir, summary) => {
      const git = ctx.createGitManager(sessionDir);
      const parentHash = await git.getHeadHash();
      const { commitHash, conflictedFiles, rebaseInProgress, secretFindings, unreadable, hookFailure } =
        await git.autoCommit(summary);
      return {
        commitHash, parentHash, conflictedFiles, rebaseInProgress,
        secretFindings, unreadable, hookFailure,
      };
    },
    scheduleAutoPush: (sessionDir, sessionId) => ctx.scheduleAutoPush(ctx.createGitManager(sessionDir), sessionId),
    statusCardEnabled: () => ctx.credentialStore.getSessionStatusCard(),
    steerInputs: () => ({
      liveSteering: ctx.credentialStore.getLiveSteering(),
      steeringCapable: agentInfo?.capabilities.supportsSteering ?? false,
    }),
    sessionStatusContext: (sessionId) =>
      sessionStatusTurnContext(
        { sessionManager: ctx.sessionManager, credentialStore: ctx.credentialStore },
        sessionId,
      ),
    listenerDeps,
    buildRunParams: async (sessionId, id, p, turnRoute) => {
      // At spawn: the CLI may have reported its conversation since this connection read it.
      const session = ctx.sessionManager.get(sessionId);
      return buildAgentRunParams({
        deps: {
          credentialStore: ctx.credentialStore,
          githubAuthManager: ctx.githubAuthManager,
          sessionManager: ctx.sessionManager,
          readSystemPrompt: ctx.readSystemPrompt,
          getSelectedModel: ctx.getSelectedModel,
          getSelectedReasoning: ctx.getSelectedReasoning,
          ...(ctx.runParamsPreps ? { runParamsPreps: ctx.runParamsPreps } : {}),
        },
        sessionId,
        agentId: id,
        prompt: p,
        ...(turnRoute ? { turnRoute } : {}),
        sessionDir: activeDir,
        ...(session?.agentSessionId !== undefined ? { agentSessionId: session.agentSessionId } : {}),
        ...(effectivePermissionMode !== undefined ? { permissionMode: effectivePermissionMode } : {}),
        ...(opts.compact ? { compact: true } : {}),
        serviceMcp: runner?.serviceMcp?.() ?? null,
      });
    },
    prepareAgentEnv: async (sessionId, id, envOpts) => {
      return prepareSessionAgentEnvironment(runner, {
        sessionId,
        agentId: id,
        enforceAccountRouting: true,
        ...agentEnvTurnArgs(envOpts),
        deps: {
          credentialsDir: ctx.credentialsDir,
          credentialStore: ctx.credentialStore,
          sessionManager: ctx.sessionManager,
          providerAccountManager: ctx.providerAccountManager,
          ...(ctx.ensureAgentTokenFresh ? { ensureAgentTokenFresh: ctx.ensureAgentTokenFresh } : {}),
        },
      });
    },
    routeLabel: (routeId) =>
      ctx.providerAccountManager?.getByRouteId(routeId)?.label
      ?? ctx.credentialStore.getCredentialRoute(routeId)?.label,
    routeProfile: (kind, routeId) => {
      const row = ctx.providerAccountManager?.getByRouteId(routeId)
        ?? ctx.credentialStore.getCredentialRoute(routeId);
      if (row) return { billingMode: row.billingMode, serviceId: row.serviceId };
      const mode = billingModeForRoute(kind, routeId);
      return mode ? { billingMode: mode } : undefined;
    },
    finalizeAgentEnv: (sessionId, id, capturedRoute) => {
      finalizeSessionAgentEnvironment(runner, {
        sessionId,
        agentId: id,
        ...(capturedRoute ? { capturedRoute } : {}),
        deps: {
          credentialsDir: ctx.credentialsDir,
          credentialStore: ctx.credentialStore,
          sessionManager: ctx.sessionManager,
          providerAccountManager: ctx.providerAccountManager,
        },
      });
    },
    repushSessionAgentToken: (sessionId, id) => {
      repushSessionAgentToken(runner, {
        sessionId,
        agentId: id,
        deps: { credentialsDir: ctx.credentialsDir, sessionManager: ctx.sessionManager },
      });
    },
    commitTurn: ({ sessionDir, sessionId, summary, turnStartHeadHash: tsh, runner: r, emit, deferPushArm }) =>
      postTurnCommit(ctx, {
        sessionDir,
        sessionId,
        emit,
        turnSummary: summary,
        turnStartHeadHash: tsh,
        runner: r,
        ...(deferPushArm ? { deferPushArm } : {}),
      }),
    postTurnPrFlow: async (sessionId, sessionDir, commitHash, emit) => {
      await detectAndReArmMergedSession({
        deps: {
          sessionManager: ctx.sessionManager,
          prStatusPoller: ctx.prStatusPoller,
          createGitManager: ctx.createGitManager,
          sseBroadcast: ctx.sseBroadcast,
        },
        sessionId,
        sessionDir,
      });
      await emitPrLifecycleAfterCommit({
        deps: {
          sessionManager: ctx.sessionManager,
          prStatusPoller: ctx.prStatusPoller,
          githubAuthManager: ctx.githubAuthManager,
          credentialStore: ctx.credentialStore,
          chatHistoryManager: ctx.chatHistoryManager,
          generateText: ctx.generateText,
          createGitManager: ctx.createGitManager,
        },
        sessionId,
        sessionDir,
        commitHash,
        emit,
      });
    },
    postTurnReArmReset: async (sessionId, sessionDir, emit) => {
      await detectAndReArmResetSession({
        deps: {
          sessionManager: ctx.sessionManager,
          prStatusPoller: ctx.prStatusPoller,
          createGitManager: ctx.createGitManager,
          sseBroadcast: ctx.sseBroadcast,
        },
        sessionId,
        sessionDir,
        emit,
      });
      try {
        await emitResetEligible(
          {
            getSession: (id) => ctx.sessionManager.get(id),
            getPrStatus: (id) => ctx.sessionManager.getPrStatus(id),
            createGitManager: ctx.createGitManager,
          },
          { sessionId, sessionDir, origin: "post-turn", emit },
        );
      } catch (err) {
        console.error(`[pre-turn-reset] post-turn eligibility signal failed for ${sessionId}:`, err);
      }
    },
    ...(ctx.runRequestedRestart ? { runRequestedRestart: ctx.runRequestedRestart } : {}),
    ...(ctx.runRequestedCompaction ? { runRequestedCompaction: ctx.runRequestedCompaction } : {}),
    ...(continuation ? {
      recordStandDown: (args) => continuation.recordStandDown(args),
      continueAfterStandDown: async (sessionId) => { await continuation.continueNow(sessionId); },
      recordTransientProviderError: (args) => { continuation.recordTransientProviderError(args); },
    } : {}),
    ...(ctx.reportStoppedBackgroundJobs
      ? { reportStoppedBackgroundJobs: ctx.reportStoppedBackgroundJobs }
      : {}),
    postTurnReleaseFlow: buildPostTurnReleaseFlow({
      getReleaseStatusPoller: () => ctx.releaseStatusPoller,
      sessionManager: ctx.sessionManager,
    }),
  };

  const onInterruptedTurn = (): void => {
    if (!runner || !capturedSessionId) return;
    persistInterruptedTurn(ctx, capturedSessionId, runner);
    // Prevent reconnect replay from duplicating the finalized history.
    runner.clearTurnEventBuffer();
  };

  // Once: an adopted turn of the CLI's own drains again, after its reset cleared the cards.
  let compactionChecked = false;
  const cardBefore = opts.silent && capturedSessionId
    ? compactionCardBefore(ctx.chatHistoryManager, capturedSessionId)
    : null;
  const drainNext = (): Promise<void> => {
    if (opts.silent && !compactionChecked && runner && capturedSessionId) {
      compactionChecked = true;
      noteMissedCompaction(runner, ctx.chatHistoryManager, capturedSessionId, cardBefore);
    }
    return drainNextQueuedMessage(ctx, runner, capturedSessionId, capturedSessionDir, emit);
  };

  // Record the branch move even if the turn fails before the user-row hook.
  try {
    takes.handOver();
    await executeAgentTurn(runner, deps, currentAgent, {
      agentId,
      sessionId,
      prompt,
      // Use was recorded when the turn started, before its async setup.
      continuesTurn: true,
      ...(insertedStatusContext ? { statusContext: insertedStatusContext } : {}),
      userText,
      ...(effectivePermissionMode !== undefined ? { permissionMode: effectivePermissionMode } : {}),
      ...(opts.compact ? { compact: true } : {}),
      ...(ridesTurnAsCommand ? { verbatimCommand: true } : {}),
      ...(opts.silent !== undefined ? { silent: opts.silent } : {}),
      ...(harnessCommand ? { harnessCommand: true } : {}),
      emitUserEcho: userEcho !== undefined,
      ...(userEcho ? { userEcho } : {}),
      persistUserMessage,
      ...(afterUserMessagePersisted ? { afterUserMessagePersisted } : {}),
      isNewSession,
      fallbackTitle: userText.slice(0, 80) || "New session",
      turnStartHeadHash,
      // Adopted CLI turns need their own starting HEAD in the captured directory.
      ...(capturedSessionDir
        ? { readTurnStartHeadHash: () => ctx.createGitManager(capturedSessionDir).getHeadHash() }
        : {}),
      drainNext,
      emit,
      useStreaming,
      reuseExistingAgent: existingAgent !== null,
      emitErrorOnNoResult: true,
      onInterruptedTurn,
      ...(noticeDeliveries.length > 0 ? { noticeDeliveries } : {}),
      ...(takes.reparks.length > 0 ? { promptReparks: takes.reparks } : {}),
    });
  } finally {
    if (sessionId) resetHook.ensureRecorded?.(sessionId);
  }
}
