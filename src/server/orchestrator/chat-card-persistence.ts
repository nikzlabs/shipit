// emitMessage alone survives reconnects, but does not persist transcript history.
import { randomUUID } from "node:crypto";
import type { WsServerMessage, WsSystemNotice } from "../shared/types.js";
import type {
  SessionRunnerInterface,
  ChatMessageGroup,
  SteeredMessage,
  RecordedChatCard,
} from "./session-runner.js";
import type { PersistedMessage } from "./chat-history.js";
import { markMessagesCommitted, type CommittedBodyIds } from "./transcript-projection.js";

export interface InProgressPersister {
  replaceInProgress(sessionId: string, messages: PersistedMessage[]): void;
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

  const emitAnchoredAt = (index: number) => {
    for (const s of steered) {
      if (s.afterGroupIndex === index) out.push(persistedSteer(s));
    }
    for (const c of recordedCards) {
      if (c.afterGroupIndex === index) out.push(persistedCard(c));
    }
  };

  for (let i = 0; i < persistable.length; i++) {
    emitAnchoredAt(i);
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
  for (const s of steered) {
    if (s.afterGroupIndex >= persistable.length) out.push(persistedSteer(s));
  }
  for (const c of recordedCards) {
    if (c.afterGroupIndex >= persistable.length) out.push(persistedCard(c));
  }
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

/** Not by length: after a wake that was heard but not saved, the rows are an earlier turn's. */
function holdsAllOf(replayed: PersistedMessage, saved: PersistedMessage): boolean {
  const results = new Set(replayed.toolResults?.map((result) => JSON.stringify(result)));
  const calls = new Set(replayed.toolUse?.map((call) => call.id));
  return replayed.text.startsWith(saved.text)
    && (saved.toolUse ?? []).every((call) => calls.has(call.id))
    // A background agent's report replaces the result of its launch, which the replay brings first.
    && (saved.toolResults ?? []).every((result) => results.has(JSON.stringify(result)))
    && (replayed.subagentEvents?.length ?? 0) >= (saved.subagentEvents?.length ?? 0);
}

/**
 * Until an adopted turn's replay has caught up, a saved row stays unless its replayed one holds all
 * of it; cards are as the runner has them now, and what came since follows.
 */
function turnMessages(runner: TurnRows, opts: { inProgress: boolean }): PersistedMessage[] {
  const { chatMessageGroups, steeredMessages, recordedCards, unreplayedRows } = runner;
  const rebuilt = (): PersistedMessage[] => buildTurnMessages(chatMessageGroups, steeredMessages, recordedCards, opts);
  if (!unreplayedRows) return rebuilt();
  const replayed = buildTurnMessages(chatMessageGroups, [], [], opts);
  const savedAgentRows = unreplayedRows.filter((row) => row.role === "assistant" && isAgentRow(row));
  if (replayed.length >= savedAgentRows.length && savedAgentRows.every((row, i) => holdsAllOf(replayed[i], row))) {
    return rebuilt();
  }
  let agentRows = 0;
  let restored = 0;
  const restoredSteers = unreplayedRows.filter((row) => row.role === "user").length;
  const saved = unreplayedRows.map((row) => {
    const isAgent = row.role === "assistant" && isAgentRow(row);
    const replay = isAgent ? replayed[agentRows++] : undefined;
    if (replay && holdsAllOf(replay, row)) return replay;
    const card = row.role === "assistant" && !isAgent ? recordedCards[restored++]?.message : undefined;
    const { inProgress: _inProgress, ...message } = card ?? row;
    return opts.inProgress ? { ...message, inProgress: true as const } : message;
  });
  return [...saved, ...buildTurnMessages([], steeredMessages.slice(restoredSteers), recordedCards.slice(restored), opts)];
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

export function persistTurnInProgress(
  chatHistoryManager: Pick<InProgressPersister, "replaceInProgress">,
  runner: TurnRows & { committedBodyIds?: CommittedBodyIds },
  sessionId: string,
): void {
  if (turnRowsFinalized(runner)) return;
  const messages = turnMessages(runner, { inProgress: true });
  chatHistoryManager.replaceInProgress(sessionId, messages);
  // Mark the written snapshot, not live groups that can keep accumulating content.
  if (runner.committedBodyIds) markMessagesCommitted(runner.committedBodyIds, messages);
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
    const { text, agentInterface, messageOrigin, files, uploadPaths, clientRequestId } = row;
    // A stored image always has its data; only the projection for the browser leaves it out.
    const images = row.images?.flatMap(({ data, mediaType }) => (data === undefined ? [] : [{ data, mediaType }]));
    steers.push({ afterGroupIndex: groups, text, agentInterface, messageOrigin, images, files, uploadPaths, clientRequestId });
  }
  return steers;
}

export function recordChatCard(
  runner: Pick<SessionRunnerInterface, "chatMessageGroups" | "recordedCards">,
  message: PersistedMessage,
): void {
  const afterGroupIndex = runner.chatMessageGroups.filter((g) => g.text || g.toolUse.length > 0).length;
  runner.recordedCards = [...runner.recordedCards, { afterGroupIndex, message }];
}

export function emitChatCard(
  runner: Pick<
    SessionRunnerInterface,
    | "emitMessage"
    | "running"
    | "chatMessageGroups"
    | "recordedCards"
    | "steeredMessages"
    | "getTurnEventBuffer"
    | "lastPersistedBufferIndex"
  > & TurnRowsLatch,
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
  persistTurnInProgress(persist.chatHistoryManager, runner, persist.sessionId);

  // Replaying events already in the snapshot can overwrite the card's carrier message.
  if (typeof runner.getTurnEventBuffer === "function") {
    runner.lastPersistedBufferIndex = runner.getTurnEventBuffer().length;
  }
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
  runner: Pick<
    SessionRunnerInterface,
    | "running"
    | "recordedCards"
    | "chatMessageGroups"
    | "steeredMessages"
    | "getTurnEventBuffer"
    | "lastPersistedBufferIndex"
  > & TurnRowsLatch,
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
    persistTurnInProgress(persist.chatHistoryManager, runner, persist.sessionId);
    if (typeof runner.getTurnEventBuffer === "function") {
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

export function emitNoticeInTurn(
  runner: Pick<
    SessionRunnerInterface,
    | "emitMessage"
    | "running"
    | "chatMessageGroups"
    | "recordedCards"
    | "steeredMessages"
    | "getTurnEventBuffer"
    | "lastPersistedBufferIndex"
  >,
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
