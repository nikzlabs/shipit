import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { render, screen, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { ToolUseItem, formatToolDuration, formatToolCallTime } from "./message-tools.js";
import { useSessionStore } from "../stores/session-store.js";
import type { ToolUseBlock } from "./MessageList.js";
import { highlightCode } from "../syntax-highlight.js";

afterEach(() => {
  cleanup();
});

function tool(name: string, input: Record<string, unknown>): ToolUseBlock {
  return { id: "t1", name, input } as ToolUseBlock;
}

describe("ToolUseItem apply_patch", () => {
  it("renders a diff block per changed file with line stats and kind verbs", () => {
    render(
      <ToolUseItem
        tool={tool("apply_patch", {
          files: ["/workspace/src/game/Game.js", "/workspace/src/new.js"],
          changes: [
            { path: "/workspace/src/game/Game.js", kind: "update", diff: "@@ -1 +1 @@\n-a\n+b" },
            { path: "/workspace/src/new.js", kind: "add", diff: "+x\n+y" },
          ],
        })}
        isLast={false}
        isStreaming={false}
        isQuestionDisabled
      />,
    );

    expect(screen.getByText("src/game/Game.js")).toBeInTheDocument();
    expect(screen.getByText("src/new.js")).toBeInTheDocument();

    expect(screen.getByLabelText("Edit")).toBeInTheDocument();
    expect(screen.getByLabelText("Write")).toBeInTheDocument();

    expect(screen.getByText("+1")).toBeInTheDocument();
    expect(screen.getByText("-1")).toBeInTheDocument();
    expect(screen.getByText("+2")).toBeInTheDocument();
    // Never the stringified-object artifact the bug produced.
    expect(screen.queryByText(/\[object Object\]/)).toBeNull();
  });

  it("opens the full diff on click", () => {
    render(
      <ToolUseItem
        tool={tool("apply_patch", {
          changes: [{ path: "/workspace/a.ts", kind: "update", diff: "@@ -1 +1 @@\n-old\n+new" }],
        })}
        isLast={false}
        isStreaming={false}
        isQuestionDisabled
      />,
    );
    fireEvent.click(screen.getByLabelText("Show diff"));
    expect(screen.getByText("+new")).toBeInTheDocument();
    expect(screen.getByText("-old")).toBeInTheDocument();
  });
});

describe("ToolUseItem inline tool icon", () => {
  it("renders the tool as a glyph + short verb, plus its argument", () => {
    render(
      <ToolUseItem
        tool={tool("Read", { file_path: "/workspace/src/foo.ts" })}
        isLast={false}
        isStreaming={false}
        isQuestionDisabled
      />,
    );

    expect(screen.getByText("Read")).toBeInTheDocument();

    expect(screen.getByText("src/foo.ts")).toBeInTheDocument();
  });

  it("shows no icon for shell/Bash — just the command, flush", () => {
    render(
      <ToolUseItem
        tool={tool("shell", { command: "ls -la" })}
        isLast={false}
        isStreaming={false}
        isQuestionDisabled
      />,
    );

    expect(screen.queryByText("shell")).toBeNull();
    expect(screen.getByText("ls -la")).toBeInTheDocument();
  });

  it("labels Code Mode's `execute` as Code with its code's first line (docs/341-code-mode-setting req 3)", () => {
    render(
      <ToolUseItem
        tool={tool("execute", { code: "\n  const r = await tools.probe.snap({});\nreturn r;" })}
        isLast={false}
        isStreaming={false}
        isQuestionDisabled
      />,
    );
    expect(screen.getByText("Code")).toBeInTheDocument();
    expect(screen.getByText("const r = await tools.probe.snap({});")).toBeInTheDocument();
  });

  it("falls back to text for tools without a mapped icon", () => {
    render(
      <ToolUseItem
        tool={tool("SomeUnknownTool", {})}
        isLast={false}
        isStreaming={false}
        isQuestionDisabled
      />,
    );
    expect(screen.getByText("SomeUnknownTool")).toBeInTheDocument();
  });
});

describe("ToolUseItem with malformed or structured input", () => {
  function line(name: string, input: Record<string, unknown>) {
    return render(<ToolUseItem tool={tool(name, input)} isLast={false} isStreaming={false} isQuestionDisabled />);
  }

  it.each(["command", "query", "pattern", "url"])("shows an object in `%s` as JSON", (key) => {
    line("mcp__es__search", { [key]: { match_all: {} } });
    expect(screen.getByText('{"match_all":{}}')).toBeInTheDocument();
  });

  it("draws a question card whose fields are objects or missing", () => {
    line("AskUserQuestion", {
      questions: [{ question: { text: "Which?" }, header: ["H"], options: [{ label: { id: 1 }, description: {} }, null] }, "x"],
    });
    expect(screen.getByText('{"text":"Which?"}')).toBeInTheDocument();
    expect(screen.getByText('{"id":1}')).toBeInTheDocument();
  });

  it("draws a call whose whole input is a number", () => {
    line("lookup", 5 as unknown as Record<string, unknown>);
    expect(screen.getByText("lookup")).toBeInTheDocument();
  });

  it("shortens a long object", () => {
    line("mcp__es__search", { query: { text: "x".repeat(500) } });
    expect(screen.getByText(/^\{"text":"x+$/).textContent).toHaveLength(80);
  });

  it.each([
    ["Write", { file_path: "/workspace/a.json", content: { a: 1 } }],
    ["Edit", { file_path: "/workspace/a.json", old_string: { a: 1 }, new_string: ["b"] }],
  ])("draws the file line of a %s whose text is not a string", (name, input) => {
    line(name, input);
    expect(screen.getByText("a.json")).toBeInTheDocument();
  });
});

describe("ToolUseItem output modal input", () => {
  it("shows the agent's input fields, not just the output", () => {
    render(
      <ToolUseItem
        tool={tool("Read", {
          file_path: "/workspace/src/foo.ts",
          offset: 10,
          limit: 50,
        })}
        result={{ toolUseId: "t1", content: "file content here" }}
        isLast={false}
        isStreaming={false}
        isQuestionDisabled
      />,
    );

    fireEvent.click(screen.getByLabelText("Show output"));

    expect(screen.getByText("file_path")).toBeInTheDocument();
    expect(screen.getByText("offset")).toBeInTheDocument();
    expect(screen.getByText("limit")).toBeInTheDocument();

    expect(screen.getByText("10")).toBeInTheDocument();
    expect(screen.getByText("50")).toBeInTheDocument();

    expect(screen.getAllByText("src/foo.ts").length).toBeGreaterThan(0);

    expect(screen.getByText("Output")).toBeInTheDocument();
  });

  it("shows the derived tool duration next to Output when present (docs/185)", () => {
    render(
      <ToolUseItem
        tool={tool("Bash", { command: "ls" })}
        result={{ toolUseId: "t1", content: "out", durationMs: 1234 }}
        isLast={false}
        isStreaming={false}
        isQuestionDisabled
      />,
    );
    fireEvent.click(screen.getByLabelText("Show output"));
    expect(screen.getByText("1.2 s")).toBeInTheDocument();
  });

  it("omits the duration when the result has none", () => {
    render(
      <ToolUseItem
        tool={tool("Bash", { command: "ls" })}
        result={{ toolUseId: "t1", content: "out" }}
        isLast={false}
        isStreaming={false}
        isQuestionDisabled
      />,
    );
    fireEvent.click(screen.getByLabelText("Show output"));
    expect(screen.queryByText(/\d+\s?(ms|s)$/)).not.toBeInTheDocument();
  });

  it("shows when the call happened in the dialog header", () => {
    const startedAt = new Date("2026-09-11T14:32:05Z").toISOString();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-11T15:00:00Z"));
    try {
      render(
        <ToolUseItem
          tool={{ ...tool("Bash", { command: "ls" }), startedAt }}
          result={{ toolUseId: "t1", content: "out" }}
          isLast={false}
          isStreaming={false}
          isQuestionDisabled
        />,
      );
      fireEvent.click(screen.getByLabelText("Show output"));
      expect(screen.getByTestId("tool-call-time")).toHaveTextContent(
        formatToolCallTime(startedAt, new Date("2026-09-11T15:00:00Z")),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("omits the time on a row persisted before the stamp existed", () => {
    render(
      <ToolUseItem
        tool={tool("Bash", { command: "ls" })}
        result={{ toolUseId: "t1", content: "out" }}
        isLast={false}
        isStreaming={false}
        isQuestionDisabled
      />,
    );
    fireEvent.click(screen.getByLabelText("Show output"));
    expect(screen.queryByTestId("tool-call-time")).not.toBeInTheDocument();
  });
});

describe("formatToolCallTime", () => {
  it("shows the time alone for a call made today", () => {
    const now = new Date("2026-09-11T15:00:00Z");
    const at = new Date("2026-09-11T14:32:05Z");
    expect(formatToolCallTime(at.toISOString(), now)).toBe(
      at.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" }),
    );
  });

  it("adds the date once the call is from another day", () => {
    const now = new Date("2026-09-11T15:00:00Z");
    const at = new Date("2026-09-08T14:32:05Z");
    const formatted = formatToolCallTime(at.toISOString(), now);
    expect(formatted).toContain(at.toLocaleDateString([], { month: "short", day: "numeric" }));
    expect(formatted).toContain(
      at.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" }),
    );
  });

  it("returns an empty string for an absent or unparseable stamp", () => {
    expect(formatToolCallTime(undefined)).toBe("");
    expect(formatToolCallTime("not a date")).toBe("");
  });
});

describe("ToolUseItem pending tool calls", () => {
  it("is clickable while pending and shows input + a running indicator (no result yet)", () => {
    render(
      <ToolUseItem
        tool={tool("Bash", { command: "sleep 5" })}

        isLast
        isStreaming
        isQuestionDisabled
      />,
    );

    fireEvent.click(screen.getByLabelText("Show input"));

    expect(screen.getByText("command")).toBeInTheDocument();

    expect(screen.getByText("Output")).toBeInTheDocument();
    expect(screen.getByText("Running…")).toBeInTheDocument();
  });

  it("updates the open dialog in place when the result arrives", () => {
    const t = tool("Bash", { command: "run-job" });
    const { rerender } = render(
      <ToolUseItem tool={t} isLast isStreaming isQuestionDisabled />,
    );

    fireEvent.click(screen.getByLabelText("Show input"));
    expect(screen.getByText("Running…")).toBeInTheDocument();

    rerender(
      <ToolUseItem
        tool={t}
        result={{ toolUseId: "t1", content: "job complete", durationMs: 1234 }}
        isLast={false}
        isStreaming={false}
        isQuestionDisabled
      />,
    );

    expect(screen.queryByText("Running…")).toBeNull();
    expect(screen.getByText("1.2 s")).toBeInTheDocument();
    expect(screen.getByText("job complete")).toBeInTheDocument();
  });
});

describe("formatToolDuration (docs/185)", () => {
  it("renders sub-second values in whole milliseconds", () => {
    expect(formatToolDuration(0)).toBe("0 ms");
    expect(formatToolDuration(450)).toBe("450 ms");
    expect(formatToolDuration(999)).toBe("999 ms");
  });
  it("renders under-10s values with one decimal", () => {
    expect(formatToolDuration(1234)).toBe("1.2 s");
    expect(formatToolDuration(9990)).toBe("10.0 s");
  });
  it("renders longer values as whole seconds", () => {
    expect(formatToolDuration(12000)).toBe("12 s");
    expect(formatToolDuration(65432)).toBe("65 s");
  });
  it("returns empty string for invalid input", () => {
    expect(formatToolDuration(-5)).toBe("");
    expect(formatToolDuration(NaN)).toBe("");
  });
});

/**
 * planning#298 — the tool-call modal is the only view that draws a tool's whole
 * input, so it is where the keys docs/244's projection removed come back.
 * Opening the modal is the click requirement 8 licenses a loading state for.
 *
 * The transcript line itself must be unchanged, which is the first test: the
 * server ships exactly the characters the line slices to, so a truncated
 * `command` and a whole one render identically above the fold.
 */
describe("ToolUseItem lazy tool input (docs/244)", () => {
  beforeEach(() => {
    useSessionStore.setState({ sessionId: "session-1" });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    useSessionStore.getState().reset();
  });

  function truncatedBash(): ToolUseBlock {
    return {
      ...tool("Bash", { command: "echo one" }),
      bodyTruncated: true,
      inputChars: { command: 4096, description: 900 },
    } as ToolUseBlock;
  }

  it("draws the transcript line from the shipped prefix, with no fetch", () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    render(
      <ToolUseItem
        tool={truncatedBash()}
        result={{ toolUseId: "t1", content: "out" }}
        isLast={false}
        isStreaming={false}
        isQuestionDisabled
      />,
    );

    expect(screen.getByText("echo one")).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("fetches the whole input when the modal opens and renders the recovered keys", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ input: { command: "echo one two three", description: "say hello" } }),
    });
    vi.stubGlobal("fetch", fetchMock);

    render(
      <ToolUseItem
        tool={truncatedBash()}
        result={{ toolUseId: "t1", content: "out" }}
        isLast={false}
        isStreaming={false}
        isQuestionDisabled
      />,
    );
    fireEvent.click(screen.getByLabelText("Show output"));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(fetchMock.mock.calls[0]![0]).toBe("/api/sessions/session-1/tool-inputs/t1");

    // because the fetch brought it back.
    await waitFor(() => expect(screen.getByText("description")).toBeInTheDocument());
    expect(screen.getByLabelText("Tool output")).toHaveTextContent("echo one two three");
  });

  it("keeps the fields it has and says more is coming, rather than blanking", async () => {
    vi.stubGlobal("fetch", vi.fn(() => new Promise(() => {})));

    render(
      <ToolUseItem
        tool={truncatedBash()}
        result={{ toolUseId: "t1", content: "out" }}
        isLast={false}
        isStreaming={false}
        isQuestionDisabled
      />,
    );
    fireEvent.click(screen.getByLabelText("Show output"));

    await waitFor(() => expect(screen.getByText("Loading input…")).toBeInTheDocument());

    expect(screen.getByLabelText("Tool output")).toHaveTextContent("echo one");
  });

  it("surfaces a failed fetch instead of silently showing a partial input", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status: 404 }));

    render(
      <ToolUseItem
        tool={truncatedBash()}
        result={{ toolUseId: "t1", content: "out" }}
        isLast={false}
        isStreaming={false}
        isQuestionDisabled
      />,
    );
    fireEvent.click(screen.getByLabelText("Show output"));

    await waitFor(() => expect(screen.getByLabelText("Tool output")).toHaveTextContent("load the full input"));
  });

  it("does not fetch for an input that arrived whole", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    render(
      <ToolUseItem
        tool={tool("Bash", { command: "ls" })}
        result={{ toolUseId: "t1", content: "out" }}
        isLast={false}
        isStreaming={false}
        isQuestionDisabled
      />,
    );
    fireEvent.click(screen.getByLabelText("Show output"));

    await waitFor(() => expect(screen.getByText("command")).toBeInTheDocument());
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("ToolUseItem read-output highlighting", () => {

  function asRendered(html: string | null): string | null {
    if (html === null) return null;
    const el = document.createElement("code");
    el.innerHTML = html;
    return el.innerHTML;
  }

  const content = '{"a": 1, "b": [2, 3]}';

  it("highlights a Read result as the language of the file_path it was given", () => {
    render(
      <ToolUseItem
        tool={tool("Read", { file_path: "/workspace/config.py" })}
        result={{ toolUseId: "t1", content }}
        isLast={false}
        isStreaming={false}
        isQuestionDisabled
      />,
    );
    fireEvent.click(screen.getByLabelText("Show output"));

    const code = screen.getByLabelText("Tool output").querySelector("code.hljs");
    expect(code?.innerHTML).toBe(asRendered(highlightCode(content, "python")));
    expect(code?.innerHTML).not.toBe(asRendered(highlightCode(content, null)));
  });

  it("falls back to auto-detection when the tool input names no file", () => {
    render(
      <ToolUseItem
        tool={tool("Read", {})}
        result={{ toolUseId: "t1", content }}
        isLast={false}
        isStreaming={false}
        isQuestionDisabled
      />,
    );
    fireEvent.click(screen.getByLabelText("Show output"));

    const code = screen.getByLabelText("Tool output").querySelector("code.hljs");
    expect(code?.innerHTML).toBe(asRendered(highlightCode(content, null)));
  });
});
