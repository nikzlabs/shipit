import type { ComponentProps } from "react";
import { describe, it, expect, afterEach, vi } from "vitest";
import { render, screen, cleanup, fireEvent } from "@testing-library/react";
import { AskUserQuestion, type AskQuestionItem } from "./AskUserQuestion.js";
import { useSettingsStore } from "../stores/settings-store.js";

type AnswerFn = (toolUseId: string, answers: Record<string, string>, text: string) => boolean;

afterEach(() => {
  cleanup();
  useSettingsStore.setState({ voiceInputEnabled: false });
});

const singleQuestion: AskQuestionItem[] = [
  {
    question: "Which caching strategy should we use?",
    header: "Cache type",
    options: [
      { label: "Redis", description: "External cache, good for distributed systems" },
      { label: "In-memory", description: "Simple, fast, but per-process only" },
      { label: "File-based", description: "Persistent, no extra dependencies" },
    ],
    multiSelect: false,
  },
];

const multiSelectQuestion: AskQuestionItem[] = [
  {
    question: "Which features do you want?",
    header: "Features",
    options: [
      { label: "Auth", description: "User authentication" },
      { label: "Cache", description: "Response caching" },
      { label: "Logging", description: "Request logging" },
    ],
    multiSelect: true,
  },
];

const twoQuestions: AskQuestionItem[] = [
  {
    question: "Pick a cache?",
    header: "Cache",
    options: [{ label: "Redis", description: "Fast" }],
    multiSelect: false,
  },
  {
    question: "Pick a DB?",
    header: "Database",
    options: [{ label: "Postgres", description: "Relational" }],
    multiSelect: false,
  },
];

function renderAsk(
  questions: AskQuestionItem[],
  {
    onAnswer = vi.fn<AnswerFn>(() => true),
    ...props
  }: Partial<Omit<ComponentProps<typeof AskUserQuestion>, "questions">> = {},
) {
  const { rerender } = render(
    <AskUserQuestion
      toolUseId="t1"
      questions={questions}
      onAnswer={onAnswer}
      disabled={false}
      {...props}
    />
  );
  return { onAnswer, rerender };
}

describe("AskUserQuestion", () => {
  describe("rendering", () => {
    it("renders the question text and header", () => {
      renderAsk(singleQuestion);
      expect(screen.getByText("Cache type")).toBeInTheDocument();
      expect(screen.getByText("Which caching strategy should we use?")).toBeInTheDocument();
    });

    it("renders all options with labels and descriptions", () => {
      renderAsk(singleQuestion);
      expect(screen.getByTestId("option-Redis")).toBeInTheDocument();
      expect(screen.getByTestId("option-In-memory")).toBeInTheDocument();
      expect(screen.getByTestId("option-File-based")).toBeInTheDocument();
      expect(screen.getByText(/External cache/)).toBeInTheDocument();
    });
  });

  describe("single-select interaction", () => {
    it("shows the submit button for a lone single-select question, disabled until a pick", () => {
      renderAsk(singleQuestion);
      expect(screen.getByTestId("submit-answer")).toBeDisabled();
      fireEvent.click(screen.getByTestId("option-Redis"));
      expect(screen.getByTestId("submit-answer")).toBeEnabled();
    });

    it("does not answer on the option click alone (single question)", () => {
      const { onAnswer } = renderAsk(singleQuestion);
      fireEvent.click(screen.getByTestId("option-Redis"));
      expect(onAnswer).not.toHaveBeenCalled();
      expect(screen.getByTestId("option-Redis").className).toContain("bg-(--color-accent-subtle)");
    });

    it("submits the picked option when submit is clicked", () => {
      const { onAnswer } = renderAsk(singleQuestion);
      fireEvent.click(screen.getByTestId("option-Redis"));
      fireEvent.click(screen.getByTestId("submit-answer"));
      expect(onAnswer).toHaveBeenCalledWith("t1", { "0": "Redis" }, "Redis");
    });

    it("replaces the pick when another option is clicked before submit", () => {
      const { onAnswer } = renderAsk(singleQuestion);
      fireEvent.click(screen.getByTestId("option-Redis"));
      fireEvent.click(screen.getByTestId("option-In-memory"));
      fireEvent.click(screen.getByTestId("submit-answer"));
      expect(onAnswer).toHaveBeenCalledTimes(1);
      expect(onAnswer).toHaveBeenCalledWith("t1", { "0": "In-memory" }, "In-memory");
    });

    it("disables options after answering", () => {
      const { onAnswer } = renderAsk(singleQuestion);
      fireEvent.click(screen.getByTestId("option-Redis"));
      fireEvent.click(screen.getByTestId("submit-answer"));
      expect(screen.getByTestId("option-In-memory")).toBeDisabled();
      fireEvent.click(screen.getByTestId("option-In-memory"));
      expect(onAnswer).toHaveBeenCalledTimes(1);
    });

    it("hides the Other option after answering", () => {
      renderAsk(singleQuestion);
      fireEvent.click(screen.getByTestId("option-Redis"));
      fireEvent.click(screen.getByTestId("submit-answer"));
      expect(screen.queryByTestId("option-other")).not.toBeInTheDocument();
    });
  });

  describe("multi-select interaction", () => {
    it("does not submit immediately on click", () => {
      const { onAnswer } = renderAsk(multiSelectQuestion);
      fireEvent.click(screen.getByTestId("option-Auth"));
      expect(onAnswer).not.toHaveBeenCalled();
    });

    it("submits selected options when submit is clicked", () => {
      const { onAnswer } = renderAsk(multiSelectQuestion);
      fireEvent.click(screen.getByTestId("option-Auth"));
      fireEvent.click(screen.getByTestId("option-Cache"));
      fireEvent.click(screen.getByTestId("submit-answer"));
      expect(onAnswer).toHaveBeenCalledWith("t1", { "0": "Auth, Cache" }, "Auth, Cache");
    });

    it("toggles selection on repeated clicks", () => {
      const { onAnswer } = renderAsk(multiSelectQuestion);
      fireEvent.click(screen.getByTestId("option-Auth"));
      fireEvent.click(screen.getByTestId("option-Auth"));
      fireEvent.click(screen.getByTestId("option-Cache"));
      fireEvent.click(screen.getByTestId("submit-answer"));
      expect(onAnswer).toHaveBeenCalledWith("t1", { "0": "Cache" }, "Cache");
    });

    it("keeps the checked options when Other is turned on", () => {
      const { onAnswer } = renderAsk(multiSelectQuestion);
      fireEvent.click(screen.getByTestId("option-Auth"));
      fireEvent.click(screen.getByTestId("option-Cache"));
      fireEvent.click(screen.getByTestId("option-other"));
      expect(screen.getByTestId("option-Auth").className).toContain("bg-(--color-accent-subtle)");
      expect(screen.getByTestId("option-Cache").className).toContain("bg-(--color-accent-subtle)");
      fireEvent.change(screen.getByTestId("other-input"), { target: { value: "Metrics" } });
      fireEvent.click(screen.getByTestId("submit-answer"));
      expect(onAnswer).toHaveBeenCalledWith(
        "t1",
        { "0": "Auth, Cache, Metrics" },
        "Auth, Cache, Metrics",
      );
    });

    it("can still select and deselect options after Other is on", () => {
      const { onAnswer } = renderAsk(multiSelectQuestion);
      fireEvent.click(screen.getByTestId("option-Auth"));
      fireEvent.click(screen.getByTestId("option-other"));
      fireEvent.change(screen.getByTestId("other-input"), { target: { value: "Metrics" } });
      fireEvent.click(screen.getByTestId("option-Logging"));
      fireEvent.click(screen.getByTestId("option-Auth"));
      expect(screen.getByTestId("option-Logging").className).toContain("bg-(--color-accent-subtle)");
      expect(screen.getByTestId("option-Auth").className).not.toContain("bg-(--color-accent-subtle)");
      fireEvent.click(screen.getByTestId("submit-answer"));
      expect(onAnswer).toHaveBeenCalledWith("t1", { "0": "Logging, Metrics" }, "Logging, Metrics");
    });

    it("toggles Other off again, dropping its text from the answer", () => {
      const { onAnswer } = renderAsk(multiSelectQuestion);
      fireEvent.click(screen.getByTestId("option-Auth"));
      fireEvent.click(screen.getByTestId("option-other"));
      fireEvent.change(screen.getByTestId("other-input"), { target: { value: "Metrics" } });
      fireEvent.click(screen.getByTestId("option-other"));
      expect(screen.queryByTestId("other-input")).not.toBeInTheDocument();
      fireEvent.click(screen.getByTestId("submit-answer"));
      expect(onAnswer).toHaveBeenCalledWith("t1", { "0": "Auth" }, "Auth");
    });

    it("submit stays enabled when Other is ticked but empty next to a checked option", () => {
      renderAsk(multiSelectQuestion);
      fireEvent.click(screen.getByTestId("option-Auth"));
      fireEvent.click(screen.getByTestId("option-other"));
      expect(screen.getByTestId("submit-answer")).toBeEnabled();
    });

    it("highlights every checked option in the answered state", () => {
      renderAsk(multiSelectQuestion);
      fireEvent.click(screen.getByTestId("option-Auth"));
      fireEvent.click(screen.getByTestId("option-Cache"));
      fireEvent.click(screen.getByTestId("option-other"));
      fireEvent.change(screen.getByTestId("other-input"), { target: { value: "Metrics" } });
      fireEvent.click(screen.getByTestId("submit-answer"));
      expect(screen.getByTestId("option-Auth").className).toContain("bg-(--color-accent-subtle)");
      expect(screen.getByTestId("option-Cache").className).toContain("bg-(--color-accent-subtle)");
      expect(screen.getByTestId("option-Logging").className).not.toContain("bg-(--color-accent-subtle)");
      expect(screen.getByText("Metrics")).toBeInTheDocument();
      expect(screen.queryByText("Auth, Cache, Metrics")).not.toBeInTheDocument();
    });

    it("does not resurrect an option label that appears inside the free text", () => {
      renderAsk(multiSelectQuestion, { resolvedAnswer: "Auth, custom, Cache" });
      expect(screen.getByTestId("option-Auth").className).toContain("bg-(--color-accent-subtle)");
      expect(screen.getByTestId("option-Cache").className).not.toContain("bg-(--color-accent-subtle)");
      expect(screen.getByText("custom, Cache")).toBeInTheDocument();
    });

    it("restores checked options and free text from persisted history", () => {
      renderAsk(multiSelectQuestion, { resolvedAnswer: "Auth, Cache, Metrics" });
      expect(screen.getByTestId("option-Auth").className).toContain("bg-(--color-accent-subtle)");
      expect(screen.getByTestId("option-Cache").className).toContain("bg-(--color-accent-subtle)");
      expect(screen.getByText("Metrics")).toBeInTheDocument();
    });

    it("restores a checked option whose label contains a comma", () => {
      const withComma: AskQuestionItem[] = [{
        ...multiSelectQuestion[0],
        options: [{ label: "Yes", description: "" }, { label: "Yes, keep it", description: "" }, { label: "Cache", description: "" }],
      }];
      renderAsk(withComma, { resolvedAnswer: "Yes, keep it, Cache, and more" });
      expect(screen.getByTestId("option-Yes, keep it").className).toContain("color-accent-subtle");
      expect(screen.getByTestId("option-Cache").className).toContain("color-accent-subtle");
      expect(screen.getByTestId("option-Yes").className).not.toContain("color-accent-subtle");
      expect(screen.getByText("and more")).toBeInTheDocument();
    });

    it("shows what was picked after submit, also when a label joins two others", () => {
      renderAsk([{ ...multiSelectQuestion[0], options: ["Read", "Write", "Read, Write"].map((label) => ({ label, description: "" })) }]);
      fireEvent.click(screen.getByTestId("option-Read"));
      fireEvent.click(screen.getByTestId("option-Write"));
      fireEvent.click(screen.getByTestId("option-other"));
      fireEvent.change(screen.getByTestId("other-input"), { target: { value: "Audit" } });
      fireEvent.click(screen.getByTestId("submit-answer"));
      expect(screen.getByTestId("option-Read").className).toContain("color-accent-subtle");
      expect(screen.getByTestId("option-Write").className).toContain("color-accent-subtle");
      expect(screen.getByTestId("option-Read, Write").className).not.toContain("color-accent-subtle");
      expect(screen.getByText("Audit")).toBeInTheDocument();
    });

    it("restores two checked options when a third label joins them with a comma", () => {
      const joined: AskQuestionItem[] = [{
        ...multiSelectQuestion[0],
        options: ["Read", "Write", "Read, Write"].map((label) => ({ label, description: "" })),
      }];
      renderAsk(joined, { resolvedAnswer: "Read, Write" });
      expect(screen.getByTestId("option-Read").className).toContain("color-accent-subtle");
      expect(screen.getByTestId("option-Write").className).toContain("color-accent-subtle");
      expect(screen.getByTestId("option-Read, Write").className).not.toContain("color-accent-subtle");
    });

    it("submit button is disabled when nothing is selected", () => {
      renderAsk(multiSelectQuestion);
      const submit = screen.getByTestId("submit-answer");
      expect(submit).toBeDisabled();
    });
  });

  describe("Other option", () => {
    it("submits other text on Enter for single question", () => {
      const { onAnswer } = renderAsk(singleQuestion);
      fireEvent.click(screen.getByTestId("option-other"));
      const input = screen.getByTestId("other-input");
      fireEvent.change(input, { target: { value: "My custom answer" } });
      fireEvent.keyDown(input, { key: "Enter", isComposing: true });
      expect(onAnswer).not.toHaveBeenCalled();
      fireEvent.keyDown(input, { key: "Enter" });
      expect(onAnswer).toHaveBeenCalledWith("t1", { "0": "My custom answer" }, "My custom answer");
    });

    it("keeps the submit button when Other is active for a single question", () => {
      renderAsk(singleQuestion);
      fireEvent.click(screen.getByTestId("option-other"));
      expect(screen.getByTestId("submit-answer")).toBeInTheDocument();
    });

    it("submits other text via the submit button for a single question", () => {
      const { onAnswer } = renderAsk(singleQuestion);
      fireEvent.click(screen.getByTestId("option-other"));
      const submit = screen.getByTestId("submit-answer");
      expect(submit).toBeDisabled();
      fireEvent.change(screen.getByTestId("other-input"), { target: { value: "My custom answer" } });
      fireEvent.click(submit);
      expect(onAnswer).toHaveBeenCalledWith("t1", { "0": "My custom answer" }, "My custom answer");
    });

    it("toggles Other off on a single-select question too", () => {
      const { onAnswer } = renderAsk(singleQuestion);
      fireEvent.click(screen.getByTestId("option-other"));
      expect(screen.getByTestId("other-input")).toBeInTheDocument();
      fireEvent.click(screen.getByTestId("option-other"));
      expect(screen.queryByTestId("other-input")).not.toBeInTheDocument();
      fireEvent.click(screen.getByTestId("option-Redis"));
      fireEvent.click(screen.getByTestId("submit-answer"));
      expect(onAnswer).toHaveBeenCalledWith("t1", { "0": "Redis" }, "Redis");
    });

    it("does not submit empty other text on Enter", () => {
      const { onAnswer } = renderAsk(singleQuestion);
      fireEvent.click(screen.getByTestId("option-other"));
      const input = screen.getByTestId("other-input");
      fireEvent.keyDown(input, { key: "Enter" });
      expect(onAnswer).not.toHaveBeenCalled();
    });

    it("hides the voice mic when voice input is disabled", () => {
      useSettingsStore.setState({ voiceInputEnabled: false });
      render(
        <AskUserQuestion toolUseId="t1" questions={singleQuestion} onAnswer={vi.fn()} disabled={false} />
      );
      fireEvent.click(screen.getByTestId("option-other"));
      expect(screen.queryByTestId("mic-button")).not.toBeInTheDocument();
    });

    it("shows the voice mic in the Other field when voice input is enabled", () => {
      useSettingsStore.setState({ voiceInputEnabled: true });
      render(
        <AskUserQuestion toolUseId="t1" questions={singleQuestion} onAnswer={vi.fn()} disabled={false} />
      );
      fireEvent.click(screen.getByTestId("option-other"));
      expect(screen.getByTestId("mic-button")).toBeInTheDocument();
    });
  });

  describe("disabled state", () => {
    it("does not call onAnswer when disabled", () => {
      const { onAnswer } = renderAsk(singleQuestion, { disabled: true });
      fireEvent.click(screen.getByTestId("option-Redis"));
      expect(onAnswer).not.toHaveBeenCalled();
    });

    it("disables all option buttons", () => {
      renderAsk(singleQuestion, { disabled: true });
      const redisBtn = screen.getByTestId("option-Redis");
      expect(redisBtn).toBeDisabled();
    });
  });

  describe("multiple questions", () => {
    it("renders all questions", () => {
      renderAsk(twoQuestions);
      expect(screen.getByText("Pick a cache?")).toBeInTheDocument();
      expect(screen.getByText("Pick a DB?")).toBeInTheDocument();
    });

    it("shows submit button for multiple questions even if single-select", () => {
      renderAsk(twoQuestions);
      expect(screen.getByTestId("submit-answer")).toBeInTheDocument();
    });

    it("submits answers for multiple questions", () => {
      const { onAnswer } = renderAsk(twoQuestions);
      fireEvent.click(screen.getByTestId("option-Redis"));
      fireEvent.click(screen.getByTestId("option-Postgres"));
      fireEvent.click(screen.getByTestId("submit-answer"));
      expect(onAnswer).toHaveBeenCalledWith(
        "t1",
        { "0": "Redis", "1": "Postgres" },
        "- Pick a cache?: Redis\n- Pick a DB?: Postgres",
      );
    });
  });

  describe("resolvedAnswer (history reload)", () => {
    it("highlights the matching option when resolvedAnswer matches a label", () => {
      renderAsk(singleQuestion, { resolvedAnswer: "Redis" });
      expect(screen.queryByTestId("option-other")).not.toBeInTheDocument();
      const redisBtn = screen.getByTestId("option-Redis");
      expect(redisBtn).toBeDisabled();
      expect(redisBtn.className).toContain("bg-(--color-accent-subtle)");
    });

    it("renders free-form text as 'Other' when it doesn't match any option", () => {
      renderAsk(singleQuestion, { resolvedAnswer: "MyCustomCache" });
      expect(screen.getByText("MyCustomCache")).toBeInTheDocument();
      expect(screen.queryByTestId("other-input")).not.toBeInTheDocument();
    });

    it("highlights an option whose label contains a comma without a space", () => {
      const rows: AskQuestionItem[] = [{ ...singleQuestion[0], options: [{ label: "1,000 rows", description: "" }] }];
      renderAsk(rows, { resolvedAnswer: "1,000 rows" });
      expect(screen.getByTestId("option-1,000 rows").className).toContain("color-accent-subtle");
      expect(screen.queryByText("1, 000 rows")).not.toBeInTheDocument();
    });

    it("does not call onAnswer when clicking an option after reload", () => {
      const { onAnswer } = renderAsk(singleQuestion, { resolvedAnswer: "Redis" });
      fireEvent.click(screen.getByTestId("option-In-memory"));
      expect(onAnswer).not.toHaveBeenCalled();
    });

    it("attributes each comma-separated answer to its matching question", () => {
      renderAsk(twoQuestions, { resolvedAnswer: "Redis, Postgres" });
      const redisBtn = screen.getByTestId("option-Redis");
      const postgresBtn = screen.getByTestId("option-Postgres");
      expect(redisBtn.className).toContain("bg-(--color-accent-subtle)");
      expect(postgresBtn.className).toContain("bg-(--color-accent-subtle)");
    });

    it("parses the bullet format so answers with embedded commas round-trip", () => {
      renderAsk(twoQuestions, { resolvedAnswer: "- Pick a cache?: Redis\n- Pick a DB?: Postgres, with citus" });
      expect(screen.getByTestId("option-Redis").className).toContain("bg-(--color-accent-subtle)");
      expect(screen.getByText("Postgres, with citus")).toBeInTheDocument();
    });

    it("keeps every line of a free-text answer", () => {
      renderAsk(twoQuestions, { resolvedAnswer: "- Pick a cache?: Redis\nWith persistence\n- Pick a DB?: Postgres" });
      expect(screen.getByText(/With persistence/)).toHaveTextContent("Redis With persistence");
      expect(screen.getByTestId("option-Postgres").className).toContain("color-accent-subtle");
    });

    it("keeps an answer to a question of two lines, and to a question asked twice", () => {
      const [cache, db] = twoQuestions;
      const questions = [{ ...cache, question: "Pick a cache.\nFor sessions?" }, { ...db, question: "Pick?" }, { ...db, question: "Pick?" }];
      renderAsk(questions, { resolvedAnswer: "- Pick a cache.\nFor sessions?: Redis\n- Pick?: one\n- Pick?: two" });
      expect(screen.getByTestId("option-Redis").className).toContain("color-accent-subtle");
      expect(screen.getByText("one")).toBeInTheDocument();
      expect(screen.getByText("two")).toBeInTheDocument();
    });

    it("ignores resolvedAnswer once the user submits via the UI (local state wins)", () => {
      const { onAnswer, rerender } = renderAsk(singleQuestion);
      fireEvent.click(screen.getByTestId("option-In-memory"));
      fireEvent.click(screen.getByTestId("submit-answer"));
      expect(onAnswer).toHaveBeenCalledWith("t1", { "0": "In-memory" }, "In-memory");
      rerender(
        <AskUserQuestion
          toolUseId="t1"
          questions={singleQuestion}
          onAnswer={onAnswer}
          disabled={false}
          resolvedAnswer="Redis"
        />
      );
      const inMemoryBtn = screen.getByTestId("option-In-memory");
      expect(inMemoryBtn.className).toContain("bg-(--color-accent-subtle)");
    });
  });
});

describe("AskUserQuestion — the answered lock is conditional on delivery", () => {
  it("stays answerable when the send never reaches the wire", () => {
    const onAnswer = vi.fn<AnswerFn>(() => false);
    renderAsk(singleQuestion, { onAnswer });
    fireEvent.click(screen.getByTestId("option-Redis"));
    fireEvent.click(screen.getByTestId("submit-answer"));
    expect(onAnswer).toHaveBeenCalledTimes(1);

    expect(screen.getByTestId("option-Redis")).toBeEnabled();
    fireEvent.click(screen.getByTestId("submit-answer"));
    expect(onAnswer).toHaveBeenCalledTimes(2);
  });

  it("locks once a retry is delivered", () => {
    const onAnswer = vi.fn<AnswerFn>();
    onAnswer.mockReturnValueOnce(false).mockReturnValueOnce(true);
    renderAsk(singleQuestion, { onAnswer });
    fireEvent.click(screen.getByTestId("option-Redis"));
    fireEvent.click(screen.getByTestId("submit-answer"));
    fireEvent.click(screen.getByTestId("submit-answer"));
    expect(onAnswer).toHaveBeenCalledTimes(2);

    expect(screen.queryByTestId("submit-answer")).not.toBeInTheDocument();
    expect(screen.getByTestId("option-Redis")).toBeDisabled();
  });
});

describe("AskUserQuestion — option text is selectable", () => {
  function selectTextIn(el: HTMLElement) {
    const range = document.createRange();
    range.selectNodeContents(el);
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(range);
  }

  afterEach(() => window.getSelection()?.removeAllRanges());

  it("marks the option and Other rows selectable", () => {
    renderAsk(singleQuestion);
    expect(screen.getByTestId("option-Redis")).toHaveClass("select-text");
    expect(screen.getByTestId("option-other")).toHaveClass("select-text");
  });

  it("does not pick the option when the click only ends a selection drag over the row", () => {
    renderAsk(singleQuestion);
    const redis = screen.getByTestId("option-Redis");
    selectTextIn(redis);
    fireEvent.click(redis);

    expect(redis.className).not.toContain("bg-(--color-accent-subtle)");
    expect(screen.getByTestId("submit-answer")).toBeDisabled();
  });

  it("does not toggle Other when the click only ends a selection drag over it", () => {
    renderAsk(singleQuestion);
    const other = screen.getByTestId("option-other");
    selectTextIn(other);
    fireEvent.click(other);

    expect(screen.queryByTestId("other-input")).not.toBeInTheDocument();
  });

  it("still picks on a plain click while text elsewhere is selected", () => {
    const { onAnswer } = renderAsk(singleQuestion);
    selectTextIn(screen.getByTestId("option-In-memory"));
    fireEvent.click(screen.getByTestId("option-Redis"));
    fireEvent.click(screen.getByTestId("submit-answer"));

    expect(onAnswer).toHaveBeenCalledWith("t1", { "0": "Redis" }, "Redis");
  });
});
