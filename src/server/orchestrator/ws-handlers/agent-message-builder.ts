import { randomUUID } from "node:crypto";
import type { WsServerMessage, ClaudeContentBlockToolUse } from "../../shared/types.js";
import type {
  ChatMessageGroup,
  QueuedMessage,
  SessionRunnerInterface,
  SteeredMessage,
  ToolResultEntry,
} from "../session-runner.js";
import { finalizeTurnRows, turnRowsFinalized } from "../chat-card-persistence.js";
import { nextSendOrder, queueEntryId, requeueInSendOrder } from "../queue-identity.js";

// Keep plan and question cards with the preceding text.
const STANDALONE_MERGE = new Set(["EnterPlanMode", "ExitPlanMode", "AskUserQuestion"]);

export function findGroupContainingTool(
  groups: ChatMessageGroup[],
  toolUseId: string,
): ChatMessageGroup | undefined {
  for (let i = groups.length - 1; i >= 0; i--) {
    const g = groups[i];
    if (g.toolUse.some((t) => t.id === toolUseId)) return g;
    for (const ev of g.subagentEvents ?? []) {
      if (ev.kind === "assistant" && ev.toolUse.some((t) => t.id === toolUseId)) return g;
    }
  }
  return undefined;
}

export function accumulateAssistantGroups(
  runner: SessionRunnerInterface,
  text: string,
  toolBlocks: ClaudeContentBlockToolUse[],
): void {
  const groups = runner.chatMessageGroups;
  const isStandaloneOnly = !text && toolBlocks.length > 0
    && toolBlocks.every((t) => STANDALONE_MERGE.has(t.name));
  if (runner.needsNewMessageGroup && isStandaloneOnly && groups.length > 0) {
    // Leave the boundary armed for the next non-standalone event.
    const last = groups[groups.length - 1];
    last.toolUse.push(...toolBlocks);
  } else if (runner.needsNewMessageGroup || groups.length === 0) {
    groups.push({ text, toolUse: [...toolBlocks] });
    runner.needsNewMessageGroup = false;
  } else {
    const last = groups[groups.length - 1];
    last.text += text;
    last.toolUse.push(...toolBlocks);
  }
}

export function attachSubagentAssistant(
  runner: SessionRunnerInterface,
  parentToolUseId: string,
  text: string,
  toolBlocks: ClaudeContentBlockToolUse[],
): void {
  const parentGroup = findGroupContainingTool(runner.chatMessageGroups, parentToolUseId);
  if (parentGroup) {
    parentGroup.subagentEvents = [
      ...(parentGroup.subagentEvents ?? []),
      { kind: "assistant", parentToolUseId, text, toolUse: toolBlocks },
    ];
  }
}

export function attachSubagentToolResults(
  runner: SessionRunnerInterface,
  parentToolUseId: string,
  toolResults: ToolResultEntry[],
): void {
  const parentGroup = findGroupContainingTool(runner.chatMessageGroups, parentToolUseId);
  if (parentGroup) {
    parentGroup.subagentEvents = [
      ...(parentGroup.subagentEvents ?? []),
      { kind: "tool_result", parentToolUseId, toolResults },
    ];
  }
}

export function attachToolResultsToGroup(
  runner: SessionRunnerInterface,
  toolResults: ToolResultEntry[],
): void {
  const groups = runner.chatMessageGroups;
  if (groups.length > 0) {
    const last = groups[groups.length - 1];
    last.toolResults = [...(last.toolResults ?? []), ...toolResults];
  }
}

/**
 * docs/007 req 5 — the group just fed holds the CLI's latest message of the conversation.
 * Not when a steer the CLI has read sits after the group: a lone question or plan tool merged
 * into it comes after that steer in the conversation, and a fork there would keep the steer.
 */
export function stampLastGroup(
  runner: Pick<SessionRunnerInterface, "chatMessageGroups" | "steeredMessages">,
  agentMessageId: string,
): void {
  const groups = runner.chatMessageGroups;
  if (groups.length === 0) return;
  const persistable = groups.filter((g) => g.text || g.toolUse.length > 0).length;
  if (runner.steeredMessages.some((s) => s.delivered && s.afterGroupIndex >= persistable)) return;
  groups[groups.length - 1].agentMessageId = agentMessageId;
}

/** Returns the steer's bubble id: `extra.clientRequestId`, or one made here. */
export function recordSteeredMessage(
  runner: { chatMessageGroups: ChatMessageGroup[]; steeredMessages: SteeredMessage[] },
  text: string,
  extra?: Pick<
    SteeredMessage,
    "images" | "files" | "uploadPaths" | "assembledPrompt" | "agentInterface" | "messageOrigin" | "automatic" | "fromShipIt"
    | "bestEffort" | "permissionMode" | "clientRequestId" | "sendOrder" | "steeredDispatch"
  >,
): string {
  const afterGroupIndex = runner.chatMessageGroups.filter((g) => g.text || g.toolUse.length > 0).length;
  const clientRequestId = extra?.clientRequestId ?? randomUUID();
  runner.steeredMessages = [
    ...runner.steeredMessages,
    {
      afterGroupIndex,
      text,
      agentInterface: extra?.agentInterface,
      messageOrigin: extra?.messageOrigin,
      images: extra?.images,
      files: extra?.files,
      uploadPaths: extra?.uploadPaths,
      assembledPrompt: extra?.assembledPrompt,
      ...(extra?.automatic ? { automatic: true } : {}),
      ...(extra?.fromShipIt ? { fromShipIt: true } : {}),
      ...(extra?.bestEffort ? { bestEffort: true } : {}),
      ...(extra?.permissionMode !== undefined ? { permissionMode: extra.permissionMode } : {}),
      ...(extra?.steeredDispatch ? { steeredDispatch: true } : {}),
      clientRequestId,
      sendOrder: extra?.sendOrder ?? nextSendOrder(),
      recordOrder: nextSendOrder(),
    },
  ];
  console.log(
    `[steered] recordSteeredMessage afterGroupIndex=${afterGroupIndex} steered.len=${runner.steeredMessages.length} text=${JSON.stringify(text.slice(0, 60))}`,
  );
  return clientRequestId;
}

export function steerToQueuedMessage(s: SteeredMessage): QueuedMessage {
  const queued: QueuedMessage = {
    text: s.text,
    execution: s.agentInterface ? "dispatched" : "interactive",
    ...(s.agentInterface ? { agentInterface: s.agentInterface } : {}),
    ...(s.messageOrigin ? { messageOrigin: s.messageOrigin } : {}),
    ...(s.automatic ? { automatic: true } : {}),
    ...(s.fromShipIt ? { fromShipIt: true } : {}),
    ...(s.permissionMode !== undefined ? { permissionMode: s.permissionMode } : {}),
    ...(s.clientRequestId !== undefined ? { clientRequestId: s.clientRequestId } : {}),
    ...(s.sendOrder !== undefined ? { sendOrder: s.sendOrder } : {}),
    ...(s.steeredDispatch ? { steeredDispatch: true } : {}),
  };
  if (s.images && s.images.length > 0) queued.images = s.images;
  // An upload is read from the uploads folder; as a workspace file it would be refused.
  const isUpload = (f: { path: string }): boolean => f.path.startsWith("/uploads/");
  const files = s.files?.filter((f) => !isUpload(f)) ?? [];
  const uploads = s.files?.filter(isUpload) ?? [];
  if (files.length > 0) queued.files = files.map((f) => ({ path: f.path }));
  if (uploads.length > 0) queued.uploads = uploads.map((f) => ({ path: f.path, type: "upload" }));
  if (s.uploadPaths && s.uploadPaths.length > 0) queued.uploadPaths = s.uploadPaths;
  return queued;
}

// Run before finalization and queue drain so resends do not leave duplicate user rows.
export function requeueUndeliveredSteers(
  runner: SessionRunnerInterface,
  emit: (msg: WsServerMessage) => void,
  opts: { pastLimit?: boolean } = {},
): number {
  // A disposed runner has no queue to run them from, so they stay rows of the turn.
  if (runner.disposed) return 0;
  const steers = runner.steeredMessages;
  const persistableGroups = runner.chatMessageGroups.filter((g) => g.text || g.toolUse.length > 0).length;
  const isUndelivered = (s: SteeredMessage): boolean =>
    s.assembledPrompt !== undefined && !s.delivered && persistableGroups <= s.afterGroupIndex;
  const undelivered = steers.filter(isUndelivered);
  if (undelivered.length === 0) return 0;
  // Its row goes either way: the transcript keeps no message that the agent did not get.
  runner.steeredMessages = steers.filter((s) => !isUndelivered(s));
  const requeued = undelivered.filter((s) => !s.bestEffort);
  const queue = opts.pastLimit
    ? { messageQueue: runner.messageQueue, enqueue: (m: QueuedMessage) => runner.messageQueue.push(m) }
    : runner;
  for (const s of requeued) {
    const entry = steerToQueuedMessage(s);
    const position = requeueInSendOrder(queue, entry);
    emit({ type: "message_queued", sessionId: runner.sessionId, id: queueEntryId(entry), text: s.text, position });
    console.log(
      `[steer-requeue] runner=${runner.sessionId} un-acked steer re-queued at pos=${position} text=${JSON.stringify(s.text.slice(0, 60))}`,
    );
  }
  return requeued.length;
}

/** Saves what an attempt showed, once. A message its agent never read is no row of it, but waits again. */
export function saveAttemptOutput(
  runner: SessionRunnerInterface,
  history: Parameters<typeof finalizeTurnRows>[0],
  sessionId: string,
): void {
  if (turnRowsFinalized(runner)) return;
  const steers = runner.steeredMessages;
  try {
    requeueUndeliveredSteers(runner, (m) => runner.emitMessage(m));
  } catch (err) {
    // The queue is full: what did not go back stays a row, so that it is not lost.
    console.error(`[steer-requeue] ${sessionId}:`, err);
    const queued = new Set(runner.messageQueue.map((m) => m.clientRequestId));
    runner.steeredMessages = steers.filter((s) => !queued.has(s.clientRequestId));
  }
  // A requeued message can already have an in-progress row, also when it was the only output.
  finalizeTurnRows(history, runner, sessionId, { skipEmpty: runner.steeredMessages.length === steers.length });
}
