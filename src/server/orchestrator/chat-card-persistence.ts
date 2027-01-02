// emitMessage alone survives reconnects, but does not persist transcript history.
import { randomUUID } from "node:crypto";
import type { WsError, WsServerMessage, WsSystemNotice } from "../shared/types.js";
import type {
  SessionRunnerInterface,
  ChatMessageGroup,
  SteeredMessage,
  RecordedChatCard,
} from "./session-runner.js";
import type { PersistedMessage } from "./chat-history.js";
import { nextSendOrder } from "./queue-identity.js";
import { markMessagesCommitted, type CommittedBodyIds } from "./transcript-projection.js";

export interface InProgressPersister {
  replaceInProgress(sessionId: string, messages: PersistedMessage[], workerSeq?: number): void;
  append(sessionId: string, message: PersistedMessage): unknown;
  hasInProgress?(sessionId: string): boolean;
}

export interface CardPersistCtx {
  chatHistoryManager: InProgressPersister;
  sessionId: string;
}

// Rebuild cards and steers with assistant groups so replacement row IDs preserve their order.
export function buildTurnMessages(
  groups: ChatMessageGroup[],
  steered: SteeredMessage[],
  recordedCards: RecordedChatCard[],
  opts: { inProgress: boolean },
): PersistedMessage[] {
  const persistable = groups.filter((g) => g.text || g.toolUse.length > 0);
  const out: PersistedMessage[] = [];
  const flag = opts.inProgress ? { inProgress: true as const } : {};

  const persistedSteer = (s: SteeredMessage): PersistedMessage => ({
    role: "user",
    text: s.text,
    agentInterface: s.agentInterface,
    messageOrigin: s.messageOrigin,
    ...(s.fromShipIt ? { fromShipIt: true } : {}),
    images: s.images,
    files: s.files,
    uploadPaths: s.uploadPaths,
    // The bubble's id, so a reload or a replayed steer event finds this row (planning#691).
    ...(s.clientRequestId !== undefined ? { clientRequestId: s.clientRequestId } : {}),
    ...flag,
  });

  const persistedCard = (c: RecordedChatCard): PersistedMessage => ({
    ...c.message,
    ...flag,
  });

  const emitAnchored = (isHere: (afterGroupIndex: number) => boolean) => {
    const cards = recordedCards.filter((c) => isHere(c.afterGroupIndex));
    for (const s of steered) {
      if (!isHere(s.afterGroupIndex)) continue;
      while (cards.length > 0 && (cards[0].recordOrder ?? Infinity) < (s.recordOrder ?? -Infinity)) {
        out.push(persistedCard(cards.shift()!));
      }
      out.push(persistedSteer(s));
    }
    out.push(...cards.map(persistedCard));
  };

  for (let i = 0; i < persistable.length; i++) {
    emitAnchored((index) => index === i);
    const g = persistable[i];
    out.push({
      role: "assistant",
      text: g.text,
      toolUse: g.toolUse.length > 0 ? g.toolUse : undefined,
      toolResults: g.toolResults?.length ? g.toolResults : undefined,
      subagentEvents: g.subagentEvents?.length ? g.subagentEvents : undefined,
      ...(g.agentMessageId !== undefined ? { agentMessageId: g.agentMessageId } : {}),
      ...flag,
    });
  }
  emitAnchored((index) => index >= persistable.length);
  return out;
}

interface TurnRowsLatch {
  turnEpoch?: number;
  finalizedTurnEpoch?: number;
}

type TurnRows = TurnRowsLatch & {
  chatMessageGroups: ChatMessageGroup[];
  steeredMessages: SteeredMessage[];
  recordedCards: RecordedChatCard[];
  unreplayedRows?: PersistedMessage[] | undefined;
};

function isAgentRow(row: PersistedMessage): boolean {
  return !row.notice && !row.isError && (!!row.text || (row.toolUse?.length ?? 0) > 0);
}

/** How many of an adopted turn's first steers and cards came from its saved rows. */
export function countRestored(savedRows: PersistedMessage[]): { steers: number; cards: number } {
  return {
    steers: savedRows.filter((row) => row.role === "user").length,
    cards: savedRows.filter((row) => row.role === "assistant" && !isAgentRow(row)).length,
  };
}

/**
 * Until an adopted turn is replayed, its saved rows stand for it: they stay, with their cards as the
 * runner has them now, and what came since follows.
 */
function turnMessages(runner: TurnRows, opts: { inProgress: boolean }): PersistedMessage[] {
  const { chatMessageGroups, steeredMessages, recordedCards, unreplayedRows } = runner;
  if (!unreplayedRows) return buildTurnMessages(chatMessageGroups, steeredMessages, recordedCards, opts);
  const restored = countRestored(unreplayedRows);
  let cards = 0;
  const saved = unreplayedRows.map((row) => {
    const card = row.role === "assistant" && !isAgentRow(row) ? recordedCards[cards++]?.message : undefined;
    const { inProgress: _inProgress, ...message } = card ?? row;
    return opts.inProgress ? { ...message, inProgress: true as const } : message;
  });
  return [...saved, ...buildTurnMessages([], steeredMessages.slice(restored.steers), recordedCards.slice(restored.cards), opts)];
}

const replayedCards = new WeakSet<PersistedMessage>();

/**
 * The worker replays events whose card an earlier process saved; the saved card stays the one.
 * A saved card answers for one event, so an equal later one still gets its own.
 */
export function savedBeforeReplay(
  runner: Pick<TurnRows, "unreplayedRows">,
  matches: (m: PersistedMessage) => boolean,
): PersistedMessage | undefined {
  const saved = runner.unreplayedRows?.find((row) => matches(row) && !replayedCards.has(row));
  if (saved) replayedCards.add(saved);
  return saved;
}

export function turnRowsFinalized(runner: TurnRowsLatch): boolean {
  return runner.finalizedTurnEpoch !== undefined && runner.finalizedTurnEpoch >= (runner.turnEpoch ?? 0);
}

export function markTurnRowsFinalized(runner: TurnRowsLatch): void {
  runner.finalizedTurnEpoch = runner.turnEpoch ?? 0;
}

/** For a disposed runner: whatever still runs on it, no turn of it saves rows over those of its replacement. */
export function closeTurnRows(runner: TurnRowsLatch): void {
  runner.finalizedTurnEpoch = Number.POSITIVE_INFINITY;
}

/**
 * One attempt can end through several terminal events (an auth failure, a result, a process
 * error), and each rebuilds the turn from the runner. Once its rows are final no row is in
 * progress, so a second rebuild would insert every row again (planning#645). Only the first counts.
 */
export function finalizeTurnRows(
  chatHistoryManager: Pick<InProgressPersister, "replaceInProgress"> & { finalizeInProgress(sessionId: string): void },
  runner: TurnRows | null,
  sessionId: string,
  opts: { skipEmpty?: boolean } = {},
): void {
  if (runner && turnRowsFinalized(runner)) return;
  const messages = runner ? turnMessages(runner, { inProgress: false }) : [];
  if (opts.skipEmpty && messages.length === 0) return;
  chatHistoryManager.replaceInProgress(sessionId, messages);
  chatHistoryManager.finalizeInProgress(sessionId);
  if (runner) markTurnRowsFinalized(runner);
}

/** For a turn that ends with its runner. The next turn's `replaceInProgress` deletes rows still in progress. */
export function finalizeCutOffTurnRows(
  chatHistoryManager: Parameters<typeof finalizeTurnRows>[0],
  runner: TurnRows & { running: boolean },
  sessionId: string,
): void {
  // Idle accumulators may duplicate a completed turn. Empty ones say that the turn's worker was not
  // read yet: saving them would delete what an earlier process saved.
  if (runner.running && turnMessages(runner, { inProgress: true }).length > 0) persistTurnInProgress(chatHistoryManager, runner, sessionId);
  // A reattached idle runner may still have in-progress rows left in the database.
  chatHistoryManager.finalizeInProgress(sessionId);
  // A late event from the ended agent must not rebuild these rows (planning#645).
  markTurnRowsFinalized(runner);
}

/** False when nothing was saved; `lastPersistedBufferIndex` must then stay where it is. */
export function persistTurnInProgress(
  chatHistoryManager: Pick<InProgressPersister, "replaceInProgress">,
  runner: TurnRows & { committedBodyIds?: CommittedBodyIds; replaying?: boolean; rowsWorkerSeq?: number | undefined },
  sessionId: string,
): boolean {
  if (turnRowsFinalized(runner) || runner.replaying) return false;
  const messages = turnMessages(runner, { inProgress: true });
  chatHistoryManager.replaceInProgress(sessionId, messages, runner.rowsWorkerSeq);
  // Mark the written snapshot, not live groups that can keep accumulating content.
  if (runner.committedBodyIds) markMessagesCommitted(runner.committedBodyIds, messages);
  return true;
}

/**
 * The cards, notices and error rows among a turn's saved in-progress rows, anchored as
 * `buildTurnMessages` wrote them. A turn adopted after a restart rebuilds its agent rows
 * from the worker's replay, which holds none of these, so its next row rebuild would
 * delete them.
 */
export function recordedCardsFromRows(rows: PersistedMessage[]): RecordedChatCard[] {
  const cards: RecordedChatCard[] = [];
  let groups = 0;
  for (const row of rows) {
    if (row.role !== "assistant") continue;
    if (isAgentRow(row)) {
      groups++;
      continue;
    }
    const { inProgress: _inProgress, ...message } = row;
    cards.push({ afterGroupIndex: groups, message });
  }
  return cards;
}

/** The agent rows, likewise, for a replay that adds to them. */
export function groupsFromRows(rows: PersistedMessage[]): ChatMessageGroup[] {
  return rows.filter((row) => row.role === "assistant" && isAgentRow(row)).map((row) => ({
    text: row.text,
    toolUse: [...(row.toolUse ?? [])],
    ...(row.toolResults ? { toolResults: row.toolResults } : {}),
    ...(row.subagentEvents ? { subagentEvents: row.subagentEvents } : {}),
    ...(row.agentMessageId !== undefined ? { agentMessageId: row.agentMessageId } : {}),
  }));
}

/**
 * The messages the user sent into the turn, likewise. Without the prompt as sent, which no row
 * holds, a missing read receipt does not put one back in the queue: the agent process that got
 * it is still the same one.
 */
export function steersFromRows(rows: PersistedMessage[]): SteeredMessage[] {
  const steers: SteeredMessage[] = [];
  let groups = 0;
  for (const row of rows) {
    if (row.role === "assistant" && isAgentRow(row)) groups++;
    if (row.role !== "user") continue;
    const { text, agentInterface, messageOrigin, fromShipIt, files, uploadPaths, clientRequestId } = row;
    // A stored image always has its data; only the projection for the browser leaves it out.
    const images = row.images?.flatMap(({ data, mediaType }) => (data === undefined ? [] : [{ data, mediaType }]));
    steers.push({
      afterGroupIndex: groups, text, agentInterface, messageOrigin, images, files, uploadPaths, clientRequestId,
      ...(fromShipIt ? { fromShipIt: true } : {}),
    });
  }
  return steers;
}

export function recordChatCard(
  runner: Pick<SessionRunnerInterface, "chatMessageGroups" | "recordedCards">,
  message: PersistedMessage,
): void {
  const afterGroupIndex = runner.chatMessageGroups.filter((g) => g.text || g.toolUse.length > 0).length;
  runner.recordedCards = [...runner.recordedCards, { afterGroupIndex, recordOrder: nextSendOrder(), message }];
}

type CardRunner = Pick<
  SessionRunnerInterface,
  | "emitMessage"
  | "running"
  | "chatMessageGroups"
  | "recordedCards"
  | "steeredMessages"
  | "getTurnEventBuffer"
  | "lastPersistedBufferIndex"
> & TurnRowsLatch;

export function emitChatCard(
  runner: CardRunner,
  wsMessage: WsServerMessage,
  persisted: PersistedMessage,
  persist: CardPersistCtx,
): void {
  runner.emitMessage(wsMessage);

  // Rebuilding a finished turn would make the next turn delete this card, or insert its final rows again.
  if (!runner.running || turnRowsFinalized(runner)) {
    persist.chatHistoryManager.append(persist.sessionId, persisted);
    return;
  }

  recordChatCard(runner, persisted);
  const saved = persistTurnInProgress(persist.chatHistoryManager, runner, persist.sessionId);

  // Replaying events already in the snapshot can overwrite the card's carrier message.
  if (saved && typeof runner.getTurnEventBuffer === "function") {
    runner.lastPersistedBufferIndex = runner.getTurnEventBuffer().length;
  }
}

/** For a card about another session (`outsideCardId`), which arrives at any moment of the recipient's turn. */
export function emitOutsideCard(
  runner: (CardRunner & { turnEpoch: number }) | undefined,
  wsMessage: WsServerMessage,
  persisted: PersistedMessage,
  persist: CardPersistCtx,
): void {
  // Before a runner's first turn (epoch 0) it holds none of the rows that a save would replace.
  if (!runner || runner.turnEpoch === 0) {
    persist.chatHistoryManager.append(persist.sessionId, persisted);
    runner?.emitMessage(wsMessage);
    return;
  }
  emitChatCard(runner, wsMessage, persisted, persist);
}

export function updateRecordedCard(
  runner: Pick<SessionRunnerInterface, "recordedCards">,
  matches: (m: PersistedMessage) => boolean,
  patch: (m: PersistedMessage) => PersistedMessage,
): boolean {
  const idx = runner.recordedCards.findIndex((c) => matches(c.message));
  if (idx < 0) return false;
  const updated = runner.recordedCards.slice();
  updated[idx] = { ...updated[idx], message: patch(updated[idx].message) };
  runner.recordedCards = updated;
  return true;
}

// Patch recorded state too, or the next turn rebuild will undo a database-only update.
export function persistCardTransition(
  runner: Omit<CardRunner, "emitMessage">,
  persist: CardPersistCtx,
  matches: (m: PersistedMessage) => boolean,
  patchRecorded: (m: PersistedMessage) => PersistedMessage,
  patchDb: () => void,
): boolean {
  // running becomes true before old recordedCards clear; check actual in-progress rows.
  const turnOwnsInProgressRows =
    runner.running
    && !turnRowsFinalized(runner)
    && (persist.chatHistoryManager.hasInProgress?.(persist.sessionId) ?? true);
  const patchedInFlight =
    turnOwnsInProgressRows && updateRecordedCard(runner, matches, patchRecorded);
  if (patchedInFlight) {
    const saved = persistTurnInProgress(persist.chatHistoryManager, runner, persist.sessionId);
    if (saved && typeof runner.getTurnEventBuffer === "function") {
      runner.lastPersistedBufferIndex = runner.getTurnEventBuffer().length;
    }
  } else {
    patchDb();
  }
  return patchedInFlight;
}

// A shared ID deduplicates the live notice against history on reconnect.
export function buildSystemNotice(
  sessionId: string,
  message: string,
  level: "info" | "warn",
): { ws: WsSystemNotice; persisted: PersistedMessage } {
  const noticeId = `notice-${randomUUID()}`;
  return {
    ws: { type: "system_notice", sessionId, message, level, id: noticeId },
    persisted: { role: "assistant", text: message, notice: true, noticeLevel: level, noticeId },
  };
}

/** An error row and its live event, likewise with a shared ID. */
export function buildErrorRow(sessionId: string, message: string): { ws: WsError; persisted: PersistedMessage } {
  const id = `error-${randomUUID()}`;
  return {
    ws: { type: "error", message, sessionId, id },
    persisted: { role: "assistant", text: `Error: ${message}`, isError: true, noticeId: id },
  };
}

export function emitNoticeInTurn(
  runner: CardRunner,
  sessionId: string,
  message: string,
  chatHistoryManager: InProgressPersister,
  level: "info" | "warn" = "info",
): void {
  const { ws, persisted } = buildSystemNotice(sessionId, message, level);
  emitChatCard(runner, ws, persisted, { chatHistoryManager, sessionId });
}

export function emitNoticePostTurn(
  emit: (m: WsServerMessage) => void,
  chatHistory: { append(sessionId: string, message: PersistedMessage): unknown },
  sessionId: string,
  message: string,
  level: "info" | "warn" = "info",
): void {
  const { ws, persisted } = buildSystemNotice(sessionId, message, level);
  emit(ws);
  chatHistory.append(sessionId, persisted);
}

export function persistNoticeUnattached(
  chatHistory: { append(sessionId: string, message: PersistedMessage): unknown },
  sessionId: string,
  message: string,
  level: "info" | "warn" = "info",
): void {
  const { persisted } = buildSystemNotice(sessionId, message, level);
  chatHistory.append(sessionId, persisted);
}
