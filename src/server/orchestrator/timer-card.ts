import type { TimerCard, TimerEnd } from "../shared/types.js";
import type { ChatHistoryManager, PersistedMessage } from "./chat-history.js";
import type { SessionRunnerRegistry } from "./session-runner.js";
import { emitChatCard, persistCardTransition } from "./chat-card-persistence.js";

export interface TimerCardDeps {
  chatHistoryManager: ChatHistoryManager;
  runnerRegistry: Pick<SessionRunnerRegistry, "get">;
}

/** docs/354-session-timers req 9. Never throws: the timer is set, with or without its card. */
export function showTimerCard(deps: TimerCardDeps, sessionId: string, card: TimerCard): void {
  const message: PersistedMessage = { role: "assistant", text: "", timerCard: card };
  try {
    const runner = deps.runnerRegistry.get(sessionId);
    if (runner) {
      emitChatCard(runner, { type: "timer_card", sessionId, card }, message, {
        chatHistoryManager: deps.chatHistoryManager,
        sessionId,
      });
    } else {
      deps.chatHistoryManager.append(sessionId, message);
    }
  } catch (err) {
    console.error(`[timers] could not show the card of timer ${card.timerId} in ${sessionId}:`, err);
  }
}

/** Never throws: a card that stays as it was must not stop a read or a disarm. */
export function endTimerCard(
  deps: TimerCardDeps,
  sessionId: string,
  timerId: string,
  ended: TimerEnd,
  at = new Date(),
): void {
  try {
    const card = deps.chatHistoryManager.findTimerCard(sessionId, timerId);
    if (!card || card.ended) return;
    const end = { ended, endedAt: at.toISOString() };
    const updated: TimerCard = { ...card, ...end };
    const write = (): void => {
      deps.chatHistoryManager.updateTimerCard(sessionId, timerId, end);
    };
    const runner = deps.runnerRegistry.get(sessionId);
    if (!runner) {
      write();
      return;
    }
    persistCardTransition(
      runner,
      { chatHistoryManager: deps.chatHistoryManager, sessionId },
      (m) => m.timerCard?.timerId === timerId,
      (m) => ({ ...m, timerCard: updated }),
      write,
    );
    runner.emitMessage({ type: "timer_card", sessionId, card: updated });
  } catch (err) {
    console.error(`[timers] could not mark the card of timer ${timerId} in ${sessionId} as ${ended}:`, err);
  }
}
