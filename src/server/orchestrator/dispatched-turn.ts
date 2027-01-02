import type { AgentId, AgentProcess, FileAttachment, ImageAttachment } from "../shared/types.js";
import { executeAgentTurn } from "./turn-executor.js";
import {
  releaseResidentOnPendingRewind,
  releaseResidentOnMcpSignInChange,
  releaseResidentOnServiceMcpChange,
  releaseResidentOnSpawnChange,
  releaseResidentOnStatusCardChange,
  releaseResidentThatEndsWithTurn,
} from "./resident-spawn-guard.js";
import { desiredSpawnIdentity } from "./service-routing.js";
import { withCodeMode } from "./code-mode.js";
import { withAutoMemory } from "./claude-memory.js";
import { withAutoCompactWindow } from "./claude-compact-window.js";
import { sessionInstructionsKey, withSessionInstructions } from "./session-instructions-key.js";
import { buildTurnMessages, emitNoticePostTurn, finalizeTurnRows } from "./chat-card-persistence.js";
import { outsideCardId } from "./chat-history.js";
import { resolveFileAttachments, resolveUploadRefs, formatFileContext, imageAttachmentRefusal } from "./validation.js";
import { modelSelectionOf } from "./session-agent-env.js";
import { saveImagesToUploadsDir, assembleAgentPrompt } from "./prompt-assembly.js";
import { buildBugOutcomeNotice } from "./services/bug-report.js";
import { locateStatusContext } from "./services/session-status.js";
import type {
  SessionRunnerInterface,
  SystemTurnDeps,
} from "./session-runner.js";
import type { PreparedDispatch } from "./prepared-dispatch.js";
import { queuedMessageToDispatchOptions, takeRunnableQueuedTurn } from "./queue-drain.js";
import { requeueDisplacedTurn } from "./dispatch-steering.js";
import { prepareDispatch } from "./prepared-dispatch.js";
import { toQueuedMessage } from "./session-runner.js";
import {
  POST_MERGE_COMPACT_PROMPT,
  compactionCardBefore,
  noteMissedCompaction,
} from "./compact-before-turn.js";
import {
  createPromptRepark,
  createPromptTakeLedger,
  settleDispatchSetupFailure,
  settleWhenRunnerLetsGo,
  stopLetGoWatch,
  type PromptTakeLedger,
  type TurnOutcome,
} from "./turn-settlement.js";
import { formatAgentInterfacePrompt } from "../shared/agent-interface-sdk/protocol.js";
import { formatSessionMessagePrompt } from "./session-message-origin.js";
import { dependencyGapAgentPrefix } from "./dependency-staleness.js";
import { residentBackgroundWork } from "./turn-admission.js";
import { claimTakenBeforeSubmit, currentTurnPhase, endOwnClaim } from "./turn-stop-request.js";
import { reportTurnSetupFailure } from "./turn-setup-failure.js";
import { isCompactCommand } from "../shared/compact-command.js";
import { getAgentCapabilities } from "../shared/agent-registry.js";
import { isCommandInvocation } from "../shared/command-invocation.js";
import { loadPrompt } from "./load-prompt.js";
import { imageHash, imageUrl } from "./transcript-projection.js";

const MAX_NO_RESULT_RETRIES = 1;

export const ONE_SHOT_TURN_NOTE = loadPrompt(import.meta.url, "./prompts/one-shot-turn-note.md").trim();

// Clearing the slot bypasses displacement detection. Settle without touching the next turn.
function supersedeRetiredTurn(outgoing: AgentProcess): void {
  outgoing.emit("superseded");
}

// planning#703 — a message whose sender was already told it was dropped is not queued again.
function yieldToTurnThatTookTheClaim(
  runner: SessionRunnerInterface,
  deps: SystemTurnDeps,
  opts: PreparedDispatch,
): void {
  if (opts.deliveryId !== undefined && runner.activeDeliveryId === opts.deliveryId) {
    runner.activeDeliveryId = undefined;
  }
  requeueDisplacedTurn(runner, stopLetGoWatch(opts.onTurnComplete) ? toQueuedMessage(opts) : undefined, deps);
}

// Reserve the runner during setup, before the executor owns failure cleanup.
export async function runDispatchedTurn(
  runner: SessionRunnerInterface,
  deps: SystemTurnDeps,
  agentId: AgentId,
  opts: PreparedDispatch,
  createAgent: (agentId: AgentId) => AgentProcess,
): Promise<void> {
  runner.running = true;
  runner.activeDeliveryId = opts.deliveryId;
  const claim = currentTurnPhase(runner);
  // planning#609 — composition's one-shot takes are owned here until the prompt reaches
  // the executor, so a throw anywhere before that hands every one of them back.
  const takes = createPromptTakeLedger();
  try {
    await runDispatchedTurnInner(runner, deps, agentId, opts, createAgent, takes, claim);
  } catch (err) {
    endOwnClaim(runner, claim);
    if (opts.deliveryId !== undefined && runner.activeDeliveryId === opts.deliveryId) {
      runner.activeDeliveryId = undefined;
    }
    reportTurnSetupFailure(runner, deps.listenerDeps, opts, err);
    throw err;
  } finally {
    takes.reparkIfNotHandedOver();
  }
}

async function runDispatchedTurnInner(
  runner: SessionRunnerInterface,
  deps: SystemTurnDeps,
  agentId: AgentId,
  opts: PreparedDispatch,
  createAgent: (agentId: AgentId) => AgentProcess,
  takes: PromptTakeLedger,
  claim: object | undefined,
): Promise<void> {
  // Queued and recovered turns must recheck admission.
  runner.assertCanDispatch();
  const { text, activity } = opts;

  // planning#700 — before what reads the process's background work, and the spawn guards. A
  // driver-owned turn is the rebase step, which runs on a process of its own (docs/334 req 1).
  if (opts.postTurn !== "none" && runner.residentToAttach) await runner.attachIdleResident?.();

  const isCompactRequest =
    (getAgentCapabilities(agentId)?.supportsCompaction ?? false) && isCompactCommand(text);
  /**
   * docs/303 req 36. Narrower than `isCompactRequest` on purpose: when provenance wraps
   * the text below, Claude reads prose and does ordinary work, while Codex and OpenCode
   * still compact from the flag. Exempting would hide a real stale card on the first;
   * checking costs one needless nudge on the others, so it errs that way.
   */
  const harnessCommand = isCompactRequest && !opts.agentInterface && !opts.messageOrigin;

  const steer = deps.steerInputs?.();
  const useStreaming = steer ? steer.liveSteering && steer.steeringCapable : false;
  const sessionDir = runner.sessionDir;

  // Keep this message first after compaction; avoid resolving its attachments twice. No
  // compaction while the resident has background work: a turn of the CLI's own could then come
  // between it and the message, and its result would start the message too early. The claim on
  // `running` keeps other turns out from the decision to the compaction.
  // An automatic turn admitted under the answer hold passed it (docs/322 req 2); re-queued, it
  // would be held until the user replies. The next turn compacts instead.
  const passedAnswerHold = opts.automatic === true && runner.answerHold;
  if (
    sessionDir && opts.postTurn !== "none" && !isCompactRequest && !passedAnswerHold
    && residentBackgroundWork(runner).length === 0
    && await (deps.shouldCompactBeforeTurn?.(
      runner, agentId, runner.sessionId, sessionDir, opts.compactContext,
    ) ?? Promise.resolve(false))
  ) {
    // planning#703 — the decision awaited: a turn of the CLI's own may hold the process now.
    if (claimTakenBeforeSubmit(runner, claim)) {
      yieldToTurnThatTookTheClaim(runner, deps, opts);
      return;
    }
    if (stopLetGoWatch(opts.onTurnComplete)) {
      runner.messageQueue.unshift({ ...toQueuedMessage(opts), compactContext: false });
    }
    // Its dispatch was already reported as started; say that it is waiting after all.
    console.log(
      `[dispatch] re-queued the dispatch for ${runner.sessionId} at position 1 — a compaction turn runs first`,
    );
    runner.emitMessage({ type: "queue_updated", sessionId: runner.sessionId, queue: runner.getQueueSnapshot() });
    await runDispatchedTurn(runner, deps, agentId, prepareDispatch({
      text: POST_MERGE_COMPACT_PROMPT,
      agentInterface: undefined,
      messageOrigin: undefined,
      execution: undefined,
      activity: "Compacting context…",
      images: undefined,
      files: undefined,
      uploads: undefined,
      permissionMode: opts.permissionMode,
      postTurn: undefined,
      // The prelude of the entry above, so it releases the answer hold only if that would.
      automatic: opts.automatic,
      heldId: undefined,
      onTurnComplete: undefined,
      deliveryId: undefined,
      dictated: undefined,
      resetMergedBranch: undefined,
      compactContext: undefined,
      silent: true,
    }), createAgent);
    return;
  }

  const warnUser = (text: string): void => emitNoticePostTurn(
    (m) => runner.emitMessage(m), deps.listenerDeps.chatHistoryManager, runner.sessionId, text, "warn",
  );
  let validatedFiles: FileAttachment[] = [];
  let images: ImageAttachment[] | undefined =
    opts.images && opts.images.length > 0 ? opts.images : undefined;
  let uploadPaths: string[] | undefined;
  if (sessionDir) {
    if (opts.files && opts.files.length > 0) {
      const result = await resolveFileAttachments(opts.files, sessionDir);
      if (result.error) {
        warnUser(`Some attached files couldn't be read: ${result.error}`);
      } else {
        validatedFiles = result.files;
      }
    }
    if (opts.uploads && opts.uploads.length > 0) {
      const uploadResult = await resolveUploadRefs(opts.uploads, sessionDir);
      if (uploadResult.error) {
        warnUser(`Some attached uploads couldn't be read: ${uploadResult.error}`);
      } else {
        validatedFiles = [...validatedFiles, ...uploadResult.files];
        if (uploadResult.images.length > 0) {
          images = [...(images ?? []), ...uploadResult.images];
        }
        uploadPaths = opts.uploads.map((u) => u.path);
      }
    }
  }
  // The model may have changed since enqueue. Warn and omit unsupported images;
  // retain uploadPaths so the user's attachment chips still appear.
  if (images && images.length > 0) {
    const session = deps.listenerDeps.sessionManager.get(runner.sessionId);
    const blindNotice = imageAttachmentRefusal(
      session ? modelSelectionOf(session) : undefined,
      images,
      undefined,
    );
    if (blindNotice) {
      warnUser(blindNotice);
      images = undefined;
    }
  }

  const fileContext = validatedFiles.length > 0 ? formatFileContext(validatedFiles) : "";
  const imageContext =
    images && images.length > 0 && sessionDir ? saveImagesToUploadsDir(images, sessionDir) : "";
  const surfacedText = opts.agentInterface ? formatAgentInterfacePrompt(text, opts.agentInterface) : text;
  const agentText = opts.messageOrigin
    ? formatSessionMessagePrompt(surfacedText, opts.messageOrigin)
    : surfacedText;

  // docs/299-native-command-prompt — the harness reads its own command only when the message is
  // exactly the command, so it is delivered alone and nothing that would have ridden it is
  // consumed. A message wrapped with its origin is excluded: that wrapper is the message's
  // provenance, and a sibling agent's command is not the user's own text. Compaction is not an
  // exclusion: the Claude CLI compacts only when the prompt is the `/compact` command alone.
  const nativeCommand =
    !opts.messageOrigin
    && !opts.agentInterface
    && validatedFiles.length === 0
    && !(images && images.length > 0)
    && isCommandInvocation(text, getAgentCapabilities(agentId)?.skillInvocationPrefix);

  const takesPrefix = !isCompactRequest && !nativeCommand;
  // A driver-owned turn (postTurn:none) carries only card outcomes and the dependency notice.
  const takesOwnPrefix = takesPrefix && opts.postTurn !== "none";

  // Reset once per message, outside retries. postTurn:none belongs to an ongoing git operation.
  const reset = sessionDir && takesOwnPrefix
    ? await deps.preTurnReset?.(
        runner, runner.sessionId, sessionDir, opts.resetMergedBranch,
      )
    : undefined;
  // The ledger covers setup failing before the executor takes over — past that point the
  // executor reparks, because it tracks whether the submission is confirmed (planning#609).
  takes.add(reset?.repark);

  // planning#703 — after the last await of the setup, so nothing can come between this and the
  // take below, and before the spawn guards, which could end that turn's process.
  if (claimTakenBeforeSubmit(runner, claim)) {
    yieldToTurnThatTookTheClaim(runner, deps, opts);
    reset?.ensureRecorded?.(runner.sessionId);
    return;
  }

  const pendingNotice = takesOwnPrefix
    ? deps.consumePendingAgentNotice?.(runner.sessionId) ?? ""
    : "";
  // Consumption clears the notice; restore it if the turn never reaches an agent.
  if (pendingNotice) {
    takes.add(createPromptRepark(
      `the pending agent notice for ${runner.sessionId}`,
      () => { deps.restorePendingAgentNotice?.(runner.sessionId, pendingNotice); },
    ));
  }

  // Bug outcomes are intentionally consumed at most once, including failed delivery.
  const bugOutcomeNotice = takesOwnPrefix
    ? buildBugOutcomeNotice(deps.consumeBugOutcomes?.(runner.sessionId) ?? [])
    : "";

  // Read, not consumed (docs/299-agent-settings-access req 8): a turn that never reaches the agent leaves
  // the outcome for the next one. Automatic turns carry it too, because req 8 covers the next turn that
  // can read a prompt. A native command is delivered alone, and compaction carries no notice, because
  // its result replaces the context the notice would be read in.
  const cardOutcomes = takesPrefix
    ? deps.cardOutcomeNotices?.(runner.sessionId) ?? []
    : [];
  // docs/303-cross-repo-session-proposal req 11 — the same delivery rule as above.
  const repoSessionOutcome = takesPrefix
    ? deps.repoSessionOutcomeNotice?.(runner.sessionId) ?? null
    : null;
  // docs/314-session-message-proposal req 14 — the same again.
  const sessionMessageOutcome = takesPrefix
    ? deps.sessionMessageOutcomeNotice?.(runner.sessionId) ?? null
    : null;
  // docs/328-session-message-inbox — not on a driver-owned turn: its prompt is the driver's
  // script, and the messages are work for a turn of the session's own.
  const inboxNotice = takesOwnPrefix
    ? deps.inboxNotice?.(runner.sessionId) ?? null
    : null;
  // docs/354-session-timers req 20 — the same again.
  const disarmNotice = takesOwnPrefix
    ? deps.disarmNotice?.(runner.sessionId) ?? null
    : null;
  const noticeDeliveries = [...cardOutcomes, repoSessionOutcome, sessionMessageOutcome, inboxNotice, disarmNotice]
    .filter((d) => d !== null);

  // docs/303 req 35 — read, never consumed: the card is standing state, so it rides
  // every turn. Not on the nudge, whose own prompt carries the same block, and not on
  // a driver-owned turn, which is never checked for an update either.
  const statusContext = takesOwnPrefix
    ? deps.sessionStatusContext?.(runner.sessionId) ?? ""
    : "";

  // docs/235-agent-self-wake-liveness §9 — the agent cannot see which kind of process its
  // turn runs on. Only where a resident process starts a turn when a background job ends:
  // there the agent ends a message to wait for one. A driver-owned turn's prompt is the
  // driver's script, so the note stays off it like the notice above.
  // Read from the setting and not from a resident that is alive now: a spawn guard can
  // still retire that one, and the note costs nothing on a process that stays up.
  const startedByShipIt = opts.automatic === true || opts.unattended === true;
  const oneShotTurnNote =
    startedByShipIt && !useStreaming && takesOwnPrefix
    && (getAgentCapabilities(agentId)?.startsOwnTurns ?? false)
      ? ONE_SHOT_TURN_NOTE
      : "";

  const agentPrefix = [
    pendingNotice,
    bugOutcomeNotice,
    ...cardOutcomes.map((o) => o.notice),
    repoSessionOutcome?.notice,
    sessionMessageOutcome?.notice,
    inboxNotice?.notice,
    disarmNotice?.notice,
    reset?.agentPrefix,
    takesPrefix ? dependencyGapAgentPrefix(runner.dependencyGap) : "",
    oneShotTurnNote,
    statusContext,
  ]
    .filter(Boolean)
    .join("\n\n");
  // docs/303 req 35 — where a retry of this turn swaps its own rendering in. The prefix
  // heads the prompt, so its offset is the prompt's.
  const insertedStatusContext = locateStatusContext(agentPrefix, statusContext);
  // takeRoleInstructions is a take, so reading it on a turn that cannot carry it would destroy
  // the role's brief for good.
  const role = nativeCommand
    ? { instructions: "" }
    : deps.takeRoleInstructions?.(runner.sessionId) ?? { instructions: "" };
  // Keyed by the dispatch's delivery id rather than taken, so a re-sent first prompt carries it again.
  const scheduledRun = deps.scheduledRunContext?.(runner.sessionId, opts.deliveryId) ?? "";
  // Only a run's first prompt carries it, so a command in that place parks it for the next one.
  if (nativeCommand && scheduledRun) deps.restorePendingAgentNotice?.(runner.sessionId, scheduledRun);
  const roleContext = [role.instructions, scheduledRun].filter(Boolean).join("\n\n");
  takes.add(role.repark);
  const prompt = nativeCommand
    ? agentText.trim()
    : (agentPrefix ? `${agentPrefix}\n\n` : "") +
      assembleAgentPrompt({
        userText: agentText,
        fileContext,
        imageContext,
        ...(roleContext ? { roleContext } : {}),
        dictated: opts.dictated,
      });

  const historyImages = images?.map((img) => ({ data: img.data, mediaType: img.mediaType }));
  const historyFiles =
    validatedFiles.length > 0
      ? validatedFiles.map((f) => ({
          path: f.path,
          contentPreview: f.content.slice(0, 200),
        }))
      : undefined;

  // Once: an adopted turn of the CLI's own drains again, after its reset cleared the cards.
  let compactionChecked = false;
  const cardBefore = opts.silent
    ? compactionCardBefore(deps.listenerDeps.chatHistoryManager, runner.sessionId)
    : null;
  const drainNext = async (): Promise<void> => {
    if (opts.silent && !compactionChecked) {
      compactionChecked = true;
      noteMissedCompaction(runner, deps.listenerDeps.chatHistoryManager, runner.sessionId, cardBefore);
    }
    // A rebase or a restart can take the session during the local commit; it releases the queue.
    if (runner.sessionHold) return;
    if (runner.queueLength === 0) return;
    const next = takeRunnableQueuedTurn(runner);
    if (!next) return;
    runner.emitMessage({ type: "queue_updated", sessionId: runner.sessionId, queue: runner.getQueueSnapshot() });
    const queued = settleWhenRunnerLetsGo(runner, queuedMessageToDispatchOptions(next));
    try {
      await runDispatchedTurn(runner, deps, agentId, queued, createAgent);
    } catch (err) {
      settleDispatchSetupFailure(runner, queued, err);
      throw err;
    }
  };

  let noResultRetries = 0;

  // All retry attempts share one settlement, owned by the latest attempt.
  let currentAttempt = 0;
  let settled = false;
  const settleAttempt = (attempt: number, outcome: TurnOutcome): void => {
    if (attempt !== currentAttempt) return;
    if (settled) return;
    settled = true;
    opts.onTurnComplete?.(outcome);
  };

  // One user row for every attempt; a retry's echo of the prompt stamps it (docs/007 req 5).
  const persistGuard: { done: boolean; rowId?: number } = { done: false };
  const runOnce = async (attempt: number): Promise<void> => {
    releaseResidentThatEndsWithTurn(runner);
    // Retire before capture: env prep must not kill the incoming agent during account failover.
    if (deps.needsAccountFailover?.(runner.sessionId, agentId)) {
      const outgoing = runner.getAgent();
      if (outgoing) {
        // Settlement needs its listener; remove listeners before kill can emit late terminal events.
        supersedeRetiredTurn(outgoing);
        try { outgoing.removeAllListeners(); } catch { /* already bare */ }
        try { outgoing.kill(); } catch { /* already gone */ }
        runner.setAgent(null);
      }
    }
    releaseResidentOnSpawnChange(
      runner,
      withSessionInstructions(
        withAutoCompactWindow(
          withAutoMemory(
            withCodeMode(
              desiredSpawnIdentity(deps.listenerDeps.sessionManager, runner.sessionId, agentId),
              deps.codeModeFor?.(agentId),
            ),
            deps.autoMemoryFor?.(agentId),
          ),
          deps.autoCompactWindowFor?.(agentId),
        ),
        sessionInstructionsKey(deps.listenerDeps.sessionManager.get(runner.sessionId)?.instructions),
      ),
    );
    releaseResidentOnPendingRewind(runner, deps.listenerDeps.sessionManager.get(runner.sessionId)?.agentResumeAt);
    // docs/303 req 21, the same comparison the interactive path makes. Skipped when the
    // dep is unwired, where the setting cannot be read at all.
    if (deps.agentCardMode) {
      releaseResidentOnStatusCardChange(runner, deps.agentCardMode(runner.sessionId));
    }
    releaseResidentOnServiceMcpChange(runner, runner.serviceMcp?.()?.servers ?? null);
    releaseResidentOnMcpSignInChange(runner, deps.mcpSignInKey?.());
    // Reuse follows the resident process, even if live steering was since disabled.
    const resident = attempt === 0 && runner.isStreamingActive ? runner.getAgent() : null;
    const reuse = resident !== null;
    const agent = resident ?? createAgent(agentId);
    const turnStreams = useStreaming || reuse;
    if (reuse) {
      agent.emit("reused");
      agent.removeAllListeners();
    }

    const permissionMode = opts.permissionMode === "guarded" && runner.guardedUnavailable
      ? undefined
      : opts.permissionMode;

    takes.handOver();
    await executeAgentTurn(runner, deps, agent, {
      agentId,
      sessionId: runner.sessionId,
      persistGuard,
      prompt,
      // The first attempt already cleared the mark, so one that is set now came after it.
      ...(attempt > 0 ? { continuesTurn: true, keepsAnswerHold: true } : {}),
      ...(insertedStatusContext ? { statusContext: insertedStatusContext } : {}),
      userText: text,
      ...(activity !== undefined ? { activity } : {}),
      ...(turnStreams ? { useStreaming: true } : {}),
      ...(reuse ? { reuseExistingAgent: true } : {}),
      ...(permissionMode !== undefined ? { permissionMode } : {}),
      ...(isCompactRequest ? { compact: true } : {}),
      ...(nativeCommand ? { verbatimCommand: true } : {}),
      ...(opts.postTurn !== undefined ? { postTurn: opts.postTurn } : {}),
      ...(opts.automatic !== undefined ? { automatic: opts.automatic } : {}),
      ...(opts.heldId !== undefined ? { heldId: opts.heldId } : {}),
      ...(opts.deliveryId !== undefined ? { deliveryId: opts.deliveryId } : {}),
      ...(opts.silent !== undefined ? { silent: opts.silent } : {}),
      ...(harnessCommand ? { harnessCommand: true } : {}),
      onTurnComplete: (outcome) => settleAttempt(attempt, outcome),
      ...(noticeDeliveries.length > 0 ? { noticeDeliveries } : {}),
      ...(takes.reparks.length > 0 ? { promptReparks: takes.reparks } : {}),
      emitUserEcho: attempt === 0 && !opts.silent && !opts.promptShown,
      // Every viewer draws the same bubble from the echo (planning#691); image URLs resolve
      // because the echo goes out after the row below is saved.
      userEcho: {
        ...(opts.clientRequestId !== undefined ? { clientRequestId: opts.clientRequestId } : {}),
        ...(historyImages
          ? {
              images: historyImages.map((img) => ({
                mediaType: img.mediaType,
                src: imageUrl(runner.sessionId, imageHash(img.data)),
              })),
            }
          : {}),
        ...(historyFiles ? { files: historyFiles } : {}),
        ...(uploadPaths && uploadPaths.length > 0 ? { uploadPaths } : {}),
        ...(passedAnswerHold ? { whileAnswerWaits: true } : {}),
      },
      ...(opts.agentInterface ? { agentInterface: opts.agentInterface } : {}),
      ...(opts.messageOrigin ? { messageOrigin: opts.messageOrigin } : {}),
      ...(attempt === 0 && reset?.afterUserMessagePersisted
        ? { afterUserMessagePersisted: reset.afterUserMessagePersisted }
        : {}),
      persistUserMessage:
        attempt === 0 && !opts.silent && !opts.promptShown
          ? (sid) =>
              deps.listenerDeps.chatHistoryManager.append(sid, {
                role: "user",
                text,
                ...(opts.agentInterface ? { agentInterface: opts.agentInterface } : {}),
                ...(opts.messageOrigin ? { messageOrigin: opts.messageOrigin } : {}),
                ...(opts.fromShipIt ? { fromShipIt: true } : {}),
                ...(historyImages ? { images: historyImages } : {}),
                ...(historyFiles ? { files: historyFiles } : {}),
                ...(uploadPaths && uploadPaths.length > 0 ? { uploadPaths } : {}),
                ...(opts.clientRequestId !== undefined ? { clientRequestId: opts.clientRequestId } : {}),
                ...(passedAnswerHold ? { whileAnswerWaits: true } : {}),
              })
          : () => { /* already persisted, shown before, or silent */ },
      isNewSession: false,
      turnStartHeadHash: null,
      drainNext,
      emit: (m) => runner.emitMessage(m),
      onNoResultExit: async (code, stderrDetail) => {
        if (runner.disposed) return false;
        // Retrying partial work repeats side effects and clears the transcript before finalization.
        // A card about another session is not this agent's work.
        const producedPartialWork =
          buildTurnMessages(
            runner.chatMessageGroups,
            runner.steeredMessages ?? [],
            (runner.recordedCards ?? []).filter((c) => outsideCardId(c.message) === undefined),
            { inProgress: false },
          ).length > 0;

        if (!producedPartialWork && noResultRetries < MAX_NO_RESULT_RETRIES) {
          noResultRetries++;
          // Transfer settlement ownership before starting the retry.
          currentAttempt = attempt + 1;
          console.warn(
            `[turn] dispatched turn for ${runner.sessionId} exited (code ${code}) with no result — ` +
              `retrying (attempt ${noResultRetries}/${MAX_NO_RESULT_RETRIES})`,
          );
          try {
            // Only cards about other sessions are left. Final, they outlive the retry's empty snapshot.
            finalizeTurnRows(deps.listenerDeps.chatHistoryManager, runner, runner.sessionId, { skipEmpty: true });
            warnUser("The agent didn't start on the first attempt — retrying…");
            await runOnce(attempt + 1);
            return true;
          } catch (err) {
            console.error(`[turn] the retry for ${runner.sessionId} could not start:`, err);
            // This attempt's own teardown ends the turn, so it settles it too.
            currentAttempt = attempt;
            reportTurnSetupFailure(runner, deps.listenerDeps, opts, err, {
              endsRunningTurn: currentTurnPhase(runner) === claim,
            });
            return false;
          }
        }
        console.error(
          `[turn] dispatched turn for ${runner.sessionId} exited with no result ` +
            `(partialWork=${producedPartialWork}, retries=${noResultRetries}) — surfacing error`,
        );
        // The error handler finalizes partial work and releases the queue.
        const summary = producedPartialWork
          ? (code !== null && code !== 0
              ? `The agent stopped before finishing (exit ${code}). The work so far is preserved — send your message again to continue.`
              : "The agent stopped before finishing. The work so far is preserved — send your message again to continue.")
          : (code !== null && code !== 0
              ? `The agent exited with code ${code} without running. Please send your message again.`
              : "The agent stopped without doing any work. Please send your message again.");
        agent.emit("error", new Error(stderrDetail ? `${summary} (${stderrDetail})` : summary));
        return true;
      },
    });
  };

  // Record a branch reset even when setup fails before the user row is persisted.
  try {
    await runOnce(0);
  } finally {
    reset?.ensureRecorded?.(runner.sessionId);
  }
}
