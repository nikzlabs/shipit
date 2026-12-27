import { describe, expect, it } from "vitest";
import type { ChatMessage } from "../components/MessageList/types.js";
import { answerRequestId, withQuestionAnswers } from "./question-answers.js";

const ask = (...ids: string[]): ChatMessage => ({
  role: "assistant",
  text: "",
  toolUse: ids.map((id) => ({ type: "tool_use" as const, id, name: "AskUserQuestion", input: { questions: [{ question: "Which?" }] } })),
});
const answer = (toolUseId: string, text: string): ChatMessage => ({ role: "user", text, clientRequestId: answerRequestId(toolUseId) });
const results = (messages: ChatMessage[]) => withQuestionAnswers(messages)[0].toolResults;

describe("withQuestionAnswers", () => {
  it("gives each question the answer that names it, and leaves the others waiting", () => {
    expect(results([ask("a", "b"), answer("b", "Redis")])).toEqual([{ toolUseId: "b", content: "Redis", fromUser: true }]);
    expect(results([ask("a"), { role: "user", text: "Redis", clientRequestId: "5f" }])).toBeUndefined();
  });

  it("lets the question wait again when a rewind drops its answer", () => {
    const rows = [ask("a"), answer("a", "Redis")];
    expect(results(rows)).toHaveLength(1);
    expect(results(rows.slice(0, 1))).toBeUndefined();
  });

  it("returns the same row object while nothing about the question changes", () => {
    const rows = [ask("a"), answer("a", "Redis")];
    expect(withQuestionAnswers([...rows, { role: "assistant", text: "x" }])[0]).toBe(withQuestionAnswers(rows)[0]);
  });
});
