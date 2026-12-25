import { describe, it, expect, beforeEach } from "vitest";
import { useSessionStore } from "../../stores/session-store.js";
import { handleAgentEvent, CLIENT_CONTENT_CAP } from "./agent-event.js";
import { handlePermissionRequestCard } from "./permission-request-card.js";
import { parseContentForImages } from "../../components/ToolResult.js";
import type { HandlerContext } from "./types.js";
import type { WsAgentEvent, WsPermissionRequestCard } from "../../../server/shared/types.js";
import type { ChatMessage } from "../../components/MessageList.js";

const ctx: HandlerContext = {
  terminalRef: { current: null },
  queuedMessageStash: new Map(),
};

const assistantEvent = (text: string, toolUse: { id: string; name: string; input: Record<string, unknown> }[] = []): WsAgentEvent => ({
  type: "agent_event",
  event: {
    type: "agent_assistant",
    content: [
      ...(text ? [{ type: "text" as const, text }] : []),
      ...toolUse.map((t) => ({ type: "tool_use" as const, ...t })),
    ],
  },
} as unknown as WsAgentEvent);

beforeEach(() => {
  useSessionStore.setState({ messages: [], historyLoaded: true });
});

describe("handleAgentEvent — card carrier message is never a merge target (planning#114)", () => {
  it("does not drop permissionPrompt when a streaming agent_assistant follows the card", () => {
    const cardMsg: ChatMessage = {
      role: "assistant",
      text: "",
      streaming: true,
      permissionPrompt: { requestId: "p1" },
    } as unknown as ChatMessage;
    useSessionStore.setState({ messages: [cardMsg] });

    handleAgentEvent(ctx, assistantEvent("running the command", [{ id: "tu-1", name: "Bash", input: { command: "cd /workspace" } }]));

    const { messages } = useSessionStore.getState();
    const card = messages.find((m) => m.permissionPrompt?.requestId === "p1");
    expect(card).toBeTruthy();
    expect(card?.permissionPrompt?.requestId).toBe("p1");

    expect(messages.some((m) => m.text === "running the command")).toBe(true);
  });

  it("does not fold agent text into a streaming notice row", () => {
    const noticeMsg = {
      role: "assistant",
      text: "Claude2 reached your usage cutoff — continuing this session on Claude1.",
      streaming: true,
      notice: true,
      noticeLevel: "warn",
      noticeId: "failover-acct_c45d897b",
    } as unknown as ChatMessage;
    useSessionStore.setState({ messages: [noticeMsg] });

    handleAgentEvent(ctx, assistantEvent("I agree — 5b is the right one."));

    const { messages } = useSessionStore.getState();

    expect(messages).toHaveLength(2);
    expect(messages.some((m) => m.text.includes("Claude1.I agree"))).toBe(false);

    const notice = messages[0];
    expect(notice.notice).toBe(true);
    expect(notice.noticeLevel).toBe("warn");
    expect(notice.noticeId).toBe("failover-acct_c45d897b");
    expect(notice.text).toBe("Claude2 reached your usage cutoff — continuing this session on Claude1.");
    expect(notice.streaming).toBe(false);

    expect(messages[1].text).toBe("I agree — 5b is the right one.");
    expect(messages[1].notice).toBeUndefined();
  });

  it("does not fold a standalone tool call into a streaming notice row", () => {
    useSessionStore.setState({
      messages: [{
        role: "assistant",
        text: "Guarded mode is unavailable; running unguarded.",
        streaming: true,
        notice: true,
        noticeLevel: "warn",
      } as unknown as ChatMessage],
    });

    handleAgentEvent(ctx, assistantEvent("", [{ id: "tu-plan", name: "ExitPlanMode", input: {} }]));

    const { messages } = useSessionStore.getState();
    expect(messages).toHaveLength(2);
    expect(messages[0].notice).toBe(true);
    expect(messages[0].toolUse ?? []).toHaveLength(0);
    expect(messages[1].toolUse?.[0].name).toBe("ExitPlanMode");
  });

  it("still merges consecutive streaming assistant text on a normal (non-card) bubble", () => {
    useSessionStore.setState({ messages: [{ role: "assistant", text: "Hello", streaming: true } as ChatMessage] });
    handleAgentEvent(ctx, assistantEvent(" world"));
    const { messages } = useSessionStore.getState();
    expect(messages).toHaveLength(1);
    expect(messages[0].text).toBe("Hello world");
  });

  it("keeps a sub-agent's activity when a later call merges into its row", () => {
    const task = { type: "tool_use" as const, id: "task-1", name: "Task", input: {} };
    const nested = [{ kind: "assistant" as const, parentToolUseId: "task-1", text: "", toolUse: [] }];
    const row: ChatMessage = { role: "assistant", text: "", streaming: true, toolUse: [task], subagentEvents: nested };

    useSessionStore.setState({ messages: [row] });
    handleAgentEvent(ctx, assistantEvent("", [{ id: "task-2", name: "Task", input: {} }]));
    expect(useSessionStore.getState().messages).toMatchObject([{ toolUse: [{ id: "task-1" }, { id: "task-2" }], subagentEvents: nested }]);

    useSessionStore.setState({ messages: [{ ...row, toolResults: [{ toolUseId: "task-1", content: "report" }] }] });
    handleAgentEvent(ctx, assistantEvent("", [{ id: "plan", name: "ExitPlanMode", input: {} }]));
    expect(useSessionStore.getState().messages).toMatchObject([{ toolUse: [{ id: "task-1" }, { id: "plan" }], subagentEvents: nested }]);
  });
});

describe("the 1 MB client cap is fetchable, not a dead end (docs/244)", () => {
  const resultEvent = (content: string, opts: { id?: string; parent?: string } = {}): WsAgentEvent => ({
    type: "agent_event",
    event: {
      type: "agent_tool_result",
      ...(opts.parent ? { parentToolUseId: opts.parent } : {}),
      content: [{ type: "tool_result", tool_use_id: opts.id ?? "tu-big", content }],
    },
  } as unknown as WsAgentEvent);

  const line = "x".repeat(49);
  const overCap = Array.from({ length: 30_000 }, () => line).join("\n");

  beforeEach(() => {
    handleAgentEvent(ctx, assistantEvent("", [{ id: "tu-big", name: "Bash", input: { command: "ls" } }]));
  });

  const resultFor = (id: string) =>
    useSessionStore.getState().messages
      .flatMap((m) => m.toolResults ?? [])
      .find((r) => r.toolUseId === id);

  it("marks a capped ordinary body truncated and reports the TRUE line count", () => {

    const huge = overCap;
    expect(huge.length).toBeGreaterThan(CLIENT_CONTENT_CAP);

    handleAgentEvent(ctx, resultEvent(huge));

    const result = resultFor("tu-big");
    expect(result).toBeTruthy();
    expect(result!.truncated).toBe(true);
    expect(result!.totalLines).toBe(30_000);
    expect(result!.content.length).toBeLessThanOrEqual(CLIENT_CONTENT_CAP);
    expect(huge.startsWith(result!.content)).toBe(true);
  });

  it("leaves an under-cap body completely alone", () => {
    handleAgentEvent(ctx, resultEvent("small output"));

    const result = resultFor("tu-big");
    expect(result!.content).toBe("small output");
    expect(result!.truncated).toBeUndefined();
    expect(result!.totalLines).toBeUndefined();
  });

  it("does not clip mid-surrogate", () => {

    const huge = `${"a".repeat(CLIENT_CONTENT_CAP - 1)}😀${"b".repeat(100)}`;
    handleAgentEvent(ctx, resultEvent(huge));

    const content = resultFor("tu-big")!.content;
    const last = content.charCodeAt(content.length - 1);
    expect(last >= 0xd800 && last <= 0xdbff).toBe(false);
    expect(huge.startsWith(content)).toBe(true);
  });

  it("prefers the server's markers over the cap's when both are present", () => {
    const event = {
      type: "agent_event",
      event: {
        type: "agent_tool_result",
        content: [{
          type: "tool_result",
          tool_use_id: "tu-big",
          content: "head slice",
          shipit_truncated: true,
          shipit_total_lines: 4_242,
          shipit_total_bytes: 999_999,
        }],
      },
    } as unknown as WsAgentEvent;

    handleAgentEvent(ctx, event);

    const result = resultFor("tu-big")!;
    expect(result.truncated).toBe(true);
    expect(result.totalLines).toBe(4_242);
    expect(result.totalBytes).toBe(999_999);
  });
});

describe("what the cap must NOT do (docs/244 round-3)", () => {
  const line = "x".repeat(49);
  const overCap = Array.from({ length: 30_000 }, () => line).join("\n");

  const resultFor = (id: string) =>
    useSessionStore.getState().messages
      .flatMap((m) => [...(m.toolResults ?? []), ...(m.subagentEvents ?? []).flatMap((e) => e.kind === "tool_result" ? e.toolResults : [])])
      .find((r) => r.toolUseId === id);

  const resultEvent = (id: string, content: string, parent?: string): WsAgentEvent => ({
    type: "agent_event",
    event: {
      type: "agent_tool_result",
      ...(parent ? { parentToolUseId: parent } : {}),
      content: [{ type: "tool_result", tool_use_id: id, content }],
    },
  } as unknown as WsAgentEvent);

  for (const parentTool of ["Task", "Agent"]) {
    // docs/109-subagent-transparency reqs 7, 8: the full-report modal can fetch a top-level
    // report, so it is capped and marked.
    it(`caps a top-level ${parentTool} final report and marks it fetchable`, () => {
      handleAgentEvent(ctx, assistantEvent("", [{ id: "tu-task", name: parentTool, input: { prompt: "audit" } }]));
      handleAgentEvent(ctx, resultEvent("tu-task", overCap));

      const result = resultFor("tu-task")!;
      expect(result.content.length).toBeLessThanOrEqual(CLIENT_CONTENT_CAP);
      expect(result.truncated).toBe(true);
    });
  }

  it("never caps an AskUserQuestion answer, however big", () => {
    handleAgentEvent(ctx, assistantEvent("", [
      { id: "tu-ask", name: "AskUserQuestion", input: { questions: [{ question: "which?" }] } },
    ]));
    handleAgentEvent(ctx, resultEvent("tu-ask", overCap));

    const result = resultFor("tu-ask")!;
    expect(result.content).toBe(overCap);
    expect(result.truncated).toBeUndefined();
  });

  it("DOES cap a Skill result, which renders no report and is fetchable", () => {
    handleAgentEvent(ctx, assistantEvent("", [{ id: "tu-skill", name: "Skill", input: { command: "x" } }]));
    handleAgentEvent(ctx, resultEvent("tu-skill", overCap));

    const result = resultFor("tu-skill")!;
    expect(result.content.length).toBeLessThanOrEqual(CLIENT_CONTENT_CAP);
    expect(result.truncated).toBe(true);
  });

  it("caps a nested subagent result but does not advertise a fetch for it", () => {

    handleAgentEvent(ctx, assistantEvent("", [{ id: "tu-task", name: "Task", input: { prompt: "go" } }]));
    handleAgentEvent(ctx, resultEvent("tu-nested", overCap, "tu-task"));

    const result = resultFor("tu-nested")!;
    expect(result.content.length).toBeLessThanOrEqual(CLIENT_CONTENT_CAP);
    expect(result.truncated).toBeUndefined();
    expect(result.totalLines).toBeUndefined();
  });
});

describe("the cap never breaks an MCP content-block array (docs/244)", () => {
  // A nested screenshot reaches the cap inline, so check that the modal's parser can still read
  // it.
  const bigScreenshot = JSON.stringify([
    { type: "text", text: "### Result\n- [Screenshot of viewport](../tmp/.playwright-mcp/page.png)" },
    { type: "image", source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgo".concat("A".repeat(CLIENT_CONTENT_CAP + 400_000)) } },
  ]);

  const nestedScreenshot = (): WsAgentEvent => ({
    type: "agent_event",
    event: {
      type: "agent_tool_result",
      parentToolUseId: "outer",
      content: [{ type: "tool_result", tool_use_id: "shot", content: bigScreenshot }],
    },
  } as unknown as WsAgentEvent);

  const findResult = (id: string) =>
    useSessionStore.getState().messages
      .flatMap((m) => [...(m.toolResults ?? []), ...(m.subagentEvents ?? []).flatMap((e) => e.kind === "tool_result" ? e.toolResults : [])])
      .find((r) => r.toolUseId === id);

  const seedSubagentScreenshot = () => {
    handleAgentEvent(ctx, assistantEvent("", [{ id: "outer", name: "Task", input: { prompt: "check the UI" } }]));
    handleAgentEvent(ctx, {
      type: "agent_event",
      event: {
        type: "agent_assistant",
        parentToolUseId: "outer",
        content: [{ type: "tool_use", id: "shot", name: "mcp__playwright__browser_take_screenshot", input: { type: "png" } }],
      },
    } as unknown as WsAgentEvent);
    handleAgentEvent(ctx, nestedScreenshot());
  };

  it("keeps an over-cap screenshot renderable as an image", () => {
    expect(bigScreenshot.length).toBeGreaterThan(CLIENT_CONTENT_CAP);
    seedSubagentScreenshot();

    const parsed = parseContentForImages(findResult("shot")!.content);
    expect(parsed).toBeTruthy();
    expect(parsed!.images).toHaveLength(1);

    expect(parsed!.images[0].data).toContain("iVBORw0KGgo");
  });

  it("does not advertise a fetch when nothing was actually removed", () => {
    seedSubagentScreenshot();

    expect(findResult("shot")!.truncated).toBeUndefined();
  });

  it("still bounds the TEXT inside a block array", () => {
    const chatty = JSON.stringify([
      { type: "text", text: "y".repeat(CLIENT_CONTENT_CAP + 5_000) },
      { type: "image", source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgo" } },
    ]);
    handleAgentEvent(ctx, assistantEvent("", [{ id: "shot2", name: "mcp__playwright__browser_take_screenshot", input: {} }]));
    handleAgentEvent(ctx, {
      type: "agent_event",
      event: { type: "agent_tool_result", content: [{ type: "tool_result", tool_use_id: "shot2", content: chatty }] },
    } as unknown as WsAgentEvent);

    const result = findResult("shot2")!;
    const parsed = parseContentForImages(result.content);
    expect(parsed!.text.length).toBeLessThanOrEqual(CLIENT_CONTENT_CAP);
    expect(parsed!.images).toHaveLength(1);

    expect(result.truncated).toBe(true);
  });

  it("leaves a non-content-block JSON array on the raw cap", () => {
    const data = JSON.stringify(Array.from({ length: 40_000 }, (_, i) => ({ id: i, value: "z".repeat(40) })));
    expect(data.length).toBeGreaterThan(CLIENT_CONTENT_CAP);
    handleAgentEvent(ctx, assistantEvent("", [{ id: "tu-json", name: "Bash", input: { command: "cat data.json" } }]));
    handleAgentEvent(ctx, {
      type: "agent_event",
      event: { type: "agent_tool_result", content: [{ type: "tool_result", tool_use_id: "tu-json", content: data }] },
    } as unknown as WsAgentEvent);

    const result = findResult("tu-json")!;
    expect(result.content.length).toBeLessThanOrEqual(CLIENT_CONTENT_CAP);
    expect(result.truncated).toBe(true);
  });
});

describe("a subagent's subagent (docs/244 round-4)", () => {
  const line = "x".repeat(49);
  const overCap = Array.from({ length: 30_000 }, () => line).join("\n");

  const findResult = (id: string) =>
    useSessionStore.getState().messages
      .flatMap((m) => [...(m.toolResults ?? []), ...(m.subagentEvents ?? []).flatMap((e) => e.kind === "tool_result" ? e.toolResults : [])])
      .find((r) => r.toolUseId === id);

  // An inner Task's report ships whole: its row is not committed yet, so there is nothing to
  // fetch. Its `tool_use` lives in the parent's `subagentEvents`, not in `toolUse`.
  it("never caps an inner Task's final report", () => {

    handleAgentEvent(ctx, assistantEvent("", [{ id: "outer", name: "Task", input: { prompt: "audit" } }]));

    handleAgentEvent(ctx, {
      type: "agent_event",
      event: {
        type: "agent_assistant",
        parentToolUseId: "outer",
        content: [{ type: "tool_use", id: "inner", name: "Task", input: { prompt: "sub-audit" } }],
      },
    } as unknown as WsAgentEvent);

    handleAgentEvent(ctx, {
      type: "agent_event",
      event: {
        type: "agent_tool_result",
        parentToolUseId: "outer",
        content: [{ type: "tool_result", tool_use_id: "inner", content: overCap }],
      },
    } as unknown as WsAgentEvent);

    const result = findResult("inner")!;
    expect(result.content).toBe(overCap);
    expect(result.content.length).toBeGreaterThan(CLIENT_CONTENT_CAP);
    expect(result.truncated).toBeUndefined();
  });

  it("still caps an inner ordinary tool's result", () => {

    handleAgentEvent(ctx, assistantEvent("", [{ id: "outer", name: "Task", input: { prompt: "audit" } }]));
    handleAgentEvent(ctx, {
      type: "agent_event",
      event: {
        type: "agent_assistant",
        parentToolUseId: "outer",
        content: [{ type: "tool_use", id: "inner-bash", name: "Bash", input: { command: "ls" } }],
      },
    } as unknown as WsAgentEvent);
    handleAgentEvent(ctx, {
      type: "agent_event",
      event: {
        type: "agent_tool_result",
        parentToolUseId: "outer",
        content: [{ type: "tool_result", tool_use_id: "inner-bash", content: overCap }],
      },
    } as unknown as WsAgentEvent);

    const result = findResult("inner-bash")!;
    expect(result.content.length).toBeLessThanOrEqual(CLIENT_CONTENT_CAP);
    expect(result.truncated).toBeUndefined();
  });
});

describe("a tool result routes to the message that issued the call", () => {
  const resultEvent = (id: string, content: string): WsAgentEvent => ({
    type: "agent_event",
    event: {
      type: "agent_tool_result",
      content: [{ type: "tool_result", tool_use_id: id, content }],
    },
  } as unknown as WsAgentEvent);

  const pairedResult = (id: string) => {
    const messages = useSessionStore.getState().messages;
    const owner = messages.find((m) => m.toolUse?.some((t) => t.id === id));

    return owner?.toolResults?.find((r) => r.toolUseId === id);
  };

  it("pairs a gated tool with its result when a permission card lands in between", () => {
    handleAgentEvent(ctx, assistantEvent("Fixing the typo", [
      { id: "tu-sed", name: "Bash", input: { command: "sed -i 's/teh/the/' /workspace/src/a.ts" } },
    ]));
    handlePermissionRequestCard(ctx, {
      type: "permission_request_card",
      requestId: "req-1",
      toolName: "Bash",
      summary: "Bash: sed -i 's/teh/the/' /workspace/src/a.ts",
    } as unknown as WsPermissionRequestCard);
    handleAgentEvent(ctx, resultEvent("tu-sed", "done"));

    expect(pairedResult("tu-sed")?.content).toBe("done");

    const card = useSessionStore.getState().messages.find((m) => m.permissionPrompt?.requestId === "req-1");
    expect(card?.toolResults).toBeUndefined();
  });

  it("routes each result to its own caller when several messages are open", () => {

    useSessionStore.setState({
      messages: [
        { role: "assistant", text: "first", toolUse: [{ type: "tool_use", id: "tu-a", name: "Read", input: { file_path: "/a" } }] },
        { role: "assistant", text: "second", toolUse: [{ type: "tool_use", id: "tu-b", name: "Read", input: { file_path: "/b" } }], streaming: true },
      ] as unknown as ChatMessage[],
    });
    handleAgentEvent(ctx, {
      type: "agent_event",
      event: {
        type: "agent_tool_result",
        content: [
          { type: "tool_result", tool_use_id: "tu-a", content: "A" },
          { type: "tool_result", tool_use_id: "tu-b", content: "B" },
        ],
      },
    } as unknown as WsAgentEvent);

    expect(pairedResult("tu-a")?.content).toBe("A");
    expect(pairedResult("tu-b")?.content).toBe("B");
  });

  it("keeps attaching to the trailing assistant message when no caller is found", () => {
    handleAgentEvent(ctx, assistantEvent("thinking"));
    handleAgentEvent(ctx, resultEvent("tu-orphan", "orphan output"));

    const messages = useSessionStore.getState().messages;
    expect(messages[messages.length - 1].toolResults?.[0]).toMatchObject({
      toolUseId: "tu-orphan",
      content: "orphan output",
    });
  });

  it("skips a terminal card row when falling back", () => {
    handleAgentEvent(ctx, assistantEvent("thinking"));
    handlePermissionRequestCard(ctx, {
      type: "permission_request_card",
      requestId: "req-2",
      toolName: "Bash",
    } as unknown as WsPermissionRequestCard);
    handleAgentEvent(ctx, resultEvent("tu-orphan", "orphan output"));

    const messages = useSessionStore.getState().messages;
    const card = messages.find((m) => m.permissionPrompt?.requestId === "req-2");
    expect(card?.toolResults).toBeUndefined();
    expect(messages.find((m) => m.text === "thinking")?.toolResults?.[0]?.content).toBe("orphan output");
  });
});
