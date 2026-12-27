import { describe, expect, it } from "vitest";
import type { PersistedMessage } from "./chat-history.js";
import { rowsBeforeGap } from "./question-answer.js";

const question = (id: string): PersistedMessage => ({
  role: "assistant",
  text: "",
  toolUse: [
    { type: "tool_use", id, name: "AskUserQuestion", input: { questions: [{ question: "Which?" }] } },
    { type: "tool_use", id: `${id}-read`, name: "Read", input: {} },
  ],
  toolResults: [{ toolUseId: `${id}-read`, content: "file" }, { toolUseId: id, content: "Redis" }],
});

describe("rowsBeforeGap", () => {
  it("drops only the answer that comes after the gap, also past a turn that ran while the question waited", () => {
    const rows: PersistedMessage[] = [
      question("a"),
      { role: "user", text: "Redis" },
      question("b"),
      { role: "user", text: "Inbox", whileAnswerWaits: true },
      { role: "assistant", text: "Read it." },
      { role: "user", text: "Redis" },
    ];
    const kept = rowsBeforeGap(rows, 5);
    expect(kept.map((m) => m.toolResults?.map((r) => r.toolUseId))).toEqual([["a-read", "a"], undefined, ["b-read"], undefined, undefined]);
    expect(rows[2].toolResults).toHaveLength(2);
  });
});
