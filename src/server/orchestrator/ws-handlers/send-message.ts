import fs from "node:fs/promises";
import type { AgentProcess, WsClientMessage, ImageAttachment, FileAttachment, FileContextRef, UploadRef } from "../../shared/types.js";
import type { ConnectionCtx, RunnerCtx, AppCtx } from "./types.js";
import { validateImages, imageAttachmentRefusal, resolveFileAttachments, resolveUploadRefs } from "../validation.js";
import { parseCompactCommand } from "../../shared/compact-command.js";
import { parseGoalCommand } from "../../shared/goal-command.js";
import { handleGoalCommand } from "./goal-command.js";
import { isCommandInvocation } from "../../shared/command-invocation.js";
import { modelSelectionOf } from "../session-agent-env.js";
import { graduateSession } from "../services/graduate-session.js";
import { pinIssueSeededSession } from "../services/issue-seeded-session.js";
import { markIssueStartedFromSeed } from "../issue-lifecycle.js";
import { attachSeededIssue } from "../services/issue-sessions.js";
import { recordSteeredMessage, persistTurnInProgress, requeueUndeliveredSteers } from "./agent-listeners.js";
import { persistCardTransition } from "../chat-card-persistence.js";
import type { QueuedMessage, SessionRunnerInterface } from "../session-runner.js";
import { decideCompactBeforeTurn, runCompactionAhead, runAgentWithMessage } from "./agent-execution.js";
import { resolveRunner } from "./resolve-runner.js";
import { isArchived } from "../archived-session.js";
import { lastSteerSettled, prepareSteer, shouldSteerMessage, syncPermissionMode, userMessageWaits } from "../dispatch-steering.js";
import { currentTurnPhase, turnInSetup, turnTakesMessages } from "../turn-stop-request.js";
import { releaseQueuedTurn } from "../queue-drain.js";
import { turnCommitSettled } from "../turn-admission.js";
import { settleNetworkModeWrites } from "../services/network-mode-writes.js";
import { prepareDispatch, type PreparedDispatch } from "../prepared-dispatch.js";
import { toQueuedMessage } from "../session-runner.js";
import { agentAdmissionError } from "../services/agent-auth-gate.js";
import { imageHash, imageUrl } from "../transcript-projection.js";
import { acquireTurnClaimGate } from "./turn-claim-gate.js";
import { takeOfferedActions } from "../services/session-status.js";
import { nextSendOrder, queueEntryId } from "../queue-identity.js";
import { returnLateEntry, sentBeforeStop } from "../queue-return.js";

type FullCtx = ConnectionCtx & RunnerCtx & AppCtx;

type WsSendMessage = Extract<WsClientMessage, { type: "send_message" }>;
type WsAnswerQuestion = Extract<WsClientMessage, { type: "answer_question" }>;

function ensureActiveAgentAuthenticated(ctx: FullCtx): boolean {
  const activeAgentId = ctx.getActiveAgentId();

  const refusal = agentAdmissionError(ctx.agentRegistry, activeAgentId);
  if (refusal) {
    ctx.send({ type: "error", message: refusal });
    return false;
  }
  return true;
}

/**
 * docs/299-collapsed-turns req 12. Accepting the message records the submission, because this
 * handler can still refuse what the browser sent. `persistCardTransition`, not a bare database
 * write: while the card's own turn runs, the next turn rebuild would undo that write.
 */
export function recordActionChecklistSubmission(
  ctx: Pick<FullCtx, "getActiveAppSessionId" | "chatHistoryManager">,
  runner: SessionRunnerInterface,
  cardId: string,
): void {
  const sessionId = ctx.getActiveAppSessionId();
  if (!sessionId) return;
  // First submission wins: `submittedAt` records that the user acted, not how often.
  if (ctx.chatHistoryManager.findActionChecklistCard(sessionId, cardId)?.submittedAt) return;
  const submittedAt = new Date().toISOString();
  persistCardTransition(
    runner,
    { chatHistoryManager: ctx.chatHistoryManager, sessionId },
    (m) => m.actionChecklist?.cardId === cardId,
    (m) => ({ ...m, actionChecklist: { ...m.actionChecklist!, submittedAt } }),
    () => { ctx.chatHistoryManager.updateActionChecklistCard(sessionId, cardId, { submittedAt }); },
  );
  runner.emitMessage({ type: "action_checklist_update", sessionId, cardId, submittedAt });
}

/**
 * docs/303-session-status-card req 17. Not awaited, because the acceptance points must not wait for
 * a write; `takeOfferedActions` serializes per session, so submits keep their order.
 */
export function recordSessionStatusOffersTaken(
  ctx: Pick<FullCtx, "getActiveAppSessionId" | "sessionManager">,
  offerIds: string[] | undefined,
): void {
  if (!offerIds || offerIds.length === 0) return;
  const sessionId = ctx.getActiveAppSessionId();
  if (!sessionId) return;
  void takeOfferedActions(
    { sessionManager: ctx.sessionManager },
    sessionId,
    offerIds,
  ).catch((err: unknown) => {
    console.error(`[session-status] failed to mark offers taken for ${sessionId}:`, err);
  });
}

export async function handleSendMessage(
  ctx: FullCtx,
  msg: WsSendMessage,
): Promise<void> {
  // docs/154 — before the auth gate: reading or clearing a goal starts no turn.
  const goalCommand = parseGoalCommand(msg.text);
  const caps = ctx.agentRegistry.get(ctx.getActiveAgentId())?.capabilities;

  // docs/299-native-command-prompt — the harness reads its own command only when the message is
  // exactly the command (measured: text before it means no command at all, text after it lands in
  // the argument). Attachments have nowhere to go, so refuse before the message can be queued or
  // answered out of band; an upload becomes a file downstream like the rest. An `error`, not a
  // notice: only the error handler settles the bubble and spinner the browser added for the send.
  const nativeCommand = isCommandInvocation(msg.text, caps?.skillInvocationPrefix);
  if (nativeCommand && (msg.images?.length || msg.files?.length || msg.uploads?.length)) {
    ctx.send({
      type: "error",
      message:
        `\`${msg.text.trimStart().split(/\s/, 1)[0]}\` reaches the agent's CLI as a command, so it `
        + "cannot carry attachments. Send them in a separate message.",
      ...(msg.requestId ? { requestId: msg.requestId } : {}),
    });
    return;
  }
  const mode = goalCommand
    ? (caps?.goalActions ? caps.goalActions[goalCommand.action] : "control")
    : undefined;
  // undefined -> intercept and refuse; "control" -> intercept and execute; "turn" -> do not intercept
  if (goalCommand && (caps?.supportsGoals ?? false) && mode !== "turn") {
    // The runner and agent belong to this socket's session; another session's frame would reach the wrong thread.
    const activeSessionId = ctx.getActiveAppSessionId() ?? undefined;
    if (msg.sessionId && msg.sessionId !== activeSessionId) {
      console.warn(`[goal] ignored a /goal for ${msg.sessionId} on the connection for ${activeSessionId ?? "no session"}`);
      return;
    }
    await handleGoalCommand(ctx, goalCommand, activeSessionId);
    return;
  }

  if (!ensureActiveAgentAuthenticated(ctx)) return;

  const compactCapable =
    ctx.agentRegistry.get(ctx.getActiveAgentId())?.capabilities.supportsCompaction ?? false;
  const compactParsed = parseCompactCommand(msg.text);
  const isCompactRequest = compactParsed.match && compactCapable;

  const images: ImageAttachment[] | undefined = msg.images && msg.images.length > 0 ? msg.images : undefined;
  if (images) {
    const imageError = validateImages(images);
    if (imageError) {
      ctx.send({ type: "error", message: imageError });
      return;
    }
  }

  // Check the target session's model, which can differ from the connection's.
  const targetSessionId = msg.sessionId ?? ctx.getActiveAppSessionId();
  const targetSession = targetSessionId ? ctx.sessionManager.get(targetSessionId) : undefined;
  const visionRefusal = imageAttachmentRefusal(
    targetSession ? modelSelectionOf(targetSession) : undefined,
    images,
    msg.uploads,
  );
  if (visionRefusal) {
    ctx.send({ type: "error", message: visionRefusal });
    return;
  }

  // Before the gate, which can wait: a Stop tells what was sent before it by this order.
  const sendOrder = nextSendOrder();
  // planning#575 — take the gate before the first read of turn state, so sends decide in arrival order.
  const releaseTurnClaim = await acquireSendGate(targetSessionId);
  try {
    await decideAndRunSend(ctx, msg, { images, isCompactRequest, compactParsed, nativeCommand, releaseTurnClaim, sendOrder });
  } finally {
    releaseTurnClaim();
  }
}

interface GatedSend {
  images: ImageAttachment[] | undefined;
  isCompactRequest: boolean;
  compactParsed: { match: boolean; instructions?: string };
  /** docs/299-native-command-prompt — steered text is not read as a command, so it waits for a turn. */
  nativeCommand: boolean;
  /** Call as soon as the turn is claimed; the `finally` covers every other exit. */
  releaseTurnClaim: () => void;
  /** planning#691 — when the message reached ShipIt. */
  sendOrder: number;
}

/** The release is called twice on the normal path; the gate documents that as harmless. */
async function acquireSendGate(sessionId: string | undefined): Promise<() => void> {
  return sessionId ? acquireTurnClaimGate(sessionId) : () => {};
}

/** The region planning#575 serialises: everything that reads or claims turn state. */
async function decideAndRunSend(
  ctx: FullCtx,
  msg: WsSendMessage,
  { images, isCompactRequest, compactParsed, nativeCommand, releaseTurnClaim, sendOrder }: GatedSend,
): Promise<void> {
  const targetSessionId = msg.sessionId ?? ctx.getActiveAppSessionId();
  if (targetSessionId && refuseArchived(ctx, targetSessionId)) return;

  const runnerForQueue = resolveRunner(ctx);
  if (runnerForQueue) runnerForQueue.assertCanDispatch();

  /**
   * docs/299-collapsed-turns req 12 — call at each point where the message is accepted: the steer,
   * the queue and the ordinary dispatch share none. An earlier call would record a checklist
   * as submitted, or an offer as taken, for a message that was then refused.
   */
  const checklistAccepted = () => {
    if (msg.actionChecklistCardId && runnerForQueue) {
      recordActionChecklistSubmission(ctx, runnerForQueue, msg.actionChecklistCardId);
    }
    recordSessionStatusOffersTaken(ctx, msg.sessionStatusOfferIds);
  };
  // The message as a dispatch: queued, put behind a compaction, or returned after a Stop.
  const typedDispatch = (): PreparedDispatch => prepareDispatch({
    text: msg.text,
    agentInterface: undefined,
    execution: "interactive",
    // Raw inputs; the turn resolves uploads again.
    images: msg.images,
    files: msg.files,
    uploads: msg.uploads,
    permissionMode: msg.permissionMode,
    activity: undefined,
    postTurn: undefined,
    automatic: undefined,
    heldId: undefined,
    onTurnComplete: undefined,
    deliveryId: undefined,
    dictated: msg.dictated,
    resetMergedBranch: msg.resetMergedBranch,
    compactContext: msg.compactContext,
    silent: undefined,
    clientRequestId: msg.requestId,
    sendOrder,
  });
  const heldByMerge = runnerForQueue?.mergeHold === true;
  if (runnerForQueue?.running || runnerForQueue?.sessionHold || heldByMerge) {
    const actuallyRunning = heldByMerge ? false : await runnerForQueue.verifyRunningState();
    // Recovery can start a queued turn; re-read the runner after verification.
    if (
      actuallyRunning || runnerForQueue.running || runnerForQueue.sessionHold
      || runnerForQueue.mergeHold
    ) {
      // Compacts the agent in the middle of its turn. A hold or a turn in setup also reaches
      // this branch; there the command waits its turn as a message.
      if (isCompactRequest && turnTakesMessages(runnerForQueue)) {
        const compactAgent = runnerForQueue.getAgent();
        if (compactAgent?.compact) {
          compactAgent.compact(compactParsed.instructions);
          const compactSessionId = ctx.getActiveAppSessionId();
          if (compactSessionId) {
            runnerForQueue.emitMessage({
              type: "compaction_status",
              sessionId: compactSessionId,
              active: true,
              trigger: "manual",
            });
          }
        }
        return;
      }
      // docs/303 — the dispatch queues the message, and a full queue still
      // throws: accept only once it is taken, so a refused message marks
      // nothing taken and submits no card.
      const queueTypedMessage = (): void => {
        if (runnerForQueue.dispatch(typedDispatch()).admitted !== "refused") checklistAccepted();
      };
      // Adapter capability does not prove the current process was started in streaming mode.
      const agentInfo = ctx.agentRegistry.get(ctx.getActiveAgentId());
      const steeringCapable = agentInfo?.capabilities.supportsSteering ?? false;
      const liveSteering = ctx.credentialStore.getLiveSteering();
      const streamingActive = runnerForQueue.isStreamingActive;

      // A newer message joins the queue behind one that still waits, and the delivery takes
      // them in queue order (`deliverWaitingMessages`).
      if (!heldByMerge && !nativeCommand && !userMessageWaits(runnerForQueue) && shouldSteerMessage({
        steeringCapable,
        liveSteering,
        streamingActive,
        takesMessages: turnTakesMessages(runnerForQueue),
      })) {
        const steeringAgent = runnerForQueue.getAgent();
        console.log(
          `[steer-send] runner=${runnerForQueue.sessionId} steeringCapable=${steeringCapable} liveSteering=${liveSteering} streamingActive=${streamingActive} agent=${steeringAgent ? "yes" : "null"} text=${JSON.stringify(msg.text.slice(0, 80))}`,
        );
        if (steeringAgent) {
          const capturedSessionId = ctx.getActiveAppSessionId();

          const steerDir = ctx.getActiveSessionDir() ?? ctx.workspaceDir;
          const prepared = await prepareSteer(steerDir, {
            text: msg.text,
            images,
            files: msg.files,
            uploads: msg.uploads,
            dictated: msg.dictated,
          });
          if ("error" in prepared) {
            ctx.send({ type: "error", message: prepared.error });
            return;
          }
          const steerPrompt = prepared.prompt;
          await lastSteerSettled(runnerForQueue);
          // The turn can end during the attachment reads above, and another can start, so the
          // steer is decided again. A steer into an idle agent starts a turn of the CLI's own
          // while the finished one commits; the message takes admission instead. A turn that
          // can take the steer gets it here, because a dispatch steers the text alone.
          const steerTarget = runnerForQueue.getAgent();
          const steerableNow = steerTarget !== null && !runnerForQueue.mergeHold
            && !sentBeforeStop(runnerForQueue, sendOrder)
            && !userMessageWaits(runnerForQueue) && shouldSteerMessage({
            steeringCapable,
            liveSteering,
            streamingActive: runnerForQueue.isStreamingActive,
            takesMessages: turnTakesMessages(runnerForQueue),
          });
          if (!steerableNow) {
            queueTypedMessage();
            return;
          }
          // Steering bypasses turn setup; update permission mode before sending.
          syncPermissionMode(runnerForQueue, steerTarget, msg.permissionMode);
          steerTarget.sendUserMessage(steerPrompt);

          const historyImages = prepared.images;
          const historyFiles = prepared.files;
          const steerUploadPaths = prepared.uploadPaths;

          checklistAccepted();

          if (capturedSessionId) {
            const clientRequestId = recordSteeredMessage(runnerForQueue, msg.text, {
              images: historyImages,
              files: historyFiles,
              uploadPaths: steerUploadPaths,
              assembledPrompt: steerPrompt,
              ...(msg.permissionMode !== undefined ? { permissionMode: msg.permissionMode } : {}),
              ...(msg.requestId ? { clientRequestId: msg.requestId } : {}),
              sendOrder,
            });
            persistTurnInProgress(ctx.chatHistoryManager, runnerForQueue, capturedSessionId);
            // Persist before emitting image URLs that resolve against the stored row.
            runnerForQueue.emitMessage({
              type: "message_steered",
              text: msg.text,
              sessionId: capturedSessionId,
              clientRequestId,
              images: historyImages?.map((img) => ({
                mediaType: img.mediaType,
                src: imageUrl(capturedSessionId, imageHash(img.data)),
              })),
              files: historyFiles,
              uploadPaths: steerUploadPaths,
            });
          }
          return;
        }
      }

      queueTypedMessage();
      return;
    }
  }

  const staleAgent = runnerForQueue?.getAgent() ?? null;
  if (staleAgent) {
    const staleAgentInfo = ctx.agentRegistry.get(ctx.getActiveAgentId());
    const persistentStreaming = (staleAgentInfo?.capabilities.supportsSteering ?? false)
      && ctx.credentialStore.getLiveSteering()
      && (runnerForQueue?.isStreamingActive ?? false);
    // A one-shot turn commits at its process's exit, which a kill would make the runner drop;
    // `turnCommitSettled` below waits for both.
    const exitEndsTurn = runnerForQueue?.turnCommitPending === true && !runnerForQueue.isStreamingActive;
    if (!persistentStreaming && !exitEndsTurn) {
      staleAgent.kill();
    }
  }

  const fileRefs: FileContextRef[] | undefined = msg.files && msg.files.length > 0 ? msg.files : undefined;
  let validatedFiles: FileAttachment[] = [];
  if (fileRefs) {
    const dir = ctx.getActiveSessionDir() ?? ctx.workspaceDir;
    const result = await resolveFileAttachments(fileRefs, dir);
    if (result.error) {
      ctx.send({ type: "error", message: result.error });
      return;
    }
    validatedFiles = result.files;
  }

  const uploadRefs: UploadRef[] | undefined = msg.uploads && msg.uploads.length > 0 ? msg.uploads : undefined;
  let allImages = images;
  if (uploadRefs) {
    const dir = ctx.getActiveSessionDir() ?? ctx.workspaceDir;
    const uploadResult = await resolveUploadRefs(uploadRefs, dir);
    if (uploadResult.error) {
      ctx.send({ type: "error", message: uploadResult.error });
      return;
    }
    validatedFiles = [...validatedFiles, ...uploadResult.files];
    if (uploadResult.images.length > 0) {
      allImages = [...(allImages ?? []), ...uploadResult.images];
      // Keep originals at stable paths so history can recognize sent uploads.
    }
  }

  const userText = msg.text;

  const effectiveSessionId = msg.sessionId ?? ctx.getActiveAppSessionId();
  if (effectiveSessionId) {
    const previousSessionId = ctx.getActiveAppSessionId();
    if (previousSessionId && effectiveSessionId !== previousSessionId) {
      const previousRunner = ctx.getRunnerRegistry().get(previousSessionId);
      if (previousRunner && previousRunner.messageQueue.length > 0) {
        previousRunner.clearQueue();
        ctx.send({ type: "queue_updated", sessionId: previousSessionId, queue: [] });
      }
    }
    // Another viewer can change network mode and rebuild the container before this send.
    await settleNetworkModeWrites(effectiveSessionId);
    // docs/295-compact-context-on-merge — a send in the same session is not a viewer arrival, and
    // this message makes the eligibility answer stale. A send that moves this socket to another
    // session is an arrival, and its controls need the signal.
    await ctx.activateSession(effectiveSessionId, {
      skipResetEligibleSignal: effectiveSessionId === previousSessionId,
    });
    const session = ctx.sessionManager.get(effectiveSessionId);

    if (session?.warm) {
      // Pin before graduation starts automatic naming.
      const issuePins = msg.issueRef
        ? await pinIssueSeededSession(
          { sessionManager: ctx.sessionManager, createGitManager: ctx.createGitManager },
          effectiveSessionId,
          msg.issueRef,
        )
        : undefined;

      graduateSession(
        {
          sessionManager: ctx.sessionManager,
          runnerRegistry: ctx.getRunnerRegistry(),
          repoStore: ctx.repoStore,
          createGitManager: ctx.createGitManager,
          prStatusPoller: ctx.prStatusPoller,
          sseBroadcast: ctx.sseBroadcast,
          ...(ctx.ensureAgentTokenFresh ? { ensureAgentTokenFresh: ctx.ensureAgentTokenFresh } : {}),
          ...(ctx.providerAccountManager ? { providerAccountManager: ctx.providerAccountManager } : {}),
          ...(ctx.credentialsDir ? { credentialsDir: ctx.credentialsDir } : {}),
          credentialStore: ctx.credentialStore,
          chatHistoryManager: ctx.chatHistoryManager,
          usageManager: ctx.usageManager,
        },
        {
          sessionId: effectiveSessionId,
          userText,
          agentId: session.agentId ?? ctx.getActiveAgentId(),
          ...(issuePins ? { explicitBranch: issuePins.branch, explicitTitle: issuePins.title } : {}),
        },
      );

      if (msg.issueRef) {
        if (ctx.issueTriggers) attachSeededIssue(ctx.issueTriggers.links, effectiveSessionId, msg.issueRef);
        void markIssueStartedFromSeed(
          {
            credentialStore: ctx.credentialStore,
            ...(ctx.trackerFetchImpl ? { trackerFetchImpl: ctx.trackerFetchImpl } : {}),
            githubAuthManager: ctx.githubAuthManager,
            sessionManager: ctx.sessionManager,
            chatHistoryManager: ctx.chatHistoryManager,
            runnerRegistry: ctx.getRunnerRegistry(),
            issueTriggers: ctx.issueTriggers,
          },
          effectiveSessionId,
          msg.issueRef,
        ).catch((err: unknown) => {
          console.warn("[send-message] seed 'started' failed:", err);
        });
      }

      // This path bypasses claimSessionService's pool refill.
      if (session.remoteUrl) {
        void ctx.warmSessionForRepo(session.remoteUrl);
      }
    }

    if (session?.workspaceDir) {
      try {
        await fs.access(session.workspaceDir);
      } catch {
        ctx.send({
          type: "error",
          message: "This session's workspace is no longer available. The clone may have been cleaned up.",
        });
        return;
      }
    }
  } else {
    ctx.send({
      type: "error",
      message: "No active session. Please create a session first.",
    });
    return;
  }

  const activeId = ctx.getActiveAppSessionId();
  const activeDir = ctx.getActiveSessionDir();
  // Again: the awaits above leave time for an archive.
  if (activeId && refuseArchived(ctx, activeId)) return;
  if (activeId && activeDir) {
    const registry = ctx.getRunnerRegistry();
    const runner = registry.getOrCreate(activeId, activeDir, ctx.getActiveAgentId());
    ctx.attachToRunner(runner);
  }

  const uploadPaths = uploadRefs?.map((u) => u.path);

  // The last turn's commit can still be open. Wait rather than queue behind it: the message
  // keeps the typed path and its own turn.
  await turnCommitSettled(resolveRunner(ctx));
  const turnRunner = resolveRunner(ctx);
  // A turn, a merge or a session hold (a rebase, docs/321's restart) can start during the awaits above.
  if (turnRunner?.mergeHold || turnRunner?.running || turnRunner?.sessionHold) {
    if (turnRunner.dispatch(typedDispatch()).admitted !== "refused") checklistAccepted();
    return;
  }
  // A Stop that came during the awaits above: the message gets its rule, not a turn (docs/330).
  if (turnRunner && sentBeforeStop(turnRunner, sendOrder)) {
    returnLateEntry(turnRunner, toQueuedMessage(typedDispatch()));
    return;
  }
  checklistAccepted();
  if (turnRunner) turnRunner.running = true;
  // The claim is visible now: the next send should see it and queue, not wait
  // out the turn. No await may come between the claim and this release.
  releaseTurnClaim();
  await endClaimIfSetupFails(turnRunner, async (claim) => {
    if (
      turnRunner && activeId && activeDir && !isCompactRequest
      && await decideCompactBeforeTurn(ctx, turnRunner, activeId, activeDir, msg.compactContext)
    ) {
      await runCompactionAhead(ctx, turnRunner, toQueuedMessage(typedDispatch()), msg.permissionMode, claim);
      return;
    }

    await runAgentWithMessage(ctx, {
      userText,
      images: allImages,
      validatedFiles,
      permissionMode: msg.permissionMode,
      isNewSession: !msg.sessionId,
      uploadPaths,
      ...(msg.userReview ? { userReview: msg.userReview } : {}),
      ...(msg.resetMergedBranch !== undefined ? { resetMergedBranch: msg.resetMergedBranch } : {}),
      ...(msg.dictated ? { dictated: true } : {}),
      compact: isCompactRequest,
      userEcho: { ...(msg.requestId ? { clientRequestId: msg.requestId } : {}) },
      queued: toQueuedMessage(typedDispatch()),
      claim,
    });
  });
}

/**
 * A typed turn that throws before its prompt is submitted leaves a claim with no turn
 * behind it. `verifyRunningState` leaves a claim in setup alone
 * (docs/329-user-steers-every-turn), so the claim ends here.
 */
async function endClaimIfSetupFails(
  runner: SessionRunnerInterface | null | undefined,
  run: (claim: object | undefined) => Promise<void>,
): Promise<void> {
  const claim = runner ? currentTurnPhase(runner) : undefined;
  try {
    await run(claim);
  } catch (err) {
    if (runner?.running && turnInSetup(runner) && currentTurnPhase(runner) === claim) {
      runner.running = false;
      releaseQueuedTurn(runner);
    }
    throw err;
  }
}

function refuseArchived(ctx: FullCtx, sessionId: string): boolean {
  if (!isArchived(ctx.sessionManager, sessionId)) return false;
  ctx.send({
    type: "error",
    message: "This session is archived. Restore it from All sessions to continue.",
  });
  return true;
}

/** Ahead of what already waits, and past the queue's limit: the answer is for the turn that ends now. */
function queueAnswerFirst(runner: SessionRunnerInterface, entry: QueuedMessage): void {
  runner.messageQueue.unshift(entry);
  runner.emitMessage({
    type: "message_queued",
    sessionId: runner.sessionId,
    id: queueEntryId(entry),
    text: entry.text,
    position: 1,
  });
}

/**
 * The process can outlive the question's interrupt, and a container runner drops the exit of
 * one that left its slot. So it is killed, and the turn gets its exit here, which runs its
 * terminal sequence (post-turn invariant 2).
 */
function endAskingTurn(runner: SessionRunnerInterface, agent: AgentProcess): void {
  // A question that ended the turn without an interrupt is no crash either.
  runner.wasInterrupted = true;
  // It asked, so it read its prompt: a runner that goes away meanwhile must not report it dropped.
  runner.emit("turn_result", { compact: false });
  agent.emit("done", 0);
  // The real exit, or a late result, must not reach the turn a second time.
  agent.removeAllListeners();
  agent.on("error", (err) => {
    console.warn(`[answer] the replaced process of ${runner.sessionId} reported an error: ${err.message}`);
  });
  agent.kill();
}

export async function handleAnswerQuestion(ctx: FullCtx, msg: WsAnswerQuestion): Promise<void> {
  const sendOrder = nextSendOrder();
  const answerText = msg.text?.trim()
    ? msg.text
    : Object.values(msg.answers).join(", ");

  if (!answerText.trim()) {
    ctx.send({ type: "error", message: "Answer cannot be empty" });
    return;
  }

  const answeredSessionId = ctx.getActiveAppSessionId();
  if (answeredSessionId && refuseArchived(ctx, answeredSessionId)) return;

  const runnerEarly = resolveRunner(ctx);
  if (runnerEarly) runnerEarly.assertCanDispatch();

  const answerDispatch = (runner: SessionRunnerInterface) => prepareDispatch({
    text: answerText,
    agentInterface: undefined,
    // docs/295 — an answer is the user's next message; a hold must not eat the untick
    // they made for it.
    resetMergedBranch: msg.resetMergedBranch,
    compactContext: msg.compactContext,
    silent: undefined,
    execution: "interactive",
    images: undefined,
    files: undefined,
    uploads: undefined,
    permissionMode: msg.permissionMode ?? runner.appliedPermissionMode,
    activity: undefined,
    postTurn: undefined,
    automatic: undefined,
    heldId: undefined,
    onTurnComplete: undefined,
    deliveryId: undefined,
    dictated: msg.dictated,
    clientRequestId: msg.requestId,
    sendOrder,
  });

  // docs/329-user-steers-every-turn — an answer is a message from the user. A hold keeps it,
  // and a turn that did not ask takes it; neither is a stale process for the cleanup below to
  // end. Dispatched, not awaited as a send is: this handler claims the runner with no gate
  // around it, so a wait here would let a turn start in between. The turn that asked is ending,
  // so the answer waits for it: under a hold that turn's process is not ended below.
  const held = runnerEarly?.mergeHold || runnerEarly?.turnCommitPending || runnerEarly?.sessionHold;
  // A queued turn can have the claim while the ended one's question and process are still there.
  const otherTurnRuns = runnerEarly?.running === true
    && (!runnerEarly.awaitingUserAnswer || turnInSetup(runnerEarly));
  if (runnerEarly && (held || otherTurnRuns)) {
    runnerEarly.dispatch(
      answerDispatch(runnerEarly),
      runnerEarly.running && runnerEarly.awaitingUserAnswer ? { whenBusy: "queue" } : undefined,
    );
    return;
  }

  // Capture before setAgent(null) clears the mode; answering must not leave plan mode.
  const capturedPermissionMode = msg.permissionMode ?? runnerEarly?.appliedPermissionMode;

  // The process of the turn that asked, when it does not stay for the answer.
  const staleAgent = runnerEarly?.getAgent() ?? null;
  if (staleAgent) {
    const staleAgentInfo = ctx.agentRegistry.get(ctx.getActiveAgentId());
    const persistentStreaming =
      (staleAgentInfo?.capabilities.supportsSteering ?? false) &&
      ctx.credentialStore.getLiveSteering() &&
      (runnerEarly?.isStreamingActive ?? false);
    if (!persistentStreaming) {
      if (runnerEarly?.running) {
        // Accepted once, so a full queue takes them too.
        requeueUndeliveredSteers(runnerEarly, (m) => runnerEarly.emitMessage(m), { pastLimit: true });
        if (ensureActiveAgentAuthenticated(ctx)) {
          queueAnswerFirst(runnerEarly, toQueuedMessage(answerDispatch(runnerEarly)));
        }
        endAskingTurn(runnerEarly, staleAgent);
        return;
      }
      staleAgent.kill();
      if (runnerEarly?.getAgent() === staleAgent) {
        runnerEarly.setAgent(null);
        runnerEarly.isStreamingActive = false;
        runnerEarly.running = false;
      }
    }
  }

  // The turn that asked has not ended yet, and its process stays: the answer is the next turn.
  if (runnerEarly?.running) {
    runnerEarly.dispatch(answerDispatch(runnerEarly), { whenBusy: "queue" });
    return;
  }

  if (!ensureActiveAgentAuthenticated(ctx)) return;

  {
    const answerActiveId = ctx.getActiveAppSessionId();
    const answerActiveDir = ctx.getActiveSessionDir();
    if (answerActiveId && answerActiveDir && !ctx.getRunner()) {
      const registry = ctx.getRunnerRegistry();
      const answerRunner = registry.getOrCreate(answerActiveId, answerActiveDir, ctx.getActiveAgentId());
      ctx.attachToRunner(answerRunner);
    }
  }

  const capturedSessionId = ctx.getActiveAppSessionId();

  const turnRunner = resolveRunner(ctx, capturedSessionId);
  if (turnRunner) turnRunner.running = true;
  if (turnRunner && capturedSessionId) {
    turnRunner.emitMessage({
      type: "session_status",
      sessionId: capturedSessionId,
      running: true,
      queueLength: turnRunner.queueLength,
    });
  }

  await endClaimIfSetupFails(turnRunner, (claim) => runAgentWithMessage(ctx, {
    userText: answerText,
    validatedFiles: [],
    ...(capturedPermissionMode !== undefined ? { permissionMode: capturedPermissionMode } : {}),
    ...(msg.resetMergedBranch !== undefined ? { resetMergedBranch: msg.resetMergedBranch } : {}),
    ...(msg.dictated ? { dictated: true } : {}),
    isNewSession: false,
    userEcho: { ...(msg.requestId ? { clientRequestId: msg.requestId } : {}) },
    ...(turnRunner ? { queued: toQueuedMessage(answerDispatch(turnRunner)) } : {}),
    claim,
  }));
}
