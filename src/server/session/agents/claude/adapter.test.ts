import { describe, it, expect, vi } from "vitest";
import { EventEmitter } from "node:events";
import { ClaudeAdapter, indicatesTurnActivity, mapCliMcpStatus } from "./adapter.js";
import { StreamingClaudeProcess, type ClaudeProcess } from "./process.js";
import type { ClaudeEvent } from "../../../shared/types.js";
import type { McpServerStatus } from "../../../shared/types/mcp-types.js";
import type { AgentRunParams } from "../agent-process.js";

class FakeInnerProcess extends EventEmitter {
  runCalled = false;
  killed = false;
  stdinData: string[] = [];

  run(opts: Record<string, unknown>) {
    this.runCalled = true;
    this.lastRunOpts = opts;
  }
  lastRunOpts: Record<string, unknown> = {};

  writeStdin(data: string) {
    this.stdinData.push(data);
  }

  kill() {
    this.killed = true;
  }
}

describe("ClaudeAdapter", () => {
  it("has agentId 'claude'", () => {
    const inner = new FakeInnerProcess();
    const adapter = new ClaudeAdapter(inner as any);
    expect(adapter.agentId).toBe("claude");
  });

  it("reports Claude capabilities", () => {
    const inner = new FakeInnerProcess();
    const adapter = new ClaudeAdapter(inner as any);
    expect(adapter.capabilities.supportsResume).toBe(true);
    expect(adapter.capabilities.supportsImages).toBe(true);
    expect(adapter.capabilities.supportsSystemPrompt).toBe(true);
    expect(adapter.capabilities.supportsPermissionModes).toBe(true);
    expect(adapter.capabilities.supportedPermissionModes).toContain("auto");
    expect(adapter.capabilities.supportedPermissionModes).toContain("plan");
    expect(adapter.capabilities.supportedPermissionModes).toContain("guarded");
    expect(adapter.capabilities.toolNames).toContain("Write");
    expect(adapter.capabilities.toolNames).toContain("Bash");
    expect(adapter.capabilities.supportsReview).toBe(true);
    expect(adapter.capabilities.toolNames).toContain("Agent");
  });

  it("starts Code Mode through the settings file, and never for tools-off work (docs/341-code-mode-setting)", () => {
    const inner = new FakeInnerProcess();
    const adapter = new ClaudeAdapter(inner as unknown as ClaudeProcess);
    const settingsPath = "/etc/shipit/managed-settings.json";
    const pathFor = (params: Partial<AgentRunParams>): unknown => {
      adapter.run({ prompt: "p", cwd: "/workspace", settingsPath, ...params } as AgentRunParams);
      return inner.lastRunOpts.settingsPath;
    };

    expect(pathFor({ codeMode: true })).toBe("/etc/shipit/managed-settings-code-mode.json");
    expect(pathFor({ codeMode: false })).toBe(settingsPath);
    expect(pathFor({})).toBe(settingsPath);
    expect(pathFor({ codeMode: true, toolsOff: true })).toBe(settingsPath);
  });

  it("docs/303 — forwards sessionStatusCard from the run params to the CLI process", () => {
    const inner = new FakeInnerProcess();
    const adapter = new ClaudeAdapter(inner as unknown as ClaudeProcess);

    adapter.run({ prompt: "p", cwd: "/workspace", sessionStatusCard: true } as AgentRunParams);
    expect(inner.lastRunOpts.sessionStatusCard).toBe(true);

    adapter.run({ prompt: "p", cwd: "/workspace" } as AgentRunParams);
    expect(inner.lastRunOpts.sessionStatusCard).toBeUndefined();
  });

  it("maps system event to agent_init", () => {
    const inner = new FakeInnerProcess();
    const adapter = new ClaudeAdapter(inner as any);

    const events: unknown[] = [];
    adapter.on("event", (e) => events.push(e));

    inner.emit("event", {
      type: "system",
      subtype: "init",
      session_id: "sess-123",
      model: "claude-sonnet-4-20250514",
      tools: ["Write", "Read"],
    } satisfies ClaudeEvent);

    expect(events).toHaveLength(1);
    expect(events[0]).toEqual({
      type: "agent_init",
      agentId: "claude",
      sessionId: "sess-123",
      model: "claude-sonnet-4-20250514",
      tools: ["Write", "Read"],
    });
  });

  it("reports the selected catalogue id, not the [1m] the spawn appended", () => {
    const inner = new FakeInnerProcess();
    const adapter = new ClaudeAdapter(inner as any);

    const events: unknown[] = [];
    adapter.on("event", (e) => events.push(e));
    adapter.run({ prompt: "hi", cwd: "/tmp", model: "claude-fable-5-1" } as AgentRunParams);

    inner.emit("event", {
      type: "system",
      subtype: "init",
      session_id: "sess-fable",
      model: "claude-fable-5-1[1m]",
    } satisfies ClaudeEvent);

    expect((events[0] as any).model).toBe("claude-fable-5-1");
  });

  it("keeps [1m] when it is the selected catalogue id itself", () => {
    const subInner = new FakeInnerProcess();
    const subAdapter = new ClaudeAdapter(subInner as any);
    const subEvents: unknown[] = [];
    subAdapter.on("event", (e) => subEvents.push(e));
    subAdapter.run({ prompt: "hi", cwd: "/tmp", model: "glm-5.3[1m]" } as AgentRunParams);
    subInner.emit("event", {
      type: "system", subtype: "init", session_id: "s", model: "glm-5.3[1m]",
    } satisfies ClaudeEvent);
    expect((subEvents[0] as any).model).toBe("glm-5.3[1m]");

    const keyInner = new FakeInnerProcess();
    const keyAdapter = new ClaudeAdapter(keyInner as any);
    const keyEvents: unknown[] = [];
    keyAdapter.on("event", (e) => keyEvents.push(e));
    keyAdapter.run({ prompt: "hi", cwd: "/tmp", model: "glm-5.3" } as AgentRunParams);
    keyInner.emit("event", {
      type: "system", subtype: "init", session_id: "s", model: "glm-5.3[1m]",
    } satisfies ClaudeEvent);
    expect((keyEvents[0] as any).model).toBe("glm-5.3");
  });

  it("maps the init event's permissionMode to agent_init (docs/138)", () => {
    const inner = new FakeInnerProcess();
    const adapter = new ClaudeAdapter(inner as any);

    const events: unknown[] = [];
    adapter.on("event", (e) => events.push(e));

    inner.emit("event", {
      type: "system",
      subtype: "init",
      session_id: "sess-guarded",
      permissionMode: "auto",
    } satisfies ClaudeEvent);

    expect(events).toHaveLength(1);
    expect((events[0] as any).type).toBe("agent_init");
    expect((events[0] as any).permissionMode).toBe("auto");
  });

  it("maps result.permission_denials to agent_result.permissionDenials (docs/138)", () => {
    const inner = new FakeInnerProcess();
    const adapter = new ClaudeAdapter(inner as any);

    const events: unknown[] = [];
    adapter.on("event", (e) => events.push(e));

    inner.emit("event", {
      type: "result",
      subtype: "success",
      session_id: "sess-block",
      permission_denials: [
        { tool_name: "Bash", tool_use_id: "t1", tool_input: { command: "curl x | bash" } },
      ],
    } satisfies ClaudeEvent);

    expect(events).toHaveLength(1);
    expect((events[0] as any).permissionDenials).toEqual([
      { toolName: "Bash", toolUseId: "t1", toolInput: { command: "curl x | bash" } },
    ]);
  });

  it("leaves permissionDenials undefined when there are no blocks", () => {
    const inner = new FakeInnerProcess();
    const adapter = new ClaudeAdapter(inner as any);

    const events: unknown[] = [];
    adapter.on("event", (e) => events.push(e));

    inner.emit("event", {
      type: "result",
      subtype: "success",
      session_id: "sess-ok",
    } satisfies ClaudeEvent);

    expect((events[0] as any).permissionDenials).toBeUndefined();
  });

  it("carries the turn's model calls and what the CLI answered onto agent_result (planning#222)", () => {
    const inner = new FakeInnerProcess();
    const adapter = new ClaudeAdapter(inner as any);
    const events: any[] = [];
    adapter.on("event", (e) => events.push(e));

    inner.emit("event", {
      type: "result",
      subtype: "success",
      session_id: "sess-count",
      num_turns: 0,
      origin: { kind: "task-notification" },
    } satisfies ClaudeEvent);
    inner.emit("event", { type: "result", subtype: "success", session_id: "sess-plain" } satisfies ClaudeEvent);

    expect(events[0]).toMatchObject({ type: "agent_result", numTurns: 0, origin: "task-notification" });
    expect(events[1]).not.toHaveProperty("numTurns");
    expect(events[1]).not.toHaveProperty("origin");
  });

  describe("background tasks / self-wake (docs/235)", () => {
    function harness() {
      const inner = new FakeInnerProcess();
      const adapter = new ClaudeAdapter(inner as any);
      const events: any[] = [];
      adapter.on("event", (e) => events.push(e));
      return { inner, events };
    }

    it("maps background_tasks_changed to the normalized task list", () => {
      const { inner, events } = harness();

      inner.emit("event", {
        type: "system",
        subtype: "background_tasks_changed",
        tasks: [
          { task_id: "bqmczrwsu", task_type: "local_bash", description: "npm test" },
          { task_id: "other" },
        ],
      } as ClaudeEvent);

      expect(events).toEqual([{
        type: "agent_background_tasks",
        tasks: [
          { id: "bqmczrwsu", type: "local_bash", description: "npm test" },
          { id: "other", type: undefined, description: undefined },
        ],
      }]);
    });

    it("maps an empty task list to an explicit drained signal", () => {
      const { inner, events } = harness();
      inner.emit("event", { type: "system", subtype: "background_tasks_changed", tasks: [] } as ClaudeEvent);
      expect(events).toEqual([{ type: "agent_background_tasks", tasks: [] }]);
    });

    it("tolerates a background_tasks_changed with no tasks field", () => {
      const { inner, events } = harness();
      inner.emit("event", { type: "system", subtype: "background_tasks_changed" } as ClaudeEvent);
      expect(events).toEqual([{ type: "agent_background_tasks", tasks: [] }]);
    });

    it("maps task_notification to agent_self_wake", () => {
      const { inner, events } = harness();

      inner.emit("event", {
        type: "system",
        subtype: "task_notification",
        task_id: "bqmczrwsu",
        status: "completed",
        summary: 'Background command "npm test" completed (exit code 0)',
        output_file: "/tmp/claude-1000/x/tasks/bqmczrwsu.output",
      } as ClaudeEvent);

      expect(events).toEqual([{
        type: "agent_self_wake",
        taskId: "bqmczrwsu",
        status: "completed",
        summary: 'Background command "npm test" completed (exit code 0)',
      }]);
    });

    it("carries the tool_use_id and usage a backgrounded subagent reports", () => {
      const { inner, events } = harness();

      inner.emit("event", {
        type: "system",
        subtype: "task_notification",
        task_id: "af0615944a51b4583",
        tool_use_id: "toolu_013fUMwLfWGNwaaqVsj8ojXF",
        status: "completed",
        summary: "## Probe report\n\nThe number seven holds profound significance.",
        output_file: "/tmp/claude-1000/x/tasks/af0615944a51b4583.output",
        usage: { total_tokens: 10408, tool_uses: 0, duration_ms: 2757 },
      } as ClaudeEvent);

      expect(events).toEqual([{
        type: "agent_self_wake",
        taskId: "af0615944a51b4583",
        toolUseId: "toolu_013fUMwLfWGNwaaqVsj8ojXF",
        status: "completed",
        summary: "## Probe report\n\nThe number seven holds profound significance.",
        usage: { totalTokens: 10408, toolUses: 0, durationMs: 2757 },
      }]);
    });

    it("drops task_started / task_updated as redundant per-task deltas", () => {
      const { inner, events } = harness();
      inner.emit("event", { type: "system", subtype: "task_started", task_id: "a" } as ClaudeEvent);
      inner.emit("event", {
        type: "system",
        subtype: "task_updated",
        task_id: "a",
        patch: { status: "completed" },
      } as ClaudeEvent);
      expect(events).toHaveLength(0);
    });

    it("drops thinking_tokens / task_progress as named cases, not unknown subtypes", () => {
      // CLI 2.1.224 capture, 2026-08-17.
      const { inner, events } = harness();
      inner.emit("event", {
        type: "system",
        subtype: "thinking_tokens",
        estimated_tokens: 39,
        estimated_tokens_delta: 34,
        uuid: "69794849-f59d-49aa-bd2f-4d23e5fbf3b1",
        session_id: "a80a2232-3941-46f5-9d9e-52440c0af284",
      } as ClaudeEvent);
      inner.emit("event", {
        type: "system",
        subtype: "task_progress",
        task_id: "a6886dc757aeebf72",
        tool_use_id: "toolu_016wHK8xXsiLixyUwqntzLvZ",
        description: "Running Count the number of files in the current directory",
        subagent_type: "general-purpose",
        usage: { total_tokens: 11373, tool_uses: 1, duration_ms: 3612 },
        last_tool_name: "Bash",
      } as ClaudeEvent);
      expect(events).toHaveLength(0);
    });
  });

  // CLI 2.1.284 capture, 2026-10-11: a conversation resumed after its previous process
  // exited with a background job outstanding (docs/235-agent-self-wake-liveness §8).
  describe("a task notice left by the previous process", () => {
    const staleNotice = {
      type: "system",
      subtype: "task_notification",
      task_id: "b4tuj7e58",
      tool_use_id: "toolu_013ryduPBgJjhL7FRcMLAoMQ",
      status: "stopped",
      output_file: "",
      summary: "Background shell command didn't finish before the previous session ended",
    } as ClaudeEvent;
    const init = { type: "system", subtype: "init", session_id: "sess-1" } as ClaudeEvent;
    const noticeResult = {
      type: "result",
      subtype: "success",
      is_error: false,
      num_turns: 0,
      stop_reason: null,
      session_id: "sess-1",
      origin: { kind: "task-notification" },
      result: "",
    } as ClaudeEvent;
    const promptReplay = {
      type: "user",
      isReplay: true,
      message: { role: "user", content: [{ type: "text", text: "the prompt" }] },
    } as unknown as ClaudeEvent;
    const answer = {
      type: "assistant",
      message: { content: [{ type: "text", text: "the answer" }] },
    } as ClaudeEvent;
    const promptResult = {
      type: "result",
      subtype: "success",
      is_error: false,
      num_turns: 1,
      session_id: "sess-1",
      result: "the answer",
    } as ClaudeEvent;

    function spawned() {
      const inner = new FakeInnerProcess();
      const adapter = new ClaudeAdapter(inner as unknown as ClaudeProcess);
      const types: string[] = [];
      adapter.on("event", (e) => types.push(e.type));
      adapter.run({ prompt: "the prompt", cwd: "/workspace", sessionId: "sess-1" } as AgentRunParams);
      return { inner, adapter, types };
    }

    it("does not report the notice's zero-turn result as the end of the spawn prompt's turn", async () => {
      const { inner, adapter, types } = spawned();

      for (const raw of [staleNotice, init, noticeResult, init]) inner.emit("event", raw);

      expect(types).toEqual(["agent_self_wake", "agent_init", "agent_init"]);
      // The prompt's turn has not ended, so a goal command must still wait for it.
      await expect(adapter.goalCommand("sess-1", { action: "get" })).rejects.toThrow(/between turns/);

      for (const raw of [promptReplay, answer, promptResult]) inner.emit("event", raw);
      expect(types.filter((t) => t === "agent_result")).toHaveLength(1);
      expect(types.slice(3)).toEqual(["agent_user_replay", "agent_assistant", "agent_result"]);
    });

    it("drops one result for each notice the previous process left", () => {
      const { inner, types } = spawned();

      for (const raw of [staleNotice, init, noticeResult, staleNotice, init, noticeResult, init, answer, promptResult]) {
        inner.emit("event", raw);
      }

      expect(types.filter((t) => t === "agent_result")).toHaveLength(1);
    });

    // A wake on an idle session marks it busy in every layer above, and only a result clears that.
    it("still reports a notice's zero-turn result once the spawn prompt's turn has begun", () => {
      const { inner, types } = spawned();

      for (const raw of [init, answer, promptResult, staleNotice, init, noticeResult]) inner.emit("event", raw);

      expect(types.filter((t) => t === "agent_result")).toHaveLength(2);
      expect(types.at(-1)).toBe("agent_result");
    });

    it("still reports a zero-turn result that is not a notice's, and a notice's result that failed", () => {
      const { inner, types } = spawned();

      const { origin: _origin, ...commandResult } = noticeResult as ClaudeEvent & { origin?: unknown };
      inner.emit("event", commandResult as ClaudeEvent);
      expect(types).toEqual(["agent_result"]);

      const failed = spawned();
      failed.inner.emit("event", { ...noticeResult, is_error: true, result: "Invalid API key" } as ClaudeEvent);
      expect(failed.types).toEqual(["agent_result"]);
    });
  });

  describe("compaction (docs/178)", () => {
    it("maps system/status status:'compacting' to agent_compaction_started", () => {
      const inner = new FakeInnerProcess();
      const adapter = new ClaudeAdapter(inner as any);
      const events: any[] = [];
      adapter.on("event", (e) => events.push(e));

      inner.emit("event", {
        type: "system",
        subtype: "status",
        status: "compacting",
      } as ClaudeEvent);

      expect(events).toHaveLength(1);
      expect(events[0]).toEqual({ type: "agent_compaction_started", trigger: "auto" });
    });

    it("ignores non-compacting system/status events (e.g. the docs/138 'default' noise)", () => {
      const inner = new FakeInnerProcess();
      const adapter = new ClaudeAdapter(inner as any);
      const events: any[] = [];
      adapter.on("event", (e) => events.push(e));

      inner.emit("event", {
        type: "system",
        subtype: "status",
        status: "default",
      } as ClaudeEvent);

      expect(events).toHaveLength(0);
    });

    it("maps system/compact_boundary to agent_compacted with metadata", () => {
      const inner = new FakeInnerProcess();
      const adapter = new ClaudeAdapter(inner as any);
      const events: any[] = [];
      adapter.on("event", (e) => events.push(e));

      inner.emit("event", {
        type: "system",
        subtype: "compact_boundary",
        compact_metadata: {
          trigger: "manual",
          pre_tokens: 180_000,
          post_tokens: 42_000,
          duration_ms: 3200,
        },
      } as ClaudeEvent);

      expect(events).toHaveLength(1);
      expect(events[0]).toEqual({
        type: "agent_compacted",
        trigger: "manual",
        preTokens: 180_000,
        postTokens: 42_000,
        durationMs: 3200,
      });
    });

    it("maps a compact_boundary with no metadata to a bare agent_compacted", () => {
      const inner = new FakeInnerProcess();
      const adapter = new ClaudeAdapter(inner as any);
      const events: any[] = [];
      adapter.on("event", (e) => events.push(e));

      inner.emit("event", { type: "system", subtype: "compact_boundary" } as ClaudeEvent);

      expect(events).toEqual([{ type: "agent_compacted" }]);
    });

    it("compact() injects /compact on the streaming inner", async () => {
      const { StreamingClaudeProcess } = await import("./process.js");
      const sent: string[] = [];
      class FakeStreaming extends StreamingClaudeProcess {
        override sendUserMessage(text: string): void {
          sent.push(text);
        }
      }
      const inner = new FakeStreaming();
      const adapter = new ClaudeAdapter(inner as never);

      adapter.compact();
      expect(sent).toEqual(["/compact"]);
    });

    it("compact(instructions) appends custom args to the slash command (docs/178 §4)", async () => {
      const { StreamingClaudeProcess } = await import("./process.js");
      const sent: string[] = [];
      class FakeStreaming extends StreamingClaudeProcess {
        override sendUserMessage(text: string): void {
          sent.push(text);
        }
      }
      const inner = new FakeStreaming();
      const adapter = new ClaudeAdapter(inner as never);

      adapter.compact("keep the API notes");
      expect(sent).toEqual(["/compact keep the API notes"]);
    });

    it("compact() is a no-op on a non-streaming inner (orchestrator spawns a turn instead)", () => {
      const inner = new FakeInnerProcess();
      const adapter = new ClaudeAdapter(inner as any);
      adapter.compact();
      expect(inner.stdinData).toEqual([]);
    });

    it("advertises supportsCompaction", () => {
      const inner = new FakeInnerProcess();
      const adapter = new ClaudeAdapter(inner as any);
      expect(adapter.capabilities.supportsCompaction).toBe(true);
    });
  });

  it("maps assistant event to agent_assistant", () => {
    const inner = new FakeInnerProcess();
    const adapter = new ClaudeAdapter(inner as any);

    const events: unknown[] = [];
    adapter.on("event", (e) => events.push(e));

    inner.emit("event", {
      type: "assistant",
      message: {
        content: [
          { type: "text", text: "Hello" },
          { type: "tool_use", id: "t1", name: "Write", input: { file_path: "a.ts" } },
        ],
      },
    } satisfies ClaudeEvent);

    expect(events).toHaveLength(1);
    expect(events[0]).toEqual({
      type: "agent_assistant",
      content: [
        { type: "text", text: "Hello" },
        { type: "tool_use", id: "t1", name: "Write", input: { file_path: "a.ts" } },
      ],
    });
  });

  it("marks the CLI's own error text, so it is not taken as an answer (docs/007)", () => {
    const inner = new FakeInnerProcess();
    const adapter = new ClaudeAdapter(inner as any);
    const events: unknown[] = [];
    adapter.on("event", (e) => events.push(e));

    inner.emit("event", {
      type: "assistant",
      message: { content: [{ type: "text", text: "API Error: 500" }] },
      is_api_error_message: true,
    } satisfies ClaudeEvent);

    expect(events[0]).toMatchObject({ type: "agent_assistant", synthetic: true });
  });

  it("passes on the CLI's id of each message, so a rewind can fork at it (docs/007 req 5)", () => {
    const inner = new FakeInnerProcess();
    const adapter = new ClaudeAdapter(inner as any);
    const events: unknown[] = [];
    adapter.on("event", (e) => events.push(e));

    inner.emit("event", { type: "assistant", message: { content: [{ type: "text", text: "Hi" }] }, uuid: "a-1" } satisfies ClaudeEvent);
    inner.emit("event", { type: "user", message: { content: [] }, uuid: "r-1" } satisfies ClaudeEvent);
    inner.emit("event", {
      type: "user", message: { content: [{ type: "text", text: "next" }] }, isReplay: true, uuid: "u-1",
    } satisfies ClaudeEvent);

    expect(events).toEqual([
      expect.objectContaining({ type: "agent_assistant", messageId: "a-1" }),
      expect.objectContaining({ type: "agent_tool_result", messageId: "r-1" }),
      { type: "agent_user_replay", text: "next", messageId: "u-1" },
    ]);
  });

  it("maps user event to agent_tool_result", () => {
    const inner = new FakeInnerProcess();
    const adapter = new ClaudeAdapter(inner as any);

    const events: unknown[] = [];
    adapter.on("event", (e) => events.push(e));

    const content = [{ type: "tool_result", tool_use_id: "t1", content: "ok" }];
    inner.emit("event", {
      type: "user",
      message: { content },
    } satisfies ClaudeEvent);

    expect(events).toHaveLength(1);
    expect(events[0]).toEqual({
      type: "agent_tool_result",
      content,
    });
  });

  it("maps a replayed user message (isReplay) to agent_user_replay (docs/140)", () => {
    const inner = new FakeInnerProcess();
    const adapter = new ClaudeAdapter(inner as any);

    const events: unknown[] = [];
    adapter.on("event", (e) => events.push(e));

    inner.emit("event", {
      type: "user",
      message: { content: [{ type: "text", text: "fix the typo too" }] },
      isReplay: true,
    } satisfies ClaudeEvent);

    expect(events).toHaveLength(1);
    expect(events[0]).toEqual({ type: "agent_user_replay", text: "fix the typo too" });
  });

  it("joins multiple text blocks in a replayed user message", () => {
    const inner = new FakeInnerProcess();
    const adapter = new ClaudeAdapter(inner as any);

    const events: unknown[] = [];
    adapter.on("event", (e) => events.push(e));

    inner.emit("event", {
      type: "user",
      message: { content: [{ type: "text", text: "part-a " }, { type: "text", text: "part-b" }] },
      isReplay: true,
    } satisfies ClaudeEvent);

    expect(events[0]).toEqual({ type: "agent_user_replay", text: "part-a part-b" });
  });

  it("maps result event to agent_result with cost and tokens", () => {
    const inner = new FakeInnerProcess();
    const adapter = new ClaudeAdapter(inner as any);

    const events: unknown[] = [];
    adapter.on("event", (e) => events.push(e));

    inner.emit("event", {
      type: "result",
      subtype: "success",
      session_id: "sess-123",
      total_cost_usd: 0.05,
      duration_ms: 1200,
      usage: {
        input_tokens: 100,
        output_tokens: 50,
        cache_read_input_tokens: 10,
        cache_creation_input_tokens: 5,
      },
    } satisfies ClaudeEvent);

    expect(events).toHaveLength(1);
    expect(events[0]).toEqual({
      type: "agent_result",
      status: "success",
      sessionId: "sess-123",
      cost: { totalUsd: 0.05 },
      tokens: { input: 100, output: 50, cacheRead: 10, cacheWrite: 5 },
      contextTokens: undefined,
      contextWindow: undefined,
      durationMs: 1200,
      error: undefined,
    });
  });

  it("extracts per-turn context from the last iteration, not the sum", () => {
    const inner = new FakeInnerProcess();
    const adapter = new ClaudeAdapter(inner as any);
    const events: unknown[] = [];
    adapter.on("event", (e) => events.push(e));

    inner.emit("event", {
      type: "result",
      subtype: "success",
      session_id: "sess-multi",
      total_cost_usd: 0.10,
      duration_ms: 5000,
      usage: {
        input_tokens: 30,
        output_tokens: 600,
        cache_read_input_tokens: 270_000,
        cache_creation_input_tokens: 30_000,
        iterations: [
          { input_tokens: 10, cache_read_input_tokens: 80_000, cache_creation_input_tokens: 10_000 },
          { input_tokens: 10, cache_read_input_tokens: 90_000, cache_creation_input_tokens: 10_000 },
          { input_tokens: 10, cache_read_input_tokens: 100_000, cache_creation_input_tokens: 10_000 },
        ],
      },
      modelUsage: {
        "claude-opus-4-7": {
          inputTokens: 30,
          outputTokens: 600,
          costUSD: 0.10,
          contextWindow: 1_000_000,
        },
      },
    } satisfies ClaudeEvent);

    expect(events).toHaveLength(1);
    expect((events[0] as any).contextTokens).toBe(110_010);
    expect((events[0] as any).contextWindow).toBe(1_000_000);
    expect((events[0] as any).tokens).toEqual({
      input: 30,
      output: 600,
      cacheRead: 270_000,
      cacheWrite: 30_000,
    });
  });

  it("uses the final assistant call when result iterations are absent", () => {
    const inner = new FakeInnerProcess();
    const adapter = new ClaudeAdapter(inner as any);
    const events: unknown[] = [];
    adapter.on("event", (e) => events.push(e));

    inner.emit("event", {
      type: "assistant",
      message: {
        content: [{ type: "text", text: "working" }],
        usage: {
          input_tokens: 100,
          cache_read_input_tokens: 180_000,
          cache_creation_input_tokens: 20_000,
        },
      },
    } satisfies ClaudeEvent);
    inner.emit("event", {
      type: "assistant",
      message: {
        content: [{ type: "text", text: "done" }],
        usage: {
          input_tokens: 120,
          cache_read_input_tokens: 218_000,
          cache_creation_input_tokens: 1_000,
        },
      },
    } satisfies ClaudeEvent);
    inner.emit("event", {
      type: "result",
      subtype: "success",
      session_id: "deepseek-via-claude",
      usage: {
        input_tokens: 218_500,
        output_tokens: 82_700,
        cache_read_input_tokens: 9_200_000,
      },
    } satisfies ClaudeEvent);

    expect(events).toHaveLength(3);
    expect((events[2] as any).contextTokens).toBe(219_120);
    expect((events[2] as any).tokens).toMatchObject({
      input: 218_500,
      output: 82_700,
      cacheRead: 9_200_000,
    });
  });

  describe("per-request usage (docs/329-tiered-model-pricing)", () => {
    // The CLI 2.1.284 probe's shape: several events per call share an id and a
    // usage, output reads 1 until the call ends, and only the result's output is final.
    const call = (id: string, input: number, cacheRead: number, cacheWrite: number): ClaudeEvent => ({
      type: "assistant",
      message: {
        id,
        content: [{ type: "text", text: id }],
        usage: {
          input_tokens: input,
          output_tokens: 1,
          cache_read_input_tokens: cacheRead,
          cache_creation_input_tokens: cacheWrite,
        },
      },
    });
    const result: ClaudeEvent = {
      type: "result",
      subtype: "success",
      session_id: "s",
      usage: {
        input_tokens: 18,
        output_tokens: 249,
        cache_read_input_tokens: 35_738,
        cache_creation_input_tokens: 8_640,
        iterations: [{ input_tokens: 9, cache_read_input_tokens: 21_000, cache_creation_input_tokens: 1_640 }],
      },
    };

    function runTurn(events: ClaudeEvent[]) {
      const inner = new FakeInnerProcess();
      const adapter = new ClaudeAdapter(inner as any);
      const results: any[] = [];
      adapter.on("event", (e) => {
        if (e.type === "agent_result") results.push(e);
      });
      for (const e of events) inner.emit("event", e);
      return { inner, adapter, results };
    }

    it("lists each call once by message id, prompt side only, within the totals", () => {
      const first = call("msg_1", 9, 14_738, 7_000);
      const second = call("msg_2", 9, 21_000, 1_640);
      const { results } = runTurn([first, first, first, second, second, result]);

      const requests = results[0].requests;
      expect(requests).toEqual([
        { input: 9, cacheRead: 14_738, cacheWrite: 7_000 },
        { input: 9, cacheRead: 21_000, cacheWrite: 1_640 },
      ]);
      const sum = (field: "input" | "cacheRead" | "cacheWrite") =>
        requests.reduce((n: number, r: Record<string, number>) => n + r[field], 0);
      expect(sum("input")).toBeLessThanOrEqual(results[0].tokens.input);
      expect(sum("cacheRead")).toBeLessThanOrEqual(results[0].tokens.cacheRead);
      expect(sum("cacheWrite")).toBeLessThanOrEqual(results[0].tokens.cacheWrite);
      expect(requests.every((r: Record<string, unknown>) => r.output === undefined)).toBe(true);
    });

    it("keeps a call's largest reading when one of its snapshots reads zero", () => {
      const zero = call("msg_1", 0, 0, 0);
      const { results } = runTurn([zero, call("msg_1", 9, 14_738, 7_000), zero, result]);
      expect(results[0].requests).toEqual([{ input: 9, cacheRead: 14_738, cacheWrite: 7_000 }]);
    });

    it("leaves out sub-agent calls and calls with no id", () => {
      const nested = { ...call("msg_sub", 5, 50_000, 0), parent_tool_use_id: "toolu_1" } as ClaudeEvent;
      const noId = { type: "assistant", message: { content: [], usage: { input_tokens: 7 } } } as ClaudeEvent;
      const { results } = runTurn([nested, noId, call("msg_1", 9, 14_738, 7_000), result]);
      expect(results[0].requests).toEqual([{ input: 9, cacheRead: 14_738, cacheWrite: 7_000 }]);
    });

    it("starts each turn's list empty, even after a turn with no result", () => {
      const { inner, adapter, results } = runTurn([call("msg_old", 9, 1, 1)]);
      adapter.run({ prompt: "p", cwd: "/workspace" } as AgentRunParams);
      inner.emit("event", call("msg_new", 9, 2, 2));
      inner.emit("event", result);
      expect(results).toHaveLength(1);
      expect(results[0].requests).toEqual([{ input: 9, cacheRead: 2, cacheWrite: 2 }]);
    });
  });

  describe("cache lifetime (docs/333-idle-compaction)", () => {
    // The 2.1.300 probe's shape: every main-thread call carries the split.
    const call = (id: string, fiveMinute: number, oneHour: number, parent?: string): ClaudeEvent => ({
      type: "assistant",
      message: {
        id,
        content: [{ type: "text", text: id }],
        usage: {
          input_tokens: 9,
          cache_creation_input_tokens: fiveMinute + oneHour,
          cache_creation: { ephemeral_5m_input_tokens: fiveMinute, ephemeral_1h_input_tokens: oneHour },
        },
      },
      ...(parent ? { parent_tool_use_id: parent } : {}),
    });
    const result: ClaudeEvent = { type: "result", subtype: "success", session_id: "s" };

    function resultsOf(events: ClaudeEvent[]) {
      const inner = new FakeInnerProcess();
      const adapter = new ClaudeAdapter(inner as any);
      const results: any[] = [];
      adapter.on("event", (e) => {
        if (e.type === "agent_result") results.push(e);
      });
      for (const e of events) inner.emit("event", e);
      return { inner, adapter, results };
    }

    it("reports 1h when every main-thread write was a 1-hour entry", () => {
      const { results } = resultsOf([call("msg_1", 0, 10_174), call("msg_2", 0, 64), result]);
      expect(results[0].cacheTtl).toBe("1h");
    });

    it("reports 5m when any main-thread write was a 5-minute entry", () => {
      const { results } = resultsOf([call("msg_1", 0, 10_174), call("msg_2", 30, 0), result]);
      expect(results[0].cacheTtl).toBe("5m");
    });

    it("ignores a subagent's 5-minute writes", () => {
      const { results } = resultsOf([call("msg_sub", 500, 0, "toolu_1"), call("msg_1", 0, 64), result]);
      expect(results[0].cacheTtl).toBe("1h");
    });

    it("reports nothing for a turn that only read the cache", () => {
      const { results } = resultsOf([call("msg_1", 0, 0), result]);
      expect(results[0].cacheTtl).toBeUndefined();
    });

    it("starts each turn's reading afresh, after a result or a turn with no result", () => {
      const { inner, adapter, results } = resultsOf([call("msg_1", 30, 0), result]);
      inner.emit("event", call("msg_2", 0, 64));
      inner.emit("event", result);
      inner.emit("event", call("msg_3", 30, 0));
      adapter.run({ prompt: "p", cwd: "/workspace" } as AgentRunParams);
      inner.emit("event", call("msg_4", 0, 64));
      inner.emit("event", result);
      expect(results.map((r) => r.cacheTtl)).toEqual(["5m", "1h", "1h"]);
    });
  });

  it("does not use nested subagent usage as the main context", () => {
    const inner = new FakeInnerProcess();
    const adapter = new ClaudeAdapter(inner as any);
    const events: unknown[] = [];
    adapter.on("event", (e) => events.push(e));

    inner.emit("event", {
      type: "assistant",
      message: {
        content: [{ type: "text", text: "main" }],
        usage: { input_tokens: 50, cache_read_input_tokens: 100_000 },
      },
    } satisfies ClaudeEvent);
    inner.emit("event", {
      type: "assistant",
      parent_tool_use_id: "tool-1",
      message: {
        content: [{ type: "text", text: "nested" }],
        usage: { input_tokens: 50, cache_read_input_tokens: 900_000 },
      },
    } satisfies ClaudeEvent);
    inner.emit("event", {
      type: "result",
      subtype: "success",
      session_id: "with-subagent",
      usage: { input_tokens: 100, output_tokens: 10, cache_read_input_tokens: 1_000_000 },
    } satisfies ClaudeEvent);

    expect((events[2] as any).contextTokens).toBe(100_050);
  });

  it("clears assistant context when a new one-shot turn starts", () => {
    const inner = new FakeInnerProcess();
    const adapter = new ClaudeAdapter(inner as any);
    const events: unknown[] = [];
    adapter.on("event", (e) => events.push(e));

    inner.emit("event", {
      type: "assistant",
      message: {
        content: [{ type: "text", text: "partial" }],
        usage: { input_tokens: 10, cache_read_input_tokens: 50_000 },
      },
    } satisfies ClaudeEvent);

    adapter.run({ prompt: "retry", cwd: "/tmp" } as AgentRunParams);
    inner.emit("event", {
      type: "result",
      subtype: "success",
      session_id: "retry",
      usage: { input_tokens: 20, output_tokens: 5, cache_read_input_tokens: 80_000 },
    } satisfies ClaudeEvent);

    expect((events[1] as any).contextTokens).toBeUndefined();
  });

  it("clears assistant context when a resident process receives new input", () => {
    const inner = new FakeInnerProcess();
    const adapter = new ClaudeAdapter(inner as any);
    const events: unknown[] = [];
    adapter.on("event", (e) => events.push(e));
    adapter.on("error", () => undefined);
    inner.emit("event", {
      type: "assistant",
      message: { content: [{ type: "text", text: "partial" }], usage: { input_tokens: 10, cache_read_input_tokens: 50_000 } },
    } satisfies ClaudeEvent);
    adapter.sendUserMessage("next turn");
    inner.emit("event", {
      type: "result", subtype: "success", session_id: "next",
      usage: { input_tokens: 20, output_tokens: 5, cache_read_input_tokens: 80_000 },
    } satisfies ClaudeEvent);
    const result = events.find((event) => (event as any).type === "agent_result") as any;
    expect(result.contextTokens).toBeUndefined();
  });

  it("clears the assistant fallback after each result", () => {
    const inner = new FakeInnerProcess();
    const adapter = new ClaudeAdapter(inner as any);
    const events: unknown[] = [];
    adapter.on("event", (e) => events.push(e));
    inner.emit("event", {
      type: "assistant",
      message: { content: [{ type: "text", text: "first" }], usage: { input_tokens: 10, cache_read_input_tokens: 50_000 } },
    } satisfies ClaudeEvent);
    for (const session_id of ["first", "second"]) {
      inner.emit("event", {
        type: "result", subtype: "success", session_id,
        usage: { input_tokens: 20, output_tokens: 5, cache_read_input_tokens: 80_000 },
      } satisfies ClaudeEvent);
    }
    const results = events.filter((event) => (event as any).type === "agent_result") as any[];
    expect(results[0].contextTokens).toBe(50_010);
    expect(results[1].contextTokens).toBeUndefined();
  });

  it("prefers result iterations over the assistant fallback", () => {
    const inner = new FakeInnerProcess();
    const adapter = new ClaudeAdapter(inner as any);
    const events: unknown[] = [];
    adapter.on("event", (e) => events.push(e));
    inner.emit("event", {
      type: "assistant",
      message: { content: [{ type: "text", text: "done" }], usage: { input_tokens: 10, cache_read_input_tokens: 50_000 } },
    } satisfies ClaudeEvent);
    inner.emit("event", {
      type: "result", subtype: "success", session_id: "iterations-win",
      usage: {
        input_tokens: 20, output_tokens: 5, cache_read_input_tokens: 80_000,
        iterations: [{ input_tokens: 20, cache_read_input_tokens: 60_000 }],
      },
    } satisfies ClaudeEvent);
    expect((events[1] as any).contextTokens).toBe(60_020);
  });

  it("ignores assistant usage that has no input context fields", () => {
    const inner = new FakeInnerProcess();
    const adapter = new ClaudeAdapter(inner as any);
    const events: unknown[] = [];
    adapter.on("event", (e) => events.push(e));
    inner.emit("event", {
      type: "assistant",
      message: { content: [{ type: "text", text: "error" }], usage: { output_tokens: 30 } },
    } satisfies ClaudeEvent);
    inner.emit("event", {
      type: "result", subtype: "success", session_id: "output-only",
      usage: { input_tokens: 20, output_tokens: 30, cache_read_input_tokens: 80_000 },
    } satisfies ClaudeEvent);
    expect((events[1] as any).contextTokens).toBeUndefined();
  });

  // Captured from glm-5.3[1m] via Z.ai's Anthropic endpoint, 2026-08-17.
  it("uses the final message_delta when a provider zeroes assistant usage", () => {
    const inner = new FakeInnerProcess();
    const adapter = new ClaudeAdapter(inner as any);
    const events: unknown[] = [];
    adapter.on("event", (e) => events.push(e));

    inner.emit("event", {
      type: "assistant",
      message: { content: [{ type: "text", text: "reading" }], usage: { input_tokens: 0, output_tokens: 0 } },
    } satisfies ClaudeEvent);
    inner.emit("event", {
      type: "stream_event",
      parent_tool_use_id: null,
      event: {
        type: "message_delta",
        usage: { input_tokens: 16_229, output_tokens: 216, cache_read_input_tokens: 8_512 },
      },
    } satisfies ClaudeEvent);
    inner.emit("event", {
      type: "assistant",
      message: { content: [{ type: "text", text: "done" }], usage: { input_tokens: 0, output_tokens: 0 } },
    } satisfies ClaudeEvent);
    inner.emit("event", {
      type: "stream_event",
      parent_tool_use_id: null,
      event: {
        type: "message_delta",
        usage: { input_tokens: 282, output_tokens: 32, cache_read_input_tokens: 24_704 },
      },
    } satisfies ClaudeEvent);
    inner.emit("event", {
      type: "result",
      subtype: "success",
      session_id: "glm-via-claude",
      usage: {
        input_tokens: 16_511,
        output_tokens: 248,
        cache_read_input_tokens: 33_216,
        iterations: [],
      },
    } satisfies ClaudeEvent);

    expect(events.map((e) => (e as any).type)).toEqual([
      "agent_assistant",
      "agent_assistant",
      "agent_result",
    ]);
    expect((events[2] as any).contextTokens).toBe(24_986);
    expect((events[2] as any).tokens).toMatchObject({ input: 16_511, cacheRead: 33_216 });
  });

  // Captured from deepseek-flash, 2026-08-17.
  it("takes the closing delta when a provider populates both sources", () => {
    const inner = new FakeInnerProcess();
    const adapter = new ClaudeAdapter(inner as any);
    const events: unknown[] = [];
    adapter.on("event", (e) => events.push(e));

    inner.emit("event", {
      type: "assistant",
      message: {
        content: [{ type: "text", text: "first call" }],
        usage: { input_tokens: 25_195, cache_read_input_tokens: 0, output_tokens: 0 },
      },
    } satisfies ClaudeEvent);
    inner.emit("event", {
      type: "stream_event",
      event: {
        type: "message_delta",
        usage: { input_tokens: 25_195, cache_read_input_tokens: 0, output_tokens: 145 },
      },
    } satisfies ClaudeEvent);
    inner.emit("event", {
      type: "assistant",
      message: {
        content: [{ type: "text", text: "last call" }],
        usage: { input_tokens: 168, cache_read_input_tokens: 25_216, output_tokens: 0 },
      },
    } satisfies ClaudeEvent);
    inner.emit("event", {
      type: "stream_event",
      event: {
        type: "message_delta",
        usage: { input_tokens: 168, cache_read_input_tokens: 25_216, output_tokens: 263 },
      },
    } satisfies ClaudeEvent);
    inner.emit("event", {
      type: "result",
      subtype: "success",
      session_id: "deepseek-with-frames",
      usage: {
        input_tokens: 25_363,
        output_tokens: 408,
        cache_read_input_tokens: 25_216,
        iterations: [],
      },
    } satisfies ClaudeEvent);

    expect((events[2] as any).contextTokens).toBe(25_384);
  });

  it("ignores message_delta frames from a subagent call", () => {
    const inner = new FakeInnerProcess();
    const adapter = new ClaudeAdapter(inner as any);
    const events: unknown[] = [];
    adapter.on("event", (e) => events.push(e));

    inner.emit("event", {
      type: "stream_event",
      event: { type: "message_delta", usage: { input_tokens: 50, cache_read_input_tokens: 100_000 } },
    } satisfies ClaudeEvent);
    inner.emit("event", {
      type: "stream_event",
      parent_tool_use_id: "tool-1",
      event: { type: "message_delta", usage: { input_tokens: 50, cache_read_input_tokens: 900_000 } },
    } satisfies ClaudeEvent);
    inner.emit("event", {
      type: "result",
      subtype: "success",
      session_id: "delta-with-subagent",
      usage: { input_tokens: 100, output_tokens: 10, cache_read_input_tokens: 1_000_000 },
    } satisfies ClaudeEvent);

    expect((events[0] as any).contextTokens).toBe(100_050);
  });

  it("ignores message_start and content deltas, which carry no final usage", () => {
    const inner = new FakeInnerProcess();
    const adapter = new ClaudeAdapter(inner as any);
    const events: unknown[] = [];
    adapter.on("event", (e) => events.push(e));

    inner.emit("event", {
      type: "stream_event",
      event: { type: "message_start", usage: { input_tokens: 500 } },
    } satisfies ClaudeEvent);
    inner.emit("event", {
      type: "stream_event",
      event: { type: "content_block_delta" },
    } satisfies ClaudeEvent);
    inner.emit("event", {
      type: "result",
      subtype: "success",
      session_id: "start-frames-only",
      usage: { input_tokens: 40, output_tokens: 5, cache_read_input_tokens: 90_000 },
    } satisfies ClaudeEvent);

    expect(events).toHaveLength(1);
    expect((events[0] as any).contextTokens).toBeUndefined();
  });

  it("clears the message_delta reading after each result", () => {
    const inner = new FakeInnerProcess();
    const adapter = new ClaudeAdapter(inner as any);
    const events: unknown[] = [];
    adapter.on("event", (e) => events.push(e));

    inner.emit("event", {
      type: "stream_event",
      event: { type: "message_delta", usage: { input_tokens: 12, cache_read_input_tokens: 40_000 } },
    } satisfies ClaudeEvent);
    for (const session_id of ["first", "second"]) {
      inner.emit("event", {
        type: "result", subtype: "success", session_id,
        usage: { input_tokens: 20, output_tokens: 5, cache_read_input_tokens: 80_000 },
      } satisfies ClaudeEvent);
    }

    expect((events[0] as any).contextTokens).toBe(40_012);
    expect((events[1] as any).contextTokens).toBeUndefined();
  });

  it("prefers result iterations over a message_delta reading", () => {
    const inner = new FakeInnerProcess();
    const adapter = new ClaudeAdapter(inner as any);
    const events: unknown[] = [];
    adapter.on("event", (e) => events.push(e));

    inner.emit("event", {
      type: "stream_event",
      event: { type: "message_delta", usage: { input_tokens: 10, cache_read_input_tokens: 50_000 } },
    } satisfies ClaudeEvent);
    inner.emit("event", {
      type: "result", subtype: "success", session_id: "iterations-still-win",
      usage: {
        input_tokens: 20, output_tokens: 5, cache_read_input_tokens: 80_000,
        iterations: [{ input_tokens: 20, cache_read_input_tokens: 60_000 }],
      },
    } satisfies ClaudeEvent);

    expect((events[0] as any).contextTokens).toBe(60_020);
  });

  it("maps error result with error message", () => {
    const inner = new FakeInnerProcess();
    const adapter = new ClaudeAdapter(inner as any);

    const events: unknown[] = [];
    adapter.on("event", (e) => events.push(e));

    inner.emit("event", {
      type: "result",
      subtype: "error",
      session_id: "sess-123",
      result: "Something went wrong",
    } satisfies ClaudeEvent);

    expect(events).toHaveLength(1);
    expect((events[0] as any).type).toBe("agent_result");
    expect((events[0] as any).status).toBe("error");
    expect((events[0] as any).error).toBe("Something went wrong");
  });

  it("forwards done event", () => {
    const inner = new FakeInnerProcess();
    const adapter = new ClaudeAdapter(inner as any);

    const codes: number[] = [];
    adapter.on("done", (c) => codes.push(c));

    inner.emit("done", 0);
    expect(codes).toEqual([0]);
  });

  it("forwards error event", () => {
    const inner = new FakeInnerProcess();
    const adapter = new ClaudeAdapter(inner as any);

    const errors: Error[] = [];
    adapter.on("error", (e) => errors.push(e));

    inner.emit("error", new Error("test error"));
    expect(errors).toHaveLength(1);
    expect(errors[0].message).toBe("test error");
  });

  it("forwards auth_required event", () => {
    const inner = new FakeInnerProcess();
    const adapter = new ClaudeAdapter(inner as any);

    let authRequired = false;
    adapter.on("auth_required", () => { authRequired = true; });

    inner.emit("auth_required");
    expect(authRequired).toBe(true);
  });

  it("forwards log event", () => {
    const inner = new FakeInnerProcess();
    const adapter = new ClaudeAdapter(inner as any);

    const logs: [string, string][] = [];
    adapter.on("log", (source, text) => logs.push([source, text]));

    inner.emit("log", "stderr", "debug info");
    expect(logs).toEqual([["stderr", "debug info"]]);
  });

  it("maps rate_limit_event(five_hour) to agent_rate_limits with the session window", () => {
    const inner = new FakeInnerProcess();
    const adapter = new ClaudeAdapter(inner as any);
    const events: any[] = [];
    adapter.on("event", (e) => events.push(e));

    inner.emit("event", {
      type: "rate_limit_event",
      rate_limit_info: {
        status: "allowed",
        rateLimitType: "five_hour",
        utilization: 0.42,
        resetsAt: 1_800_000_000,
      },
    } satisfies ClaudeEvent);

    expect(events).toHaveLength(1);
    expect(events[0]).toEqual({
      type: "agent_rate_limits",
      session: { usedPct: 42, resetAt: new Date(1_800_000_000 * 1000).toISOString() },
      weekly: null,
    });
  });

  it("scales the CLI's 0–1 utilization fraction to a 0–100 percentage", () => {
    const inner = new FakeInnerProcess();
    const adapter = new ClaudeAdapter(inner as any);
    const events: any[] = [];
    adapter.on("event", (e) => events.push(e));

    inner.emit("event", {
      type: "rate_limit_event",
      rate_limit_info: { rateLimitType: "five_hour", utilization: 0.92, resetsAt: 1_800_000_000 },
    } satisfies ClaudeEvent);
    inner.emit("event", {
      type: "rate_limit_event",
      rate_limit_info: { rateLimitType: "seven_day", utilization: 0.06, resetsAt: 1_900_000_000 },
    } satisfies ClaudeEvent);

    expect(events[1].session?.usedPct).toBeCloseTo(92, 6);
    expect(events[1].weekly?.usedPct).toBeCloseTo(6, 6);
  });

  it("passes through a utilization above 1 as an already-0–100 percentage", () => {
    const inner = new FakeInnerProcess();
    const adapter = new ClaudeAdapter(inner as any);
    const events: any[] = [];
    adapter.on("event", (e) => events.push(e));

    inner.emit("event", {
      type: "rate_limit_event",
      rate_limit_info: { rateLimitType: "five_hour", utilization: 42, resetsAt: 1_800_000_000 },
    } satisfies ClaudeEvent);

    expect(events[0].session?.usedPct).toBe(42);
  });

  it("accumulates five_hour + seven_day across separate events and re-emits both", () => {
    const inner = new FakeInnerProcess();
    const adapter = new ClaudeAdapter(inner as any);
    const events: any[] = [];
    adapter.on("event", (e) => events.push(e));

    inner.emit("event", {
      type: "rate_limit_event",
      rate_limit_info: { rateLimitType: "five_hour", utilization: 0.12, resetsAt: 1_800_000_000 },
    } satisfies ClaudeEvent);
    inner.emit("event", {
      type: "rate_limit_event",
      rate_limit_info: { rateLimitType: "seven_day", utilization: 0.8, resetsAt: 1_900_000_000 },
    } satisfies ClaudeEvent);

    expect(events).toHaveLength(2);
    expect(events[1].session?.usedPct).toBeCloseTo(12, 6);
    expect(events[1].weekly?.usedPct).toBeCloseTo(80, 6);
  });

  it("ignores rate_limit_event for sub-quotas (opus / sonnet / overage)", () => {
    const inner = new FakeInnerProcess();
    const adapter = new ClaudeAdapter(inner as any);
    const events: any[] = [];
    adapter.on("event", (e) => events.push(e));

    for (const rateLimitType of ["seven_day_opus", "seven_day_sonnet", "overage"] as const) {
      inner.emit("event", {
        type: "rate_limit_event",
        rate_limit_info: { rateLimitType, utilization: 50, resetsAt: 1_800_000_000 },
      } satisfies ClaudeEvent);
    }

    expect(events).toHaveLength(0);
  });

  it("emits rate_limit_event with usedPct=null when utilization is missing but resetsAt is present", () => {
    const inner = new FakeInnerProcess();
    const adapter = new ClaudeAdapter(inner as any);
    const events: any[] = [];
    adapter.on("event", (e) => events.push(e));

    inner.emit("event", {
      type: "rate_limit_event",
      rate_limit_info: { rateLimitType: "five_hour", resetsAt: 1_800_000_000 },
    } satisfies ClaudeEvent);

    expect(events).toHaveLength(1);
    expect(events[0]).toEqual({
      type: "agent_rate_limits",
      session: { usedPct: null, resetAt: new Date(1_800_000_000 * 1000).toISOString() },
      weekly: null,
    });
  });

  it("drops rate_limit_event when resetsAt is missing (nothing to render)", () => {
    const inner = new FakeInnerProcess();
    const adapter = new ClaudeAdapter(inner as any);
    const events: any[] = [];
    adapter.on("event", (e) => events.push(e));

    inner.emit("event", {
      type: "rate_limit_event",
      rate_limit_info: { rateLimitType: "five_hour", utilization: 42 },
    } satisfies ClaudeEvent);

    expect(events).toHaveLength(0);
  });

  it("clamps utilization >100 and tolerates ms-shaped resetsAt", () => {
    const inner = new FakeInnerProcess();
    const adapter = new ClaudeAdapter(inner as any);
    const events: any[] = [];
    adapter.on("event", (e) => events.push(e));

    inner.emit("event", {
      type: "rate_limit_event",
      rate_limit_info: { rateLimitType: "five_hour", utilization: 120, resetsAt: 1_800_000_000_000 },
    } satisfies ClaudeEvent);

    expect(events[0].session?.usedPct).toBe(100);
    expect(events[0].session?.resetAt).toBe(new Date(1_800_000_000_000).toISOString());
  });

  it("delegates run() to inner process with options object", () => {
    const inner = new FakeInnerProcess();
    const adapter = new ClaudeAdapter(inner as any);

    adapter.run({
      prompt: "Hello",
      sessionId: "sess-1",
      systemPrompt: "Be helpful",
      images: [{ data: "abc", mediaType: "image/png" }],
      cwd: "/workspace",
      permissionMode: "auto",
    });

    expect(inner.runCalled).toBe(true);
    expect(inner.lastRunOpts.prompt).toBe("Hello");
    expect(inner.lastRunOpts.sessionId).toBe("sess-1");
    expect(inner.lastRunOpts.systemPrompt).toBe("Be helpful");
    expect(inner.lastRunOpts.images).toEqual([{ data: "abc", mediaType: "image/png" }]);
    expect(inner.lastRunOpts.cwd).toBe("/workspace");
    expect(inner.lastRunOpts.permissionMode).toBe("auto");
  });

  it("delegates writeStdin() to inner process", () => {
    const inner = new FakeInnerProcess();
    const adapter = new ClaudeAdapter(inner as any);

    adapter.writeStdin("user input\n");
    expect(inner.stdinData).toEqual(["user input\n"]);
  });

  it("delegates kill() to inner process", () => {
    const inner = new FakeInnerProcess();
    const adapter = new ClaudeAdapter(inner as any);

    adapter.kill();
    expect(inner.killed).toBe(true);
  });

  describe("setPermissionMode (docs/138)", () => {
    it("is a no-op when the inner process is not a StreamingClaudeProcess", () => {
      const inner = new FakeInnerProcess();
      const adapter = new ClaudeAdapter(inner as any);

      adapter.setPermissionMode("plan");
      adapter.setPermissionMode("auto");
      adapter.setPermissionMode(undefined);

      expect(inner.stdinData).toEqual([]);
    });

    it("forwards to the streaming inner with the ShipIt → CLI mapping", async () => {
      const { StreamingClaudeProcess } = await import("./process.js");
      const calls: string[] = [];
      class FakeStreaming extends StreamingClaudeProcess {
        override setPermissionMode(cliMode: string): void {
          calls.push(cliMode);
        }
      }
      const inner = new FakeStreaming();
      const adapter = new ClaudeAdapter(inner as never);

      adapter.setPermissionMode("plan");
      adapter.setPermissionMode("guarded");
      adapter.setPermissionMode("auto");
      adapter.setPermissionMode(undefined);

      expect(calls).toEqual(["plan", "auto", "default", "default"]);
    });
  });

  describe("setLiveMcpServers (docs/327)", () => {
    const proxyEntry = (name: string) => ({
      name,
      type: "stdio" as const,
      command: "/usr/bin/node",
      args: ["/proxy.js", `http://${name}:8787/mcp`],
      enabled: true,
    });

    async function streamingAdapter() {
      const { StreamingClaudeProcess } = await import("./process.js");
      const sent: Record<string, unknown>[] = [];
      let allowed: string[] | undefined;
      class FakeStreaming extends StreamingClaudeProcess {
        override run(opts: { mcpServerNames?: string[] }): void {
          allowed = opts.mcpServerNames;
        }
        override setMcpServers(servers: Record<string, unknown>): Promise<boolean> {
          sent.push(servers);
          return Promise.resolve(true);
        }
      }
      const adapter = new ClaudeAdapter(new FakeStreaming() as never);
      return { adapter, sent, allowed: () => allowed };
    }

    it("allows a candidate name at spawn, so a server that arrives later needs no permission card", async () => {
      const { adapter, sent, allowed } = await streamingAdapter();
      adapter.run({
        prompt: "p",
        cwd: "/w",
        mcpServers: [{ name: "linear", type: "http", url: "https://mcp.linear.app/mcp", enabled: true }],
        serviceMcpCandidates: ["verseshot"],
      });
      expect(allowed()).toEqual(["linear", "verseshot"]);

      expect(await adapter.setLiveMcpServers([proxyEntry("verseshot")])).toBe(true);
      expect(sent).toEqual([
        { verseshot: { command: "/usr/bin/node", args: ["/proxy.js", "http://verseshot:8787/mcp"] } },
      ]);
    });

    it("refuses a name outside the spawn-time allowlist, and sends nothing", async () => {
      const { adapter, sent } = await streamingAdapter();
      adapter.run({ prompt: "p", cwd: "/w", serviceMcpCandidates: ["verseshot"] });

      expect(await adapter.setLiveMcpServers([proxyEntry("verseshot"), proxyEntry("other")])).toBe(false);
      expect(sent).toEqual([]);
    });

    it("refuses on a process that ends with its turn", async () => {
      const adapter = new ClaudeAdapter(new FakeInnerProcess() as any);
      adapter.run({ prompt: "p", cwd: "/w", serviceMcpCandidates: ["verseshot"] });

      expect(await adapter.setLiveMcpServers([proxyEntry("verseshot")])).toBe(false);
    });
  });

  describe("MCP server liveness (docs/088)", () => {
    it("emits mcp_status for each entry in the init event's mcp_servers", () => {
      const inner = new FakeInnerProcess();
      const adapter = new ClaudeAdapter(inner as any);

      const batches: McpServerStatus[][] = [];
      adapter.on("mcp_status", (s) => batches.push(s));

      inner.emit("event", {
        type: "system",
        subtype: "init",
        session_id: "sess-1",
        mcp_servers: [
          { name: "linear", status: "connected" },
          { name: "sentry", status: "failed" },
          { name: "notion", status: "needs-auth" },
        ],
      } satisfies ClaudeEvent);

      expect(batches).toHaveLength(1);
      expect(batches[0]).toEqual([
        { name: "linear", state: "loaded" },
        { name: "sentry", state: "failed", reason: "connection failed" },
        { name: "notion", state: "failed", reason: "authentication required" },
      ]);
    });

    it("does not emit mcp_status when the init event has no mcp_servers field", () => {
      const inner = new FakeInnerProcess();
      const adapter = new ClaudeAdapter(inner as any);

      const batches: McpServerStatus[][] = [];
      adapter.on("mcp_status", (s) => batches.push(s));

      inner.emit("event", {
        type: "system",
        subtype: "init",
        session_id: "sess-1",
      } satisfies ClaudeEvent);

      expect(batches).toHaveLength(0);
    });

    it("does not emit mcp_status when mcp_servers is an empty array", () => {
      const inner = new FakeInnerProcess();
      const adapter = new ClaudeAdapter(inner as any);

      const batches: McpServerStatus[][] = [];
      adapter.on("mcp_status", (s) => batches.push(s));

      inner.emit("event", {
        type: "system",
        subtype: "init",
        session_id: "sess-1",
        mcp_servers: [],
      } satisfies ClaudeEvent);

      expect(batches).toHaveLength(0);
    });

    it("still maps the init event to agent_init alongside mcp_status", () => {
      const inner = new FakeInnerProcess();
      const adapter = new ClaudeAdapter(inner as any);

      const events: unknown[] = [];
      const batches: McpServerStatus[][] = [];
      adapter.on("event", (e) => events.push(e));
      adapter.on("mcp_status", (s) => batches.push(s));

      inner.emit("event", {
        type: "system",
        subtype: "init",
        session_id: "sess-1",
        model: "claude-opus-4-7",
        tools: ["Read"],
        mcp_servers: [{ name: "linear", status: "connected" }],
      } satisfies ClaudeEvent);

      expect(events).toHaveLength(1);
      expect((events[0] as { type: string }).type).toBe("agent_init");
      expect(batches).toHaveLength(1);
    });
  });

  describe("goals (docs/297)", () => {
    const metaSet = (objective: string): ClaudeEvent => ({
      type: "assistant",
      message: { content: [{ type: "text", text: `Goal set: ${objective}` }] },
      is_meta: true,
      local_command_source: `<local-command-stdout>Goal set: ${objective}</local-command-stdout>`,
    });

    it("declares the CLI's own goal vocabulary: no pause, no resume, and a set that rides the turn", () => {
      const adapter = new ClaudeAdapter(new FakeInnerProcess() as any);
      expect(adapter.capabilities.supportsGoals).toBe(true);
      expect(adapter.capabilities.goalActions).toEqual({ get: "control", clear: "control", set: "turn" });
    });

    it("reports the goal the CLI acknowledges setting, and still renders the message", () => {
      const inner = new FakeInnerProcess();
      const adapter = new ClaudeAdapter(inner as any);
      const events: unknown[] = [];
      adapter.on("event", (e) => events.push(e));

      inner.emit("event", metaSet("ship it"));

      expect(events).toContainEqual(
        expect.objectContaining({
          type: "agent_goal_updated",
          goal: expect.objectContaining({ objective: "ship it", status: "active" }),
        }),
      );
      expect(events.some((e) => (e as { type: string }).type === "agent_assistant")).toBe(true);
    });

    it("asks the resident CLI, whose in-memory goal a second process cannot change", async () => {
      const runGoalControl = vi.fn(async () => ({ goal: null }));
      const streaming = new StreamingClaudeProcess();
      const writes: string[] = [];
      vi.spyOn(streaming, "writeStdin").mockImplementation((d: string) => { writes.push(d); });
      vi.spyOn(streaming, "alive", "get").mockReturnValue(true);
      const adapter = new ClaudeAdapter(streaming as unknown as ClaudeProcess, { runGoalControl });
      const events: unknown[] = [];
      adapter.on("event", (e) => events.push(e));

      const answered = adapter.goalCommand!("thread-1", { action: "clear" });
      await Promise.resolve();
      expect(writes.join("")).toContain("/goal clear");
      expect(runGoalControl).not.toHaveBeenCalled();

      streaming.emit("event", {
        type: "assistant",
        message: { content: [{ type: "text", text: "Goal cleared: ship it" }] },
        is_meta: true,
        local_command_source: "<local-command-stdout>Goal cleared: ship it</local-command-stdout>",
      } as ClaudeEvent);
      streaming.emit("event", {
        type: "result", subtype: "success", session_id: "thread-1", num_turns: 0,
      } as ClaudeEvent);

      await expect(answered).resolves.toEqual({ goal: null });
      // The user typed no message and no turn ran: neither event belongs in the transcript.
      expect(events).toEqual([]);
    });

    it("stops swallowing once its own result arrives, so the next turn still ends", async () => {
      const streaming = new StreamingClaudeProcess();
      vi.spyOn(streaming, "writeStdin").mockImplementation(() => undefined);
      vi.spyOn(streaming, "alive", "get").mockReturnValue(true);
      const adapter = new ClaudeAdapter(streaming as unknown as ClaudeProcess);
      const events: any[] = [];
      adapter.on("event", (e) => events.push(e));

      const answered = adapter.goalCommand!("thread-1", { action: "get" });
      streaming.emit("event", {
        type: "assistant",
        message: { content: [{ type: "text", text: "No goal set" }] },
        is_meta: true,
        local_command_source: "<local-command-stdout>No goal set</local-command-stdout>",
      } as ClaudeEvent);
      streaming.emit("event", {
        type: "result", subtype: "success", session_id: "thread-1", num_turns: 0,
      } as ClaudeEvent);
      await expect(answered).resolves.toEqual({ goal: null });

      streaming.emit("event", {
        type: "result", subtype: "success", session_id: "thread-1", num_turns: 2,
      } as ClaudeEvent);
      expect(events.map((e) => e.type)).toEqual(["agent_result"]);
    });

    it("never swallows a model turn's result, which the CLI can emit beside the answer", async () => {
      const streaming = new StreamingClaudeProcess();
      vi.spyOn(streaming, "writeStdin").mockImplementation(() => undefined);
      vi.spyOn(streaming, "alive", "get").mockReturnValue(true);
      const adapter = new ClaudeAdapter(streaming as unknown as ClaudeProcess);
      const events: any[] = [];
      adapter.on("event", (e) => events.push(e));

      const answered = adapter.goalCommand!("thread-1", { action: "get" });
      streaming.emit("event", {
        type: "assistant",
        message: { content: [{ type: "text", text: "No goal set" }] },
        is_meta: true,
        local_command_source: "<local-command-stdout>No goal set</local-command-stdout>",
      } as ClaudeEvent);
      await expect(answered).resolves.toEqual({ goal: null });

      // The CLI starts its own turns, so a real one can finish while the slot is
      // still open for the command's own zero-turn result.
      streaming.emit("event", {
        type: "result", subtype: "success", session_id: "thread-1", num_turns: 3,
      } as ClaudeEvent);
      expect(events.map((e) => e.type)).toEqual(["agent_result"]);
    });

    it("refuses a goal command while a turn runs, because a second CLI would share the session file", async () => {
      const inner = new FakeInnerProcess();
      const runGoalControl = vi.fn(async () => ({ goal: null }));
      const adapter = new ClaudeAdapter(inner as any, { runGoalControl });
      adapter.run({ prompt: "hi", cwd: "/session-dir" } as AgentRunParams);

      await expect(adapter.goalCommand!("thread-1", { action: "get" }))
        .rejects.toThrow(/only between turns/);
      expect(runGoalControl).not.toHaveBeenCalled();

      inner.emit("event", { type: "result", subtype: "success", session_id: "thread-1" } as ClaudeEvent);

      await expect(adapter.goalCommand!("thread-1", { action: "get" })).resolves.toEqual({ goal: null });
      // The control CLI runs where the turn ran, so it resumes against the same project.
      expect(runGoalControl).toHaveBeenCalledWith(
        expect.objectContaining({ threadId: "thread-1", command: { action: "get" }, cwd: "/session-dir" }),
      );
      expect(runGoalControl).toHaveBeenCalledWith(
        expect.objectContaining({ env: expect.objectContaining({ CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG: "1" }) }),
      );
    });

    // A turn the CLI starts itself reaches neither run() nor sendUserMessage(), so
    // the command used to be written into a working CLI, which handed it to the
    // model as "The user sent a new message while you were working: /goal".
    it("refuses a goal command during a turn the CLI started itself", async () => {
      const streaming = new StreamingClaudeProcess();
      const writes: string[] = [];
      vi.spyOn(streaming, "writeStdin").mockImplementation((d: string) => { writes.push(d); });
      vi.spyOn(streaming, "alive", "get").mockReturnValue(true);
      const adapter = new ClaudeAdapter(streaming as unknown as ClaudeProcess);

      streaming.emit("event", {
        type: "assistant",
        message: { content: [{ type: "text", text: "picking this up myself" }] },
      } as ClaudeEvent);
      await expect(adapter.goalCommand!("thread-1", { action: "get" }))
        .rejects.toThrow(/only between turns/);
      expect(writes).toEqual([]);

      streaming.emit("event", {
        type: "result", subtype: "success", session_id: "thread-1", num_turns: 4,
      } as ClaudeEvent);
      const answered = adapter.goalCommand!("thread-1", { action: "get" });
      await Promise.resolve();
      expect(writes.join("")).toContain("/goal");
      streaming.emit("event", {
        type: "assistant",
        message: { content: [{ type: "text", text: "No goal set" }] },
        is_meta: true,
        local_command_source: "<local-command-stdout>No goal set</local-command-stdout>",
      } as ClaudeEvent);
      await expect(answered).resolves.toEqual({ goal: null });
    });

    it.each<[boolean, string, ClaudeEvent]>([
      [true, "an assistant message", { type: "assistant", message: { content: [] } }],
      // The earliest signal of a self-wake, and the one routed providers send first.
      [true, "a task notification", { type: "system", subtype: "task_notification", task_id: "t1" }],
      [true, "a partial message", { type: "stream_event", event: { type: "message_start" } }],
      // A repeated init answers a local command; a subagent streams between the CLI's own turns.
      [false, "a repeated init", { type: "system", subtype: "init", session_id: "t" }],
      [false, "subagent output", { type: "assistant", message: { content: [] }, parent_tool_use_id: "toolu_1" }],
    ] as [boolean, string, ClaudeEvent][])("reads %s from %s", (generating, _label, event) => {
      expect(indicatesTurnActivity(event)).toBe(generating);
    });
  });

  describe("mapCliMcpStatus", () => {
    it("maps 'connected' to loaded without a reason", () => {
      expect(mapCliMcpStatus({ name: "x", status: "connected" })).toEqual({
        name: "x",
        state: "loaded",
      });
    });

    it("maps 'needs-auth' to failed with an auth-required reason", () => {
      expect(mapCliMcpStatus({ name: "linear", status: "needs-auth" })).toEqual({
        name: "linear",
        state: "failed",
        reason: "authentication required",
      });
    });

    it("maps 'failed' to failed with a connection-failed reason", () => {
      expect(mapCliMcpStatus({ name: "x", status: "failed" })).toEqual({
        name: "x",
        state: "failed",
        reason: "connection failed",
      });
    });

    it("preserves unknown CLI statuses in the reason so we don't drop a new signal silently", () => {
      expect(mapCliMcpStatus({ name: "x", status: "rate-limited" })).toEqual({
        name: "x",
        state: "failed",
        reason: "unknown status: rate-limited",
      });
    });
  });
});
