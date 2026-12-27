import type { PersistedMessage } from "./chat-history.js";
import type { ChatMessageGroup } from "./session-runner.js";
import { isWellFormedAskUserQuestion } from "./ws-handlers/agent-event-normalizer.js";

type AnswerRow = Pick<PersistedMessage | ChatMessageGroup, "toolUse" | "toolResults">;

/** Puts the user's answer on the row of the question, whose own tool result is suppressed. */
export function answerQuestionRow(row: AnswerRow, toolUseId: string, answer: string): boolean {
  if (!row.toolUse?.some((t) => t.id === toolUseId && isWellFormedAskUserQuestion(t))) return false;
  if (row.toolResults?.some((r) => r.toolUseId === toolUseId)) return false;
  row.toolResults = [...(row.toolResults ?? []), { toolUseId, content: answer }];
  return true;
}

/** The rows before a rewind or fork point. A question whose answer comes after the point waits again. */
export function rowsBeforeGap(messages: PersistedMessage[], gapPosition: number): PersistedMessage[] {
  const kept = messages.slice(0, gapPosition);
  for (let i = kept.length - 1; i >= 0; i--) {
    const row = kept[i];
    if (row.role === "user" && !row.whileAnswerWaits) break;
    const questions = new Set(row.toolUse?.filter(isWellFormedAskUserQuestion).map((t) => t.id));
    if (!row.toolResults?.some((r) => questions.has(r.toolUseId))) continue;
    const toolResults = row.toolResults.filter((r) => !questions.has(r.toolUseId));
    kept[i] = { ...row, toolResults: toolResults.length > 0 ? toolResults : undefined };
  }
  return kept;
}
