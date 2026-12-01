import { describe, it, expect, vi } from "vitest";
import {
  PermissionBroker,
  extractPermissionPath,
  describePermissionRequest,
  describePermissionDetails,
  PERMISSION_DETAILS_CHARS,
  SubagentCallTracker,
  toolResultIds,
} from "./permission-broker.js";
import type { AgentEvent } from "../shared/types.js";

function makeBroker() {
  const events: AgentEvent[] = [];
  const broker = new PermissionBroker({ broadcast: (e) => events.push(e) });
  return { broker, events };
}

describe("extractPermissionPath", () => {
  it("pulls file_path / notebook_path / path, else undefined", () => {
    expect(extractPermissionPath({ file_path: ".npmrc" })).toBe(".npmrc");
    expect(extractPermissionPath({ notebook_path: "x.ipynb" })).toBe("x.ipynb");
    expect(extractPermissionPath({ path: "y" })).toBe("y");
    expect(extractPermissionPath({ command: "ls" })).toBeUndefined();
    expect(extractPermissionPath(undefined)).toBeUndefined();
  });
});

describe("describePermissionRequest", () => {
  it("uses the path when present, else the command, else the tool name", () => {
    expect(describePermissionRequest("Write", ".npmrc", {})).toBe("Write .npmrc");
    expect(describePermissionRequest("Bash", undefined, { command: "rm -rf x\nmore" })).toBe("Bash: rm -rf x");
    expect(describePermissionRequest("Tool", undefined, undefined)).toBe("Tool");
  });
});

describe("toolResultIds", () => {
  it("returns the ids of tool_result blocks only", () => {
    expect(toolResultIds([
      { type: "tool_result", tool_use_id: "a" },
      { type: "text", text: "x" },
      { type: "tool_result" },
      null,
      { type: "tool_result", tool_use_id: "b" },
    ])).toEqual(["a", "b"]);
  });

  it("has none for non-array content", () => {
    expect(toolResultIds("plain text")).toEqual([]);
  });
});

describe("SubagentCallTracker", () => {
  const use = (id: string, name = "Write") => [{ type: "tool_use", id, name, input: {} }];

  it("does not name a caller for the main agent's own call", () => {
    const calls = new SubagentCallTracker();
    calls.opened(use("main_1"), undefined);

    expect(calls.callerOf("main_1")).toBeUndefined();
    expect(calls.callerOf("never_seen")).toBeUndefined();
  });

  it("says background when the Agent call returned before the subagent's call", () => {
    const calls = new SubagentCallTracker();
    calls.opened(use("agent_1", "Agent"), null);
    calls.closed("agent_1");
    calls.opened(use("sub_1"), "agent_1");

    expect(calls.callerOf("sub_1")).toBe("background");
  });

  it("says foreground while the main agent still waits inside the Agent call", () => {
    const calls = new SubagentCallTracker();
    calls.opened(use("agent_1", "Agent"), null);
    calls.opened(use("sub_1"), "agent_1");

    expect(calls.callerOf("sub_1")).toBe("foreground");
  });

  it("forgets a call that has its result, and every call on clear", () => {
    const calls = new SubagentCallTracker();
    calls.opened(use("sub_1"), "agent_1");
    calls.opened(use("sub_2"), "agent_1");
    calls.closed("sub_1");
    expect(calls.callerOf("sub_1")).toBeUndefined();
    expect(calls.callerOf("sub_2")).toBe("background");

    calls.clear();
    expect(calls.callerOf("sub_2")).toBeUndefined();
  });

  it("reads tool_use blocks with a string id, and no other block", () => {
    const calls = new SubagentCallTracker();
    calls.opened([{ type: "text", id: "text_1" }, { type: "tool_use", id: 7 }, null, ...use("sub_1")], "agent_1");
    calls.opened("not an array", "agent_1");

    expect(calls.callerOf("sub_1")).toBe("background");
    expect(calls.callerOf("text_1")).toBeUndefined();
    expect(calls.callerOf(7 as unknown as string)).toBeUndefined();
  });

  describe("whenOpened", () => {
    it("does not wait for a call the stream already showed", async () => {
      const calls = new SubagentCallTracker();
      calls.opened(use("main_1"), undefined);
      calls.opened(use("sub_1"), "agent_1");

      await calls.whenOpened("main_1", 60_000);
      await calls.whenOpened("sub_1", 60_000);
    });

    // A call with a large input can reach the permission endpoint before its stream event.
    it("waits for the stream to show the call, so the caller is known", async () => {
      const calls = new SubagentCallTracker();
      const callerOnceSeen = async () => {
        await calls.whenOpened("sub_1", 60_000);
        return calls.callerOf("sub_1");
      };
      const seen = callerOnceSeen();

      calls.opened(use("sub_1"), "agent_1");

      await expect(seen).resolves.toBe("background");
    });

    it("stops waiting at the limit, and when the agent process ends", async () => {
      vi.useFakeTimers();
      try {
        const calls = new SubagentCallTracker();
        let settled = 0;
        const wait = async (id: string, timeoutMs: number) => {
          await calls.whenOpened(id, timeoutMs);
          settled += 1;
        };
        void wait("never_1", 250);
        await vi.advanceTimersByTimeAsync(249);
        expect(settled).toBe(0);
        await vi.advanceTimersByTimeAsync(1);
        expect(settled).toBe(1);

        void wait("never_2", 60_000);
        calls.clear();
        await vi.advanceTimersByTimeAsync(0);
        expect(settled).toBe(2);
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });
  });
});

describe("describePermissionDetails", () => {
  it("carries the raw command whole, newlines and all", () => {
    const command = "sed -i 's/teh/the/' /workspace/src/server/session/a-very-long-path/file.ts\necho done";
    expect(describePermissionDetails({ command })).toBe(command);
  });

  it("falls back to the pretty-printed input for a command-less tool", () => {
    expect(describePermissionDetails({ file_path: ".npmrc", content: "x" }, { path: ".npmrc" }))
      .toBe(JSON.stringify({ content: "x" }, null, 2));
  });

  it("has nothing to show for an empty or absent input", () => {
    expect(describePermissionDetails({})).toBeUndefined();
    expect(describePermissionDetails(undefined)).toBeUndefined();
  });

  it("has nothing to show when the summary already contains the whole command", () => {
    expect(describePermissionDetails({ command: "ls" }, { summary: "Bash: ls" })).toBeUndefined();
  });

  it("has nothing to show when the input is only the path the card renders", () => {
    expect(describePermissionDetails({ file_path: ".npmrc" }, { summary: "apply_patch .npmrc", path: ".npmrc" }))
      .toBeUndefined();
  });

  it("still discloses a command the summary had to clip", () => {
    const command = `sed -i 's/a/b/' ${"/workspace/deep".repeat(12)}/file.ts`;
    const summary = describePermissionRequest("Bash", undefined, { command });
    expect(describePermissionDetails({ command }, { summary })).toBe(command);
  });

  it("bounds the body so a Write's file content can't ship megabytes", () => {
    const details = describePermissionDetails({ command: "x".repeat(PERMISSION_DETAILS_CHARS * 3) })!;
    expect(details).toHaveLength(PERMISSION_DETAILS_CHARS + 1);
    expect(details.endsWith("…")).toBe(true);
  });
});

describe("PermissionBroker", () => {
  it("broadcasts the full gated command alongside the clipped summary", () => {
    const { broker, events } = makeBroker();
    const command = `sed -i 's/teh/the/' ${"/workspace/deep".repeat(12)}/file.ts`;
    broker.openRequest({ toolName: "Bash", input: { command }, toolUseId: "tu-1" });

    const req = events[0];
    if (req.type !== "agent_permission_request") throw new Error("unreachable");
    expect(req.summary!.length).toBeLessThanOrEqual(101 + "Bash: ".length);
    expect(req.details).toBe(command);
  });

  // Derive the summary: an explicit one could hide a faulty equality check.
  it("omits details for a short command the summary already shows in full", () => {
    const { broker, events } = makeBroker();
    broker.openRequest({ toolName: "Bash", input: { command: "ls" } });

    const req = events[0];
    if (req.type !== "agent_permission_request") throw new Error("unreachable");
    expect(req.summary).toBe("Bash: ls");
    expect(req.details).toBeUndefined();
  });

  it("omits details for a path-only input the card already renders", () => {
    const { broker, events } = makeBroker();
    broker.openRequest({ toolName: "apply_patch", input: { file_path: ".npmrc" } });

    const req = events[0];
    if (req.type !== "agent_permission_request") throw new Error("unreachable");
    expect(req.path).toBe(".npmrc");
    expect(req.details).toBeUndefined();
  });

  it("broadcasts a request event and resolves with the user's decision", async () => {
    const { broker, events } = makeBroker();
    const pending = broker.request({ toolName: "Write", input: { file_path: ".npmrc" }, agentId: "claude" });

    expect(events).toHaveLength(1);
    const req = events[0];
    expect(req.type).toBe("agent_permission_request");
    if (req.type !== "agent_permission_request") throw new Error("unreachable");
    expect(req.path).toBe(".npmrc");
    expect(req.toolName).toBe("Write");
    expect(broker.pendingCount).toBe(1);

    expect(broker.resolve(req.requestId, { behavior: "allow" })).toBe(true);
    await expect(pending).resolves.toEqual({ behavior: "allow" });
    expect(broker.pendingCount).toBe(0);

    expect(events[1]).toMatchObject({ type: "agent_permission_resolved", behavior: "allow" });
  });

  it("never auto-resolves on a timer — a request stays pending until answered", async () => {
    vi.useFakeTimers();
    try {
      const { broker } = makeBroker();
      void broker.request({ toolName: "Write", input: { file_path: ".env" } });

      await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
      expect(broker.pendingCount).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("auto-allows a remembered path without surfacing a new card", async () => {
    const { broker, events } = makeBroker();
    const first = broker.request({ toolName: "Write", input: { file_path: ".npmrc" } });
    const reqId = (events[0] as { requestId: string }).requestId;
    broker.resolve(reqId, { behavior: "allow", remember: true });
    await first;

    const eventCountAfterFirst = events.length;
    const second = await broker.request({ toolName: "Edit", input: { file_path: ".npmrc" } });
    expect(second).toEqual({ behavior: "allow" });
    expect(events).toHaveLength(eventCountAfterFirst);
  });

  it("does not remember a denied or non-remember decision", async () => {
    const { broker, events } = makeBroker();
    const first = broker.request({ toolName: "Write", input: { file_path: ".npmrc" } });
    broker.resolve((events[0] as { requestId: string }).requestId, { behavior: "allow" });
    await first;

    void broker.request({ toolName: "Write", input: { file_path: ".npmrc" } });
    expect(broker.pendingCount).toBe(1);
  });

  it("clearPending denies every unanswered request and broadcasts it, so no card stays answerable", async () => {
    const { broker, events } = makeBroker();
    const a = broker.request({ toolName: "Write", input: { file_path: "a" } });
    const b = broker.request({ toolName: "Write", input: { file_path: "b" } });
    const ids = events.map((e) => (e as { requestId: string }).requestId);

    broker.clearPending();

    await expect(a).resolves.toMatchObject({ behavior: "deny" });
    await expect(b).resolves.toMatchObject({ behavior: "deny" });
    expect(broker.pendingCount).toBe(0);
    expect(events.filter((e) => e.type === "agent_permission_resolved")).toEqual(
      ids.map((requestId) => ({ type: "agent_permission_resolved", requestId, behavior: "deny" })),
    );
  });

  it("clearPending does not re-announce a request the user already answered", () => {
    const { broker, events } = makeBroker();
    const opened = broker.openRequest({ toolName: "Write", input: { file_path: ".npmrc" }, toolUseId: "tu" });
    broker.resolve(opened.requestId!, { behavior: "allow" });

    broker.clearPending();

    expect(events.filter((e) => e.type === "agent_permission_resolved")).toEqual([
      { type: "agent_permission_resolved", requestId: opened.requestId, behavior: "allow" },
    ]);
  });

  // Claude's MCP idle timeout ends the gate call with a tool_result but never cancels it.
  it("endToolUse denies the request once the gated call has a result, and a later poll fails closed", async () => {
    const { broker, events } = makeBroker();
    const opened = broker.openRequest({ toolName: "Bash", input: { command: "curl x" }, toolUseId: "toolu_1" });
    const { summary } = events[0] as { summary: string };

    broker.endToolUse("toolu_1");

    expect(events[1]).toEqual({
      type: "agent_permission_resolved",
      requestId: opened.requestId,
      behavior: "deny",
      callEnded: { summary, waitedMs: expect.any(Number) },
    });
    expect(broker.pendingCount).toBe(0);
    await expect(broker.poll(opened.requestId!, 5000)).resolves.toEqual({
      settled: true,
      decision: { behavior: "deny" },
    });
    expect(broker.resolve(opened.requestId!, { behavior: "allow" })).toBe(false);
  });

  it("endToolUse wakes a poll already holding for the answer", async () => {
    const { broker } = makeBroker();
    const opened = broker.openRequest({ toolName: "Bash", input: { command: "curl x" }, toolUseId: "toolu_1" });
    const poll = broker.poll(opened.requestId!, 5000);

    broker.endToolUse("toolu_1");

    await expect(poll).resolves.toEqual({ settled: true, decision: { behavior: "deny" } });
  });

  it("endToolUse leaves other calls' requests and an answered request alone", async () => {
    const { broker, events } = makeBroker();
    const answered = broker.openRequest({ toolName: "Write", input: { file_path: "a" }, toolUseId: "tu-a" });
    broker.openRequest({ toolName: "Write", input: { file_path: "b" }, toolUseId: "tu-b" });
    broker.resolve(answered.requestId!, { behavior: "allow" });
    const eventsBefore = events.length;

    broker.endToolUse("tu-a");
    broker.endToolUse("tu-unrelated");

    expect(events).toHaveLength(eventsBefore);
    expect(broker.pendingCount).toBe(2);
    await expect(broker.poll(answered.requestId!, 5000)).resolves.toEqual({
      settled: true,
      decision: { behavior: "allow" },
    });
  });

  it("request() denies and broadcasts when its signal aborts (the agent withdrew it)", async () => {
    const { broker, events } = makeBroker();
    const withdrawn = new AbortController();
    const decision = broker.request({ toolName: "shell", input: { command: "curl x" }, signal: withdrawn.signal });
    const { requestId, summary } = events[0] as { requestId: string; summary: string };

    withdrawn.abort();

    await expect(decision).resolves.toEqual({ behavior: "deny" });
    expect(events[1]).toEqual({
      type: "agent_permission_resolved",
      requestId,
      behavior: "deny",
      callEnded: { summary, waitedMs: expect.any(Number) },
    });
    expect(broker.pendingCount).toBe(0);
  });

  // docs/193-sensitive-file-permission req 8 — the card names the wait only as measured here.
  it("reports how long an unanswered request waited before its call ended", () => {
    vi.useFakeTimers();
    try {
      const { broker, events } = makeBroker();
      broker.openRequest({ toolName: "Bash", input: { command: "curl x" }, toolUseId: "toolu_1" });

      vi.advanceTimersByTime(1_800_000);
      broker.endToolUse("toolu_1");

      expect(events[1]).toMatchObject({ callEnded: { waitedMs: 1_800_000 } });
    } finally {
      vi.useRealTimers();
    }
  });

  it("an abort after the user answered changes nothing", async () => {
    const { broker, events } = makeBroker();
    const withdrawn = new AbortController();
    const decision = broker.request({ toolName: "shell", input: { command: "curl x" }, signal: withdrawn.signal });
    broker.resolve((events[0] as { requestId: string }).requestId, { behavior: "allow" });

    withdrawn.abort();

    await expect(decision).resolves.toEqual({ behavior: "allow" });
    expect(events.filter((e) => e.type === "agent_permission_resolved")).toHaveLength(1);
  });

  it("resolve() returns false for an unknown id (stale card)", () => {
    const { broker } = makeBroker();
    expect(broker.resolve("perm_missing", { behavior: "allow" })).toBe(false);
  });

  it("openRequest returns a requestId and poll holds until resolved (long-poll, Thread B)", async () => {
    const { broker, events } = makeBroker();
    const opened = broker.openRequest({ toolName: "Write", input: { file_path: ".npmrc" }, toolUseId: "tu" });
    expect(opened.requestId).toBeTruthy();
    expect(opened.immediate).toBeUndefined();
    expect(events).toHaveLength(1);
    expect(events[0].type).toBe("agent_permission_request");

    const poll = broker.poll(opened.requestId!, 5000);
    expect(broker.resolve(opened.requestId!, { behavior: "allow" })).toBe(true);
    await expect(poll).resolves.toEqual({ settled: true, decision: { behavior: "allow" } });
    expect(broker.pendingCount).toBe(0);
  });

  it("poll returns { settled: false } when the bounded hold elapses (request stays pending)", async () => {
    const { broker } = makeBroker();
    const opened = broker.openRequest({ toolName: "Write", input: { file_path: ".env" }, toolUseId: "tu" });
    await expect(broker.poll(opened.requestId!, 5)).resolves.toEqual({ settled: false });
    expect(broker.pendingCount).toBe(1);
  });

  it("says on the request event that a subagent made the call, and nothing for the main agent", () => {
    const { broker, events } = makeBroker();
    broker.openRequest({ toolName: "Write", input: { file_path: "a" }, toolUseId: "sub", subagent: "background" });
    broker.openRequest({ toolName: "Write", input: { file_path: "b" }, toolUseId: "main" });

    expect(events[0]).toMatchObject({ type: "agent_permission_request", subagent: "background" });
    expect(events[1]).not.toHaveProperty("subagent");
  });

  it("is idempotent on toolUseId — a duplicate open re-attaches to one card", () => {
    const { broker, events } = makeBroker();
    const a = broker.openRequest({ toolName: "Write", input: { file_path: ".npmrc" }, toolUseId: "dup" });
    const b = broker.openRequest({ toolName: "Write", input: { file_path: ".npmrc" }, toolUseId: "dup" });
    expect(b.requestId).toBe(a.requestId);
    expect(events).toHaveLength(1);
    expect(broker.pendingCount).toBe(1);
  });

  it("a distinct toolUseId opens its own card (real model retries aren't merged)", () => {
    const { broker, events } = makeBroker();
    broker.openRequest({ toolName: "Write", input: { file_path: ".npmrc" }, toolUseId: "one" });
    broker.openRequest({ toolName: "Write", input: { file_path: ".npmrc" }, toolUseId: "two" });
    expect(events).toHaveLength(2);
    expect(broker.pendingCount).toBe(2);
  });

  it("poll on an unknown id fails closed so the bridge stops looping", async () => {
    const { broker } = makeBroker();
    await expect(broker.poll("perm_missing", 5000)).resolves.toEqual({
      settled: true,
      decision: { behavior: "deny" },
    });
  });

  it("a poll arriving just after resolution still gets the decision", async () => {
    const { broker } = makeBroker();
    const opened = broker.openRequest({ toolName: "Write", input: { file_path: ".npmrc" }, toolUseId: "tu" });
    broker.resolve(opened.requestId!, { behavior: "deny", message: "nope" });
    await expect(broker.poll(opened.requestId!, 5000)).resolves.toEqual({
      settled: true,
      decision: { behavior: "deny", message: "nope" },
    });
    expect(broker.pendingCount).toBe(0);
  });

  it("lists only the requests still waiting for an answer", () => {
    const { broker } = makeBroker();
    const waiting = broker.openRequest({ toolName: "Bash", input: { command: "curl x" }, toolUseId: "tu-1" });
    const answered = broker.openRequest({ toolName: "Bash", input: { command: "curl y" }, toolUseId: "tu-2" });
    broker.openRequest({ toolName: "Bash", input: { command: "curl z" }, toolUseId: "tu-3" });

    broker.resolve(answered.requestId!, { behavior: "allow" });
    broker.endToolUse("tu-3");

    // The answered one stays held until its poll collects the decision.
    expect(broker.pendingCount).toBe(2);
    expect(broker.unansweredIds).toEqual([waiting.requestId]);
  });

  it("auto-allows ShipIt-handled interrupt tools without surfacing a card", async () => {
    for (const toolName of ["AskUserQuestion", "ExitPlanMode"]) {
      const { broker, events } = makeBroker();
      const decision = await broker.request({ toolName, input: {} });
      expect(decision).toEqual({ behavior: "allow" });
      expect(events).toHaveLength(0);
      expect(broker.pendingCount).toBe(0);
    }
  });
});

describe("PermissionBroker — questions and plans inside a Code Mode program (docs/341-code-mode-setting req 10)", () => {
  const CALL = "toolu_cc_1";

  it("holds the call until its result arrives, then denies it", async () => {
    const broker = new PermissionBroker({ broadcast: () => undefined });
    for (const toolName of ["AskUserQuestion", "ExitPlanMode"]) {
      let settled = false;
      const held = broker.holdCodeModeCall(toolName, CALL)!;
      void held.finally(() => { settled = true; });
      await Promise.resolve();
      expect(settled).toBe(false);
      broker.endToolUse(CALL);
      expect((await held).behavior).toBe("deny");
    }
  });

  it("denies it when the process ends", async () => {
    const interruptAgent = vi.fn();
    const broker = new PermissionBroker({ broadcast: () => undefined, interruptAgent });
    const held = broker.holdCodeModeCall("ExitPlanMode", CALL, 5)!;
    broker.clearPending();
    expect((await held).behavior).toBe("deny");
    await new Promise((r) => setTimeout(r, 15));
    expect(interruptAgent).not.toHaveBeenCalled();
  });

  it("interrupts the agent when nothing else did, and answers only once the call ended", async () => {
    const interruptAgent = vi.fn();
    const broker = new PermissionBroker({ broadcast: () => undefined, interruptAgent });
    let settled = false;
    const held = broker.holdCodeModeCall("ExitPlanMode", CALL, 5)!;
    void held.finally(() => { settled = true; });
    await vi.waitFor(() => { expect(interruptAgent).toHaveBeenCalledTimes(1); });
    expect(settled).toBe(false);
    broker.endToolUse(CALL);
    expect((await held).behavior).toBe("deny");
  });

  it("does not interrupt the next turn, and keeps holding a program that outlives its turn", async () => {
    const interruptAgent = vi.fn();
    const broker = new PermissionBroker({ broadcast: () => undefined, interruptAgent });
    let settled = false;
    void broker.holdCodeModeCall("AskUserQuestion", CALL, 5)!.finally(() => { settled = true; });
    broker.endTurn();
    await new Promise((r) => setTimeout(r, 15));
    expect(interruptAgent).not.toHaveBeenCalled();
    expect(settled).toBe(false);
    broker.clearPending();
  });

  it("joins a retried request to the hold", () => {
    const broker = new PermissionBroker({ broadcast: () => undefined });
    const held = broker.holdCodeModeCall("ExitPlanMode", CALL);
    expect(broker.holdCodeModeCall("ExitPlanMode", CALL)).toBe(held);
    broker.clearPending();
  });

  it("holds no other call", () => {
    const broker = new PermissionBroker({ broadcast: () => undefined });
    expect(broker.holdCodeModeCall("AskUserQuestion", "toolu_01abc")).toBeUndefined();
    expect(broker.holdCodeModeCall("AskUserQuestion", undefined)).toBeUndefined();
    expect(broker.holdCodeModeCall("Write", CALL)).toBeUndefined();
  });
});
