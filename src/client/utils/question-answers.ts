import type { ChatMessage } from "../components/MessageList/types.js";
import { ANSWER_TOOLS } from "../components/MessageList/pending-answer.js";
import { randomId } from "./random-id.js";

const PREFIX = "answer:";

/**
 * The message id of an answer, which names its question or plan. The id stays with the message through
 * the queue, a steer, the echo and the saved row, so a reload can match the two
 * (docs/337-waiting-card-stays-last).
 */
export function answerRequestId(toolUseId: string): string {
  return `${PREFIX}${toolUseId}:${randomId()}`;
}

function answeredQuestionId(message: ChatMessage): string | undefined {
  const id = message.role === "user" ? message.clientRequestId : undefined;
  return id?.startsWith(PREFIX) ? id.slice(PREFIX.length, id.lastIndexOf(":")) : undefined;
}

/** Rows are memoized by reference, so an unchanged question must stay the same object. */
const answeredRows = new WeakMap<ChatMessage, { answers: string; row: ChatMessage }>();

/** Gives each question and plan the result that the CLI's suppressed one leaves out: the user's answer. */
export function withQuestionAnswers(messages: ChatMessage[]): ChatMessage[] {
  const answers = new Map<string, string>();
  for (const message of messages) {
    const toolUseId = answeredQuestionId(message);
    if (toolUseId) answers.set(toolUseId, message.text);
  }
  if (answers.size === 0) return messages;

  return messages.map((message) => {
    const results = (message.toolUse ?? []).flatMap(({ id, name }) => {
      const content = answers.get(id);
      const has = message.toolResults?.some((r) => r.toolUseId === id);
      return ANSWER_TOOLS.has(name) && content !== undefined && !has ? [{ toolUseId: id, content, fromUser: true as const }] : [];
    });
    if (results.length === 0) return message;
    const key = JSON.stringify(results);
    const known = answeredRows.get(message);
    if (known?.answers === key) return known.row;
    const row = { ...message, toolResults: [...(message.toolResults ?? []), ...results] };
    answeredRows.set(message, { answers: key, row });
    return row;
  });
}
