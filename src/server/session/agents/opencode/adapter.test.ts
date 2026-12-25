import { ensureManagedOpenCodeData, openCodeAccessToken, writeOpenCodeAccount, OPENCODE_ACCOUNT_MARKER } from "../../../shared/opencode-account.js";

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ChildProcess } from "node:child_process";
import { OpencodeAdapter } from "./adapter.js";
import type { AgentEvent, AgentRunParams } from "../agent-process.js";

vi.mock("../../../shared/kill-child.js", async (importOriginal) => {
  // eslint-disable-next-line no-restricted-syntax -- the mock factory's signature requires the inline import type
  const real = await importOriginal<typeof import("../../../shared/kill-child.js")>();
  return { ...real, killProcessTree: vi.fn(real.killProcessTree) };
});
import { killProcessTree } from "../../../shared/kill-child.js";

class FakeChild extends EventEmitter {
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  stdin = {
    writable: true,
    written: "" as string,
    write(data: string) {
      this.written += data;
      return true;
    },
    end: vi.fn(),
    on: vi.fn(),
  };
  pid = 4242;
  killed = false;
  kill = vi.fn(() => {
    this.killed = true;
    return true;
  });

  emitStdout(lines: string[]): void {
    this.stdout.emit("data", Buffer.from(`${lines.join("\n")}\n`));
  }

  close(code: number | null, signal: string | null = null): void {
    this.emit("close", code, signal);
  }
}

// CLI 1.18.15 capture (2026-08-16), with shortened session/message IDs.
const SESSION = "ses_ff550b5c6ffei9GXdIgdXXVuAD";
const CAPTURED = [
  `{"type":"step_start","timestamp":1786885656568,"sessionID":"${SESSION}","part":{"id":"prt_1","messageID":"msg_1","sessionID":"${SESSION}","type":"step-start"}}`,
  `{"type":"tool_use","timestamp":1786885657565,"sessionID":"${SESSION}","part":{"type":"tool","tool":"write","callID":"call_00_ztuU","state":{"status":"completed","input":{"filePath":"/tmp/sandbox/hello.txt","content":"hi"},"output":"Wrote file successfully.","metadata":{"filepath":"/tmp/sandbox/hello.txt","exists":false},"title":"tmp/sandbox/hello.txt","time":{"start":1786885657550,"end":1786885657562}},"id":"prt_2","sessionID":"${SESSION}","messageID":"msg_1"}}`,
  `{"type":"step_finish","timestamp":1786885657617,"sessionID":"${SESSION}","part":{"id":"prt_3","reason":"tool-calls","messageID":"msg_1","sessionID":"${SESSION}","type":"step-finish","tokens":{"total":7409,"input":41,"output":72,"reasoning":0,"cache":{"write":0,"read":7296}},"cost":0.0000463288}}`,
  `{"type":"step_start","timestamp":1786885659290,"sessionID":"${SESSION}","part":{"id":"prt_4","messageID":"msg_2","sessionID":"${SESSION}","type":"step-start"}}`,
  `{"type":"text","timestamp":1786885659860,"sessionID":"${SESSION}","part":{"id":"prt_5","messageID":"msg_2","sessionID":"${SESSION}","type":"text","text":"Its content is \`hi\`.","time":{"start":1786885659692,"end":1786885659842}}}`,
  `{"type":"step_finish","timestamp":1786885659860,"sessionID":"${SESSION}","part":{"id":"prt_6","reason":"stop","messageID":"msg_2","sessionID":"${SESSION}","type":"step-finish","tokens":{"total":7543,"input":113,"output":6,"reasoning":0,"cache":{"write":0,"read":7424}},"cost":0.0000382872}}`,
];

// Real capture of the fatal-error shape (401 against a recorder endpoint).
const ERROR_EVENT = `{"type":"error","timestamp":1786886419607,"sessionID":"${SESSION}","error":{"name":"APIError","data":{"message":"bad key","statusCode":401,"isRetryable":false}}}`;

function makeAdapter(): { adapter: OpencodeAdapter; child: FakeChild; events: AgentEvent[] } {
  const child = new FakeChild();
  const adapter = new OpencodeAdapter({ liveToolStarts: false, spawnFn: () => child as unknown as ChildProcess });
  const events: AgentEvent[] = [];
  adapter.on("event", (e) => events.push(e));
  return { adapter, child, events };
}

const RUN_PARAMS: AgentRunParams = { prompt: "create hello.txt", cwd: "/tmp" };

// The adapter writes XDG state even with a fake CLI; isolate it from real credentials.
let testHome: string;
beforeEach(() => {
  testHome = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-adapter-test-"));
  vi.stubEnv("AGENT_HOME", testHome);
});
afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(testHome, { recursive: true, force: true });
});

describe("OpencodeAdapter", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("names the turn's model at init, so the context dial is set when the turn starts", () => {
    const { adapter, child, events } = makeAdapter();
    adapter.run({ ...RUN_PARAMS, model: "gpt-6.3-astra" });
    child.emitStdout(CAPTURED);
    child.close(0);
    expect(events[0]).toMatchObject({ type: "agent_init", agentId: "opencode", model: "gpt-6.3-astra" });
  });

  it("maps a full captured turn and synthesizes the terminal result from exit", () => {
    const { adapter, child, events } = makeAdapter();
    adapter.run(RUN_PARAMS);
    expect(child.stdin.written).toBe("create hello.txt");

    child.emitStdout(CAPTURED);
    child.close(0);

    const types = events.map((e) => e.type);
    expect(types[0]).toBe("agent_init");
    const init = events[0];
    if (init.type === "agent_init") {
      expect(init.sessionId).toBe(SESSION);
      expect(init.agentId).toBe("opencode");
      expect(init.model).toBeUndefined();
    }

    const assistantToolUse = events.find(
      (e) => e.type === "agent_assistant" && e.content.some((b) => b.type === "tool_use"),
    );
    expect(assistantToolUse).toBeDefined();
    if (assistantToolUse?.type === "agent_assistant") {
      const block = assistantToolUse.content.find((b) => b.type === "tool_use");
      if (block?.type === "tool_use") {
        expect(block.name).toBe("Write");
        expect(block.input).toEqual({ file_path: "/tmp/sandbox/hello.txt", content: "hi" });
      }
    }
    const toolResult = events.find((e) => e.type === "agent_tool_result");
    expect(toolResult).toBeDefined();

    const result = events.at(-1);
    expect(result?.type).toBe("agent_result");
    if (result?.type === "agent_result") {
      expect(result.status).toBe("success");
      expect(result.sessionId).toBe(SESSION);
      expect(result.tokens).toEqual({
        input: 41 + 113,
        output: 72 + 6,
        cacheRead: 7296 + 7424,
        cacheWrite: 0,
      });
      expect(result.contextTokens).toBe(113 + 0 + 7424 + 0);
      expect(result.cost?.totalUsd).toBeCloseTo(0.0000463288 + 0.0000382872, 10);
    }
  });

  it("lists each step once, within the totals (docs/329-tiered-model-pricing)", () => {
    const { adapter, child, events } = makeAdapter();
    adapter.run(RUN_PARAMS);
    child.emitStdout(CAPTURED);
    child.close(0);

    const result = events.at(-1);
    if (result?.type !== "agent_result") throw new Error("no result");
    expect(result.requests).toEqual([
      { input: 41, output: 72, cacheRead: 7296, cacheWrite: 0 },
      { input: 113, output: 6, cacheRead: 7424, cacheWrite: 0 },
    ]);
    const requests = result.requests ?? [];
    const sum = (field: "input" | "output" | "cacheRead" | "cacheWrite") =>
      requests.reduce((n, r) => n + (r[field] ?? 0), 0);
    expect(sum("input")).toBeLessThanOrEqual(result.tokens!.input);
    expect(sum("output")).toBeLessThanOrEqual(result.tokens!.output);
    expect(sum("cacheRead")).toBeLessThanOrEqual(result.tokens!.cacheRead ?? 0);
    expect(sum("cacheWrite")).toBeLessThanOrEqual(result.tokens!.cacheWrite ?? 0);
  });

  it("bills reasoning tokens as output and leaves them out of the prompt size", () => {
    const step = `{"type":"step_finish","sessionID":"${SESSION}","part":{"type":"step-finish","reason":"stop","tokens":{"input":100,"output":20,"reasoning":300,"cache":{"write":50,"read":9000}}}}`;
    const { adapter, child, events } = makeAdapter();
    adapter.run(RUN_PARAMS);
    child.emitStdout([step]);
    child.close(0);

    const result = events.at(-1);
    if (result?.type !== "agent_result") throw new Error("no result");
    expect(result.tokens).toEqual({ input: 100, output: 320, cacheRead: 9000, cacheWrite: 50 });
    expect(result.contextTokens).toBe(100 + 9000 + 50);
    expect(result.requests).toEqual([{ input: 100, output: 320, cacheRead: 9000, cacheWrite: 50 }]);
  });

  it("unwraps the task result wrapper on the emitted tool result (planning#434 wiring)", () => {
    const taskLine = `{"type":"tool_use","timestamp":1786885657565,"sessionID":"${SESSION}","part":{"type":"tool","tool":"task","callID":"call_00_task1","state":{"status":"completed","input":{"description":"Count files in repo root","prompt":"Count the files.","subagent_type":"general"},"output":"<task id=\\"ses_8f214c2af\\" state=\\"completed\\">\\n<task_result>\\n11\\n</task_result>\\n</task>"},"id":"prt_t","sessionID":"${SESSION}","messageID":"msg_1"}}`;
    const { adapter, child, events } = makeAdapter();
    adapter.run(RUN_PARAMS);

    child.emitStdout([taskLine]);

    const toolResult = events.find((e) => e.type === "agent_tool_result");
    expect(toolResult).toBeDefined();
    if (toolResult?.type === "agent_tool_result") {
      const block = toolResult.content[0] as { type: string; content: string };
      expect(block.type).toBe("tool_result");
      expect(block.content).toBe("11");
    }
  });

  it("REQ 4: a stream truncated before its final step_finish still terminates with a correct result", () => {
    const { adapter, child, events } = makeAdapter();
    adapter.run(RUN_PARAMS);

    child.emitStdout(CAPTURED.slice(0, 3));
    child.close(0);

    const result = events.at(-1);
    expect(result?.type).toBe("agent_result");
    if (result?.type === "agent_result") {
      expect(result.status).toBe("success");
      expect(result.sessionId).toBe(SESSION);
      expect(result.tokens).toEqual({ input: 41, output: 72, cacheRead: 7296, cacheWrite: 0 });
    }
  });

  it("a stream with NO events at all synthesizes an error result carrying the exit code", () => {
    const { adapter, child, events } = makeAdapter();
    adapter.run({ ...RUN_PARAMS, sessionId: "ses_resume_me" });

    child.close(1);

    const result = events.at(-1);
    expect(result?.type).toBe("agent_result");
    if (result?.type === "agent_result") {
      expect(result.status).toBe("error");
      expect(result.sessionId).toBe("ses_resume_me");
      expect(result.error).toContain("exited with code 1");
    }
  });

  it("treats the error event as terminal: kills the hanging process and fails the turn", () => {
    const { adapter, child, events } = makeAdapter();
    adapter.run(RUN_PARAMS);

    child.emitStdout([CAPTURED[0], ERROR_EVENT]);
    vi.advanceTimersByTime(3_000);
    expect(child.kill).toHaveBeenCalled();

    child.close(143);
    const result = events.at(-1);
    expect(result?.type).toBe("agent_result");
    if (result?.type === "agent_result") {
      expect(result.status).toBe("error");
      expect(result.error).toBe("bad key");
    }
    const done = vi.fn();
    adapter.on("done", done);
  });

  it("kills a CLI that survives its own final step_finish, and the turn still succeeds", () => {
    const { adapter, child, events } = makeAdapter();
    adapter.run(RUN_PARAMS);

    child.emitStdout(CAPTURED);
    expect(child.kill).not.toHaveBeenCalled();
    vi.advanceTimersByTime(6_000);
    expect(child.kill).toHaveBeenCalled();
    expect(vi.mocked(killProcessTree)).toHaveBeenCalledWith(
      child,
      "SIGTERM",
      expect.objectContaining({ label: "opencode" }),
    );

    child.close(143);
    const result = events.at(-1);
    expect(result?.type).toBe("agent_result");
    if (result?.type === "agent_result") {
      expect(result.status).toBe("success");
      expect(result.error).toBeUndefined();
    }
  });

  it("a mid-turn step_start cancels the armed stop-kill (the 'final' guess was wrong)", () => {
    const { adapter, child } = makeAdapter();
    adapter.run(RUN_PARAMS);

    child.emitStdout(CAPTURED.slice(0, 6));
    child.emitStdout([CAPTURED[3]]);
    vi.advanceTimersByTime(6_000);
    expect(child.kill).not.toHaveBeenCalled();
  });

  it("a signal death mid-turn emits NO result, so the orchestrator settles it as interrupted", () => {
    const { adapter, child, events } = makeAdapter();
    adapter.run(RUN_PARAMS);
    child.emitStdout(CAPTURED.slice(0, 3));
    adapter.interrupt();
    child.close(null, "SIGTERM");
    expect(events.some((e) => e.type === "agent_result")).toBe(false);
  });

  it("reports a non-zero exit code when a signal killed the CLI", () => {
    const { adapter, child } = makeAdapter();
    const done: number[] = [];
    adapter.on("done", (code) => done.push(code));
    adapter.run(RUN_PARAMS);
    child.emitStdout(CAPTURED.slice(0, 2));
    child.close(null, "SIGKILL");
    expect(done).toEqual([137]);
  });

  it("keeps a character that two chunks of stdout or stderr hold", () => {
    const { adapter, child, events } = makeAdapter();
    const logs: string[] = [];
    adapter.on("log", (_source, text) => logs.push(text));
    adapter.run(RUN_PARAMS);
    const line = CAPTURED[4]!.replace("Its content is `hi`.", "日本語 é 🎉");
    for (const byte of Buffer.from(`${line}\n`)) child.stdout.emit("data", Buffer.from([byte]));
    for (const byte of Buffer.from("échec\n")) child.stderr.emit("data", Buffer.from([byte]));
    expect(events.at(-1)).toMatchObject({ type: "agent_assistant", content: [{ type: "text", text: "日本語 é 🎉" }] });
    expect(logs).toContain("échec");
  });

  it("but a signal death AFTER the final step_finish is the adapter's own stop-kill — still success", () => {
    const { adapter, child, events } = makeAdapter();
    adapter.run(RUN_PARAMS);
    child.emitStdout(CAPTURED);
    vi.advanceTimersByTime(6_000);
    child.close(null, "SIGTERM");
    const result = events.at(-1);
    expect(result?.type).toBe("agent_result");
    if (result?.type === "agent_result") expect(result.status).toBe("success");
  });

  it("a stale interrupt escalation never kills the NEXT turn's process", () => {
    const child1 = new FakeChild();
    const child2 = new FakeChild();
    const children = [child1, child2];
    const adapter = new OpencodeAdapter({ liveToolStarts: false, spawnFn: () => children.shift() as unknown as ChildProcess });
    adapter.run(RUN_PARAMS);
    adapter.interrupt();
    child1.close(null, "SIGINT");
    adapter.run(RUN_PARAMS);
    vi.advanceTimersByTime(6_000);
    expect(child2.kill).not.toHaveBeenCalled();
  });

  it("exit 0 with no events at all emits NO result (silent zero-output turn)", () => {
    const { adapter, child, events } = makeAdapter();
    adapter.run(RUN_PARAMS);
    child.close(0);
    expect(events.some((e) => e.type === "agent_result")).toBe(false);
  });

  it("emits done after the synthesized result so the drain sees a committed turn", () => {
    const { adapter, child } = makeAdapter();
    const order: string[] = [];
    adapter.on("event", (e) => {
      if (e.type === "agent_result") order.push("result");
    });
    adapter.on("done", () => order.push("done"));
    adapter.run(RUN_PARAMS);
    child.emitStdout(CAPTURED);
    child.close(0);
    expect(order).toEqual(["result", "done"]);
  });

  it("splits buffered chunks on line boundaries (block-buffered stdout arrives in one flush)", () => {
    const { adapter, child, events } = makeAdapter();
    adapter.run(RUN_PARAMS);
    child.stdout.emit("data", Buffer.from(`${CAPTURED.join("\n")}\n`));
    child.close(0);
    expect(events.filter((e) => e.type === "agent_assistant").length).toBeGreaterThanOrEqual(2);
    expect(events.at(-1)?.type).toBe("agent_result");
  });

  it("delivers the Zen key through the provider block, never the CLI's own name (docs/272)", () => {
    vi.stubEnv("OPENCODE_ZEN_API_KEY", "sk-zen-secret");
    vi.stubEnv("OPENCODE_API_KEY", "sk-ambient-vendor-key");
    let spawnEnv: Record<string, string> = {};
    const child = new FakeChild();
    const adapter = new OpencodeAdapter({
      liveToolStarts: false,
      spawnFn: (_cmd, _args, opts) => {
        spawnEnv = (opts?.env ?? {}) as Record<string, string>;
        return child as unknown as ChildProcess;
      },
    });
    adapter.run({
      ...RUN_PARAMS,
      model: "glm-5.2",
      serviceRouting: {
        serviceId: "opencode",
        serviceName: "OpenCode",
        billingMode: "key",
        style: "openai-chat-completions",
        baseUrl: "https://opencode.ai/zen/v1",
        credentialSourceEnv: "OPENCODE_ZEN_API_KEY",
        credentialTarget: { kind: "env", name: "OPENCODE_PROVIDER_API_KEY" },
      },
    });
    expect(spawnEnv.OPENCODE_PROVIDER_API_KEY).toBe("sk-zen-secret");
    expect(spawnEnv.OPENCODE_API_KEY).toBeUndefined();
    child.close(0);
  });

  it("prefers a per-spawn homeDir over the resolver for the CLI's HOME", () => {
    const spawnHome = fs.mkdtempSync(path.join(os.tmpdir(), "oc-spawn-home-"));
    try {
      let spawnEnv: Record<string, string> = {};
      const child = new FakeChild();
      const adapter = new OpencodeAdapter({
      liveToolStarts: false,
        resolveHome: () => "/credentials/provider-accounts/opencode/acct-a",
        spawnFn: (_cmd, _args, opts) => {
          spawnEnv = (opts?.env ?? {}) as Record<string, string>;
          return child as unknown as ChildProcess;
        },
      });
      adapter.run({ ...RUN_PARAMS, homeDir: spawnHome });
      expect(spawnEnv.HOME).toBe(spawnHome);
      expect(fs.existsSync(path.join(spawnHome, ".local", "share", "opencode"))).toBe(true);
      child.close(0);
    } finally {
      fs.rmSync(spawnHome, { recursive: true, force: true });
    }
  });

  it("refuses to spawn against routing it cannot express, instead of misrouting", () => {
    const { adapter, events } = makeAdapter();
    const errors: Error[] = [];
    adapter.on("error", (e) => errors.push(e));
    adapter.run({
      ...RUN_PARAMS,
      model: "gemini-3-pro",
      serviceRouting: {
        serviceId: "google",
        serviceName: "Google",
        billingMode: "key",
        style: "gemini-generate-content",
        baseUrl: "https://generativelanguage.googleapis.com",
        credentialSourceEnv: "GEMINI_API_KEY",
        credentialTarget: { kind: "env", name: "OPENCODE_PROVIDER_API_KEY" },
      },
    });
    expect(errors).toHaveLength(1);
    expect(errors[0].message).toContain("gemini-generate-content");
    expect(events).toHaveLength(0);
  });

  it("shapes an openai-responses routing onto the Responses provider rather than refusing it (docs/310 req 1)", () => {
    vi.stubEnv("OPENAI_API_KEY", "sk-openai-secret");
    let spawnEnv: Record<string, string> = {};
    const child = new FakeChild();
    const adapter = new OpencodeAdapter({
      liveToolStarts: false,
      spawnFn: (_cmd, _args, opts) => {
        spawnEnv = (opts?.env ?? {}) as Record<string, string>;
        return child as unknown as ChildProcess;
      },
    });
    const errors: Error[] = [];
    adapter.on("error", (e) => errors.push(e));
    adapter.run({
      ...RUN_PARAMS,
      model: "gpt-6-astra",
      serviceRouting: {
        serviceId: "openai",
        serviceName: "OpenAI",
        billingMode: "key",
        style: "openai-responses",
        baseUrl: "https://api.openai.com/v1",
        credentialSourceEnv: "OPENAI_API_KEY",
        credentialTarget: { kind: "env", name: "OPENCODE_PROVIDER_API_KEY" },
      },
    });
    expect(errors).toEqual([]);
    expect(spawnEnv.OPENCODE_PROVIDER_API_KEY).toBe("sk-openai-secret");
    // @ai-sdk/openai-compatible would post to /chat/completions instead.
    expect(JSON.parse(fs.readFileSync(spawnEnv.OPENCODE_CONFIG, "utf8"))).toMatchObject({
      provider: { shipit: { npm: "@ai-sdk/openai", options: { baseURL: "https://api.openai.com/v1" } } },
    });
  });
});

describe("OpencodeAdapter — compaction (docs/276)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  const COMPACT_PARAMS: AgentRunParams = {
    prompt: "/compact",
    cwd: "/workspace",
    sessionId: SESSION,
    model: "anthropic/claude-sonnet-4",
    compact: true,
  };

  it("never spawns `opencode run` — the trigger is not a turn", () => {
    const child = new FakeChild();
    const spawned: string[][] = [];
    const adapter = new OpencodeAdapter({
      liveToolStarts: false,
      spawnFn: (_cmd, args) => {
        spawned.push(args);
        return child as unknown as ChildProcess;
      },
    });
    adapter.run(COMPACT_PARAMS);
    expect(spawned).toHaveLength(1);
    expect(spawned[0][0]).toBe("serve");
    expect(spawned[0]).not.toContain("run");
  });

  // The one-shot executor settles the turn only on done (planning#644).
  function recordTerminals(adapter: OpencodeAdapter): string[] {
    const order: string[] = [];
    adapter.on("event", (e) => {
      if (e.type === "agent_result") order.push(`result:${e.status}`);
    });
    adapter.on("done", (code) => order.push(`done:${code}`));
    return order;
  }

  it("settles the turn with an error when there is no session to compact", () => {
    const { adapter, events } = makeAdapter();
    const order = recordTerminals(adapter);
    adapter.run({ ...COMPACT_PARAMS, sessionId: undefined });
    const result = events.filter((e) => e.type === "agent_result");
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ status: "error" });
    expect((result[0] as { error: string }).error).toMatch(/has not run a turn yet/);
    expect(order).toEqual(["result:error", "done:1"]);
  });

  it("settles the turn with an error when no model is selected", () => {
    const { adapter, events } = makeAdapter();
    const order = recordTerminals(adapter);
    adapter.run({ ...COMPACT_PARAMS, model: undefined });
    const result = events.filter((e) => e.type === "agent_result");
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ status: "error" });
    expect((result[0] as { error: string }).error).toMatch(/no model is selected/);
    expect(order).toEqual(["result:error", "done:1"]);
  });

  it("emits started -> compacted -> success result on the happy path", async () => {
    vi.useRealTimers();
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({ ok: true, status: 200, text: () => Promise.resolve("true") }),
    );
    const child = new FakeChild();
    const { adapter, events } = {
      adapter: new OpencodeAdapter({ liveToolStarts: false, spawnFn: () => child as unknown as ChildProcess }),
      events: [] as AgentEvent[],
    };
    adapter.on("event", (e) => events.push(e));
    const order = recordTerminals(adapter);
    adapter.run(COMPACT_PARAMS);
    child.stdout.emit("data", Buffer.from("opencode server listening on http://127.0.0.1:4096\n"));
    await vi.waitFor(() => expect(events.some((e) => e.type === "agent_result")).toBe(true));

    expect(events.map((e) => e.type)).toEqual([
      "agent_compaction_started",
      "agent_compacted",
      "agent_result",
    ]);
    expect(events[1]).toEqual({ type: "agent_compacted", trigger: "manual" });
    expect(events[2]).toMatchObject({ status: "success", sessionId: SESSION });
    expect(order).toEqual(["result:success", "done:0"]);
  });

  it("reports a failed compaction as a failed RESULT, never a compacted card", async () => {
    vi.useRealTimers();
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({ ok: false, status: 503, text: () => Promise.resolve("not available yet") }),
    );
    const child = new FakeChild();
    const events: AgentEvent[] = [];
    const adapter = new OpencodeAdapter({ liveToolStarts: false, spawnFn: () => child as unknown as ChildProcess });
    adapter.on("event", (e) => events.push(e));
    const order = recordTerminals(adapter);
    adapter.run(COMPACT_PARAMS);
    child.stdout.emit("data", Buffer.from("opencode server listening on http://127.0.0.1:4096\n"));
    await vi.waitFor(() => expect(events.some((e) => e.type === "agent_result")).toBe(true));

    expect(events.some((e) => e.type === "agent_compacted")).toBe(false);
    const result = events.find((e) => e.type === "agent_result");
    expect(result).toMatchObject({ status: "error" });
    expect((result as { error: string }).error).toMatch(/Compaction failed.*503/s);
    expect(order).toEqual(["result:error", "done:1"]);
  });

  it("kill() stops the transient server, which settles the turn exactly once", async () => {
    vi.useRealTimers();
    let rejectFetch: ((e: Error) => void) | undefined;
    vi.stubGlobal("fetch", vi.fn(() => new Promise((_res, rej) => { rejectFetch = rej; })));
    const child = new FakeChild();
    const events: AgentEvent[] = [];
    const adapter = new OpencodeAdapter({ liveToolStarts: false, spawnFn: () => child as unknown as ChildProcess });
    adapter.on("event", (e) => events.push(e));
    const order = recordTerminals(adapter);
    adapter.run(COMPACT_PARAMS);
    child.stdout.emit("data", Buffer.from("opencode server listening on http://127.0.0.1:4096\n"));
    await vi.waitFor(() => expect(fetch).toHaveBeenCalled());

    adapter.kill();
    expect(child.kill).toHaveBeenCalled();

    rejectFetch?.(new Error("socket hang up"));
    await vi.waitFor(() => expect(events.some((e) => e.type === "agent_result")).toBe(true));
    expect(events.filter((e) => e.type === "agent_result")).toHaveLength(1);
    expect(events.some((e) => e.type === "agent_compacted")).toBe(false);
    expect(order).toEqual(["result:error", "done:1"]);
  });

  it("interrupt() stops the transient server too", async () => {
    vi.useRealTimers();
    vi.stubGlobal("fetch", vi.fn(() => new Promise(() => { /* never settles */ })));
    const child = new FakeChild();
    const adapter = new OpencodeAdapter({ liveToolStarts: false, spawnFn: () => child as unknown as ChildProcess });
    adapter.run(COMPACT_PARAMS);
    child.stdout.emit("data", Buffer.from("opencode server listening on http://127.0.0.1:4096\n"));
    await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
    adapter.interrupt();
    expect(child.kill).toHaveBeenCalled();
  });

  describe("stall deadline", () => {
    const DEADLINE_MS = 45 * 60_000;
    const homes: string[] = [];
    afterEach(() => {
      for (const home of homes.splice(0)) fs.rmSync(home, { recursive: true, force: true });
    });

    function tempHome(withLog: boolean): { home: string; logFile: string } {
      const home = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-stall-"));
      homes.push(home);
      const logDir = path.join(home, ".local", "share", "opencode", "shipit-data", "opencode", "log");
      if (withLog) fs.mkdirSync(logDir, { recursive: true });
      return { home, logFile: path.join(logDir, "run.log") };
    }

    it("ends a turn that never produced output and never exited", () => {
      const { adapter, child, events } = makeAdapter();
      const { home } = tempHome(false);
      adapter.run({ ...RUN_PARAMS, homeDir: home });

      vi.advanceTimersByTime(DEADLINE_MS);
      expect(child.kill).toHaveBeenCalled();

      child.close(null, "SIGTERM");
      const result = events.at(-1);
      expect(result?.type).toBe("agent_result");
      expect(result).toMatchObject({ status: "error" });
      if (result?.type === "agent_result") {
        expect(result.error).toMatch(/no output and showed no activity/);
      }
    });

    it("postpones on a log heartbeat, and still fires once that goes stale", () => {
      const { adapter, child } = makeAdapter();
      const { home, logFile } = tempHome(true);
      adapter.run({ ...RUN_PARAMS, homeDir: home });

      const beat = new Date(Date.now() + 60_000);
      fs.writeFileSync(logFile, "working");
      fs.utimesSync(logFile, beat, beat);

      vi.advanceTimersByTime(DEADLINE_MS);
      expect(child.kill).not.toHaveBeenCalled();

      vi.advanceTimersByTime(61_000);
      expect(child.kill).toHaveBeenCalled();
    });

    it("re-arms on output, so a turn still producing events is never cut short", () => {
      const { adapter, child } = makeAdapter();
      const { home } = tempHome(false);
      adapter.run({ ...RUN_PARAMS, homeDir: home });

      vi.advanceTimersByTime(DEADLINE_MS - 60_000);
      child.emitStdout([CAPTURED[0]]);
      vi.advanceTimersByTime(DEADLINE_MS - 60_000);
      expect(child.kill).not.toHaveBeenCalled();
    });

    it("never turns a user interrupt into a stall failure", () => {
      const { adapter, child, events } = makeAdapter();
      const { home } = tempHome(false);
      adapter.run({ ...RUN_PARAMS, homeDir: home });

      vi.advanceTimersByTime(DEADLINE_MS - 1_000);
      adapter.interrupt();
      vi.advanceTimersByTime(10 * 60_000);

      child.close(null, "SIGTERM");
      expect(events.some((e) => e.type === "agent_result")).toBe(false);
    });

    it("carries no stall state into the next turn on a reused adapter", () => {
      const children = [new FakeChild(), new FakeChild()];
      let spawned = 0;
      const adapter = new OpencodeAdapter({
      liveToolStarts: false,
        spawnFn: () => children[spawned++] as unknown as ChildProcess,
      });
      const events: AgentEvent[] = [];
      adapter.on("event", (e) => events.push(e));
      const { home } = tempHome(false);

      adapter.run({ ...RUN_PARAMS, homeDir: home });
      vi.advanceTimersByTime(DEADLINE_MS);
      children[0].close(null, "SIGTERM");
      expect(events.filter((e) => e.type === "agent_result")).toHaveLength(1);

      events.length = 0;
      adapter.run({ ...RUN_PARAMS, homeDir: home });
      vi.advanceTimersByTime(DEADLINE_MS - 1_000);
      children[1].emitStdout(CAPTURED);
      children[1].close(0);

      expect(children[1].kill).not.toHaveBeenCalled();
      const result = events.at(-1);
      expect(result).toMatchObject({ type: "agent_result", status: "success" });
      if (result?.type === "agent_result") expect(result.error).toBeUndefined();
    });
  });

  it("no-ops a mid-turn compact() instead of throwing", () => {
    const child = new FakeChild();
    const errors: Error[] = [];
    const adapter = new OpencodeAdapter({ liveToolStarts: false, spawnFn: () => child as unknown as ChildProcess });
    adapter.on("error", (e) => errors.push(e));
    expect(() => adapter.compact()).not.toThrow();
    expect(errors).toHaveLength(0);
  });
});


describe("OpenCode ChatGPT account route", () => {
  beforeEach(() => { vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("", { status: 503 }))); });
  afterEach(() => { vi.unstubAllGlobals(); });
  const routing = { serviceId: "openai", serviceName: "OpenAI", billingMode: "sub", style: "openai-responses", baseUrl: "https://api.openai.com/v1", credentialTarget: { kind: "openai-chatgpt", accountId: "account-a" } } as const;
  function provision(home: string) {
    const data = ensureManagedOpenCodeData(home);
    const access_token = `e30.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600, "https://api.openai.com/auth": { chatgpt_account_id: "external-a" } })).toString("base64url")}.test`;
    writeOpenCodeAccount(data, openCodeAccessToken({ tokens: { access_token, refresh_token: "never-copy" } }));
    fs.writeFileSync(path.join(data, OPENCODE_ACCOUNT_MARKER), JSON.stringify({ accountId: "account-a" }));
    return data;
  }
  it("makes no subscription usage request for an API-key route", () => {
    vi.stubEnv("OPENAI_API_KEY", "test-key");
    const { adapter, child } = makeAdapter();
    adapter.run({ ...RUN_PARAMS, model: "gpt-5.5", serviceRouting: {
      serviceId: "openai", serviceName: "OpenAI", billingMode: "key", style: "openai-responses",
      baseUrl: "https://api.openai.com/v1", credentialSourceEnv: "OPENAI_API_KEY",
      credentialTarget: { kind: "env", name: "OPENCODE_PROVIDER_API_KEY" },
    } });
    child.close(0);
    expect(fetch).not.toHaveBeenCalled();
    adapter.kill();
  });

  it("does not fetch limits for a locally rejected compaction request", () => {
    provision(testHome);
    const { adapter, events } = makeAdapter();
    adapter.run({ ...RUN_PARAMS, model: "gpt-5.5", serviceRouting: routing, compact: true });
    expect(events.at(-1)).toMatchObject({ type: "agent_result", status: "error" });
    expect(fetch).not.toHaveBeenCalled();
    adapter.kill();
  });

  it("reports limits before compaction settles", async () => {
    provision(testHome);
    vi.stubGlobal("fetch", vi.fn().mockImplementation(async (url: string) => url.includes("/wham/usage")
      ? Response.json({ rate_limit: { primary_window: { used_percent: 42, limit_window_seconds: 18000, reset_at: 2000000000 } } })
      : new Response("true")));
    const { adapter, child, events } = makeAdapter();
    const done = new Promise<void>((resolve) => adapter.on("event", (event) => {
      if (event.type === "agent_result") resolve();
    }));
    adapter.run({ ...RUN_PARAMS, model: "gpt-5.5", serviceRouting: routing, compact: true, sessionId: SESSION });
    child.stdout.emit("data", Buffer.from("opencode server listening on http://127.0.0.1:34439\n"));
    await done;
    expect(events.at(-2)).toMatchObject({ type: "agent_rate_limits", session: { usedPct: 42 } });
    expect(events.at(-1)).toMatchObject({ type: "agent_result", status: "success" });
    adapter.kill();
  });

  it.each(["interrupt", "kill"] as const)("stops usage reads on %s and still emits done", async (method) => {
    provision(testHome);
    const fetchFn = vi.fn().mockImplementation((_url: string, init: RequestInit) => new Promise((_resolve, reject) => {
      init.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    }));
    vi.stubGlobal("fetch", fetchFn);
    const { adapter, child, events } = makeAdapter();
    const done = new Promise<void>((resolve) => adapter.once("done", () => resolve()));
    adapter.run({ ...RUN_PARAMS, model: "gpt-5.5", serviceRouting: routing });
    adapter[method]();
    child.close(null, "SIGTERM");
    await done;
    expect(fetchFn).toHaveBeenCalledOnce();
    expect(events.some((event) => event.type === "agent_rate_limits")).toBe(false);
    adapter.kill();
  });

  it("reports account limits before settling the turn, without a Codex session", async () => {
    provision(testHome);
    const response = { rate_limit: { primary_window: { used_percent: 42, limit_window_seconds: 18000, reset_at: 2000000000 } } };
    const fetchFn = vi.fn().mockImplementation(async () => Response.json(response));
    vi.stubGlobal("fetch", fetchFn);
    const { adapter, child, events } = makeAdapter();
    const done = new Promise<void>((resolve) => adapter.once("done", () => resolve()));
    adapter.run({ ...RUN_PARAMS, model: "gpt-5.5", serviceRouting: routing });
    await vi.waitFor(() => expect(events.some((e) => e.type === "agent_rate_limits")).toBe(true));
    response.rate_limit.primary_window.used_percent = 43;
    child.emitStdout(CAPTURED);
    child.close(0);
    await done;
    expect(events.filter((e) => e.type === "agent_rate_limits").at(-1)).toMatchObject({ session: { usedPct: 43 } });
    expect(events.at(-1)).toMatchObject({ type: "agent_result", status: "success" });
    expect(fetchFn).toHaveBeenCalledTimes(2);
    adapter.kill();
  });

  it("emits done and permits another turn when a result listener throws", async () => {
    provision(testHome);
    const children = [new FakeChild(), new FakeChild()];
    const spawnFn = vi.fn()
      .mockReturnValueOnce(children[0] as unknown as ChildProcess)
      .mockReturnValueOnce(children[1] as unknown as ChildProcess);
    const adapter = new OpencodeAdapter({ liveToolStarts: false, spawnFn });
    const errors = vi.fn();
    adapter.on("error", errors);
    const brokenListener = (event: AgentEvent) => {
      if (event.type === "agent_result") throw new Error("Result listener failed");
    };
    adapter.on("event", brokenListener);
    try {
      const firstDone = new Promise<void>((resolve) => adapter.once("done", () => resolve()));
      adapter.run({ ...RUN_PARAMS, model: "gpt-5.5", serviceRouting: routing });
      children[0].emitStdout(CAPTURED);
      children[0].close(0);
      await firstDone;
      adapter.off("event", brokenListener);

      const secondDone = new Promise<void>((resolve) => adapter.once("done", () => resolve()));
      adapter.run({ ...RUN_PARAMS, model: "gpt-5.5", serviceRouting: routing });
      expect(spawnFn).toHaveBeenCalledTimes(2);
      children[1].emitStdout(CAPTURED);
      children[1].close(0);
      await secondDone;
      expect(errors).not.toHaveBeenCalled();
    } finally { adapter.kill(); }
  });

  it("settles a successful turn even when usage reads fail", async () => {
    provision(testHome);
    const { adapter, child, events } = makeAdapter();
    const done = new Promise<void>((resolve) => adapter.once("done", () => resolve()));
    adapter.run({ ...RUN_PARAMS, model: "gpt-5.5", serviceRouting: routing });
    child.emitStdout(CAPTURED);
    child.close(0);
    await done;
    expect(events.at(-1)).toMatchObject({ type: "agent_result", status: "success" });
    expect(events.some((e) => e.type === "agent_rate_limits")).toBe(false);
    adapter.kill();
  });

  it("uses native routing and a private home, scrubs ambient credentials, and preserves resume", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "oc-account-adapter-"));
    const data = provision(home);
    const child = new FakeChild();
    const spawnFn = vi.fn(() => child as unknown as ChildProcess);
    const adapter = new OpencodeAdapter({ liveToolStarts: false, spawnFn });
    vi.stubEnv("OPENAI_API_KEY", "wrong-key");
    vi.stubEnv("ANTHROPIC_API_KEY", "wrong-provider");
    vi.stubEnv("GIT_CONFIG_GLOBAL", "/credentials/.gitconfig");
    vi.stubEnv("PLAYWRIGHT_BROWSERS_PATH", "/opt/playwright");
    vi.stubEnv("JAVA_HOME", "/opt/java");
    try {
      adapter.run({ ...RUN_PARAMS, model: "gpt-5.5", serviceRouting: routing, homeDir: home, sessionId: SESSION });
      expect(spawnFn).toHaveBeenCalledOnce();
      const call = (spawnFn.mock.calls as unknown as [string, string[], { env: Record<string, string> }][])[0];
      expect(call[1]).toContain("openai/gpt-5.5");
      expect(call[1]).toContain(SESSION);
      expect(call[2].env.XDG_DATA_HOME).toBe(data);
      expect(call[2].env.OPENCODE_DISABLE_DEFAULT_PLUGINS).toBe("0");
      expect(call[2].env.OPENAI_API_KEY).toBeUndefined();
      expect(call[2].env.ANTHROPIC_API_KEY).toBeUndefined();
      expect(call[2].env.GIT_CONFIG_GLOBAL).toBe("/credentials/.gitconfig");
      expect(call[2].env.PLAYWRIGHT_BROWSERS_PATH).toBe("/opt/playwright");
      expect(call[2].env.JAVA_HOME).toBe("/opt/java");
      expect(JSON.parse(call[2].env.OPENCODE_CONFIG_CONTENT)).toMatchObject({ enabled_providers: ["openai"], small_model: "openai/gpt-5.5" });
      child.close(0);
    } finally { adapter.kill(); vi.unstubAllEnvs(); fs.rmSync(home, { recursive: true, force: true }); }
  });
  it("refuses a projection for another route and classifies the native empty-refresh failure", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "oc-account-adapter-"));
    const data = provision(home);
    const child = new FakeChild();
    const spawnFn = vi.fn(() => child as unknown as ChildProcess);
    const adapter = new OpencodeAdapter({ liveToolStarts: false, spawnFn });
    const authRequired = vi.fn(); adapter.on("auth_required", authRequired);
    try {
      fs.writeFileSync(path.join(data, OPENCODE_ACCOUNT_MARKER), JSON.stringify({ accountId: "account-b" }));
      adapter.run({ ...RUN_PARAMS, model: "gpt-5.5", serviceRouting: routing, homeDir: home });
      expect(spawnFn).not.toHaveBeenCalled(); expect(authRequired).toHaveBeenCalledOnce();
      provision(home);
      adapter.run({ ...RUN_PARAMS, model: "gpt-5.5", serviceRouting: routing, homeDir: home });
      child.emitStdout([JSON.stringify({ type: "error", sessionID: SESSION, error: { name: "UnknownError", data: { message: "Token refresh failed: 400" } } })]);
      expect(authRequired).toHaveBeenCalledTimes(2);
    } finally { adapter.kill(); fs.rmSync(home, { recursive: true, force: true }); }
  });
});

// docs/299 — OpenCode takes no tool flags, so tools-off rides its config file.
describe("OpencodeAdapter — tools off", () => {
  function configFromSpawn(params: Partial<AgentRunParams>): Record<string, unknown> {
    const child = new FakeChild();
    const spawnFn = vi.fn(() => child as unknown as ChildProcess);
    const adapter = new OpencodeAdapter({ liveToolStarts: false, spawnFn });
    try {
      adapter.run({ ...RUN_PARAMS, ...params });
      const call = (spawnFn.mock.calls as unknown as [string, string[], { env: Record<string, string> }][])[0];
      return JSON.parse(fs.readFileSync(call[2].env.OPENCODE_CONFIG, "utf8")) as Record<string, unknown>;
    } finally {
      adapter.kill();
    }
  }

  it("empties the tool set through the config wildcard", () => {
    expect(configFromSpawn({ toolsOff: true }).tools).toEqual({ "*": false });
  });

  it("leaves an ordinary turn's config without a tools entry", () => {
    expect(configFromSpawn({})).not.toHaveProperty("tools");
  });
});

// docs/341-code-mode-setting — OpenCode 1's Code Mode is an experimental env flag.
describe("OpencodeAdapter — Code Mode", () => {
  function envFromSpawn(params: Partial<AgentRunParams>): Record<string, string> {
    const child = new FakeChild();
    const spawnFn = vi.fn(() => child as unknown as ChildProcess);
    const adapter = new OpencodeAdapter({ liveToolStarts: false, spawnFn });
    try {
      adapter.run({ ...RUN_PARAMS, ...params });
      return (spawnFn.mock.calls as unknown as [string, string[], { env: Record<string, string> }][])[0][2].env;
    } finally {
      adapter.kill();
    }
  }

  it("removes an inherited flag when the setting is off", () => {
    vi.stubEnv("OPENCODE_EXPERIMENTAL_CODE_MODE", "1");
    try {
      expect(envFromSpawn({ codeMode: false })).not.toHaveProperty("OPENCODE_EXPERIMENTAL_CODE_MODE");
      expect(envFromSpawn({ codeMode: true, toolsOff: true })).not.toHaveProperty("OPENCODE_EXPERIMENTAL_CODE_MODE");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("sets the flag only when the setting is on", () => {
    expect(envFromSpawn({ codeMode: true }).OPENCODE_EXPERIMENTAL_CODE_MODE).toBe("1");
    expect(envFromSpawn({ codeMode: false })).not.toHaveProperty("OPENCODE_EXPERIMENTAL_CODE_MODE");
    expect(envFromSpawn({})).not.toHaveProperty("OPENCODE_EXPERIMENTAL_CODE_MODE");
    expect(envFromSpawn({ codeMode: true, toolsOff: true })).not.toHaveProperty("OPENCODE_EXPERIMENTAL_CODE_MODE");
  });
});

describe("OpencodeAdapter — tool calls shown as they start", () => {
  const SERVER_URL = "http://127.0.0.1:41999";
  // CLI 1.19.5 capture (2026-11-10, fake provider, `sleep 4` bash call), shortened ids.
  const TOOL_TURN = [
    `{"type":"step_start","timestamp":1,"sessionID":"${SESSION}","part":{"id":"prt_1","messageID":"msg_1","sessionID":"${SESSION}","type":"step-start"}}`,
    `{"type":"tool_use","timestamp":2,"sessionID":"${SESSION}","part":{"type":"tool","tool":"bash","callID":"call_slow1","state":{"status":"completed","input":{"command":"sleep 4; echo done","description":"slow"},"output":"done\\n","title":"slow","time":{"start":1,"end":2}},"id":"prt_2","sessionID":"${SESSION}","messageID":"msg_1"}}`,
    `{"type":"step_finish","timestamp":2,"sessionID":"${SESSION}","part":{"id":"prt_3","reason":"tool-calls","messageID":"msg_1","sessionID":"${SESSION}","type":"step-finish","tokens":{"total":15,"input":10,"output":5,"reasoning":0,"cache":{"write":0,"read":0}},"cost":0}}`,
    `{"type":"step_start","timestamp":3,"sessionID":"${SESSION}","part":{"id":"prt_4","messageID":"msg_2","sessionID":"${SESSION}","type":"step-start"}}`,
    `{"type":"text","timestamp":4,"sessionID":"${SESSION}","part":{"id":"prt_5","messageID":"msg_2","sessionID":"${SESSION}","type":"text","text":"finished","time":{"start":3,"end":4}}}`,
    `{"type":"step_finish","timestamp":4,"sessionID":"${SESSION}","part":{"id":"prt_6","reason":"stop","messageID":"msg_2","sessionID":"${SESSION}","type":"step-finish","tokens":{"total":15,"input":10,"output":5,"reasoning":0,"cache":{"write":0,"read":0}},"cost":0}}`,
  ];
  const toolPart = (status: string, input: Record<string, unknown> = {}, sessionID = SESSION, callID = "call_slow1") => ({
    id: "evt_1",
    type: "message.part.updated",
    properties: {
      sessionID,
      part: { id: "prt_t", sessionID, messageID: "msg_1", type: "tool", callID, tool: "bash", state: { status, input } },
      time: 1,
    },
  });
  const BASH_INPUT = { command: "sleep 4; echo done", description: "slow" };

  function makeLive() {
    const spawns: { args: string[]; env: Record<string, string>; child: FakeChild }[] = [];
    const requests: { url: string; authorization: string | undefined }[] = [];
    const streams: ReadableStreamDefaultController<Uint8Array>[] = [];
    const serverEvent = (event: unknown): void => {
      for (const stream of streams) stream.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`));
    };
    const spawnFn = (_cmd: string, args: string[], opts: { env?: NodeJS.ProcessEnv }): ChildProcess => {
      const child = new FakeChild();
      spawns.push({ args, env: opts.env as Record<string, string>, child });
      return child as unknown as ChildProcess;
    };
    const fetchFn = vi.fn((input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      requests.push({ url, authorization: (init?.headers as Record<string, string> | undefined)?.Authorization });
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          streams.push(controller);
          controller.enqueue(new TextEncoder().encode(`data: {"id":"evt_0","type":"server.connected","properties":{}}\n\n`));
          init?.signal?.addEventListener("abort", () => {
            streams.splice(streams.indexOf(controller), 1);
            controller.error(new DOMException("aborted", "AbortError"));
          });
        },
      });
      return Promise.resolve(new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } }));
    }) as unknown as typeof fetch;
    const adapter = new OpencodeAdapter({ spawnFn, fetchFn });
    const events: AgentEvent[] = [];
    adapter.on("event", (e) => events.push(e));
    const done = new Promise<number>((resolve) => adapter.once("done", resolve));
    const pick = (verb: string) => (): FakeChild => {
      const found = spawns.find((s) => s.args[0] === verb);
      if (!found) throw new Error(`no ${verb} spawn yet`);
      return found.child;
    };
    return { adapter, events, done, spawns, requests, streams, serverEvent, server: pick("serve"), client: pick("run") };
  }
  type Live = ReturnType<typeof makeLive>;

  function start(): Live {
    const h = makeLive();
    h.adapter.run(RUN_PARAMS);
    return h;
  }

  async function announce(h: Live): Promise<void> {
    h.server().stdout.emit("data", Buffer.from(`opencode server listening on ${SERVER_URL}\n`));
    await vi.waitFor(() => h.client());
  }

  const toolUses = (h: Live) => h.events.flatMap((e) => (e.type === "agent_assistant" ? e.content : [])).filter((b) => b.type === "tool_use");
  const toolResults = (h: Live) => h.events.filter((e) => e.type === "agent_tool_result");
  const killedTrees = () => vi.mocked(killProcessTree).mock.calls.map((call) => call[0] as unknown as FakeChild);

  beforeEach(() => {
    vi.mocked(killProcessTree).mockClear();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("runs the turn through a server whose events it reads before the turn is sent", async () => {
    const h = start();
    expect(h.spawns.map((s) => s.args[0])).toEqual(["serve"]);
    expect(h.spawns[0].args).toEqual(["serve", "--port", "0", "--hostname", "127.0.0.1"]);
    await announce(h);

    expect(h.requests.map((r) => r.url)).toEqual([`${SERVER_URL}/event`]);
    const password = h.spawns[0].env.OPENCODE_SERVER_PASSWORD;
    expect(password).toMatch(/^[\w-]{20,}$/);
    expect(h.requests[0].authorization).toBe(`Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`);
    const run = h.spawns[1];
    expect(run.args.slice(-2)).toEqual(["--attach", SERVER_URL]);
    expect(run.args.join(" ")).not.toContain(password);
    expect(run.env.OPENCODE_SERVER_PASSWORD).toBe(password);
    expect(h.client().stdin.written).toBe("create hello.txt");

    h.client().close(0);
    expect(await h.done).toBe(0);
  });

  it("shows a long call when it starts, then adds only its result when it finishes", async () => {
    const h = start();
    await announce(h);
    h.client().emitStdout([TOOL_TURN[0]]);
    h.serverEvent(toolPart("pending"));
    h.serverEvent(toolPart("running", BASH_INPUT));
    h.serverEvent(toolPart("running", BASH_INPUT));
    await vi.waitFor(() => expect(toolUses(h)).toHaveLength(1));
    expect(toolUses(h)[0]).toEqual({ type: "tool_use", id: "call_slow1", name: "Bash", input: { command: "sleep 4; echo done", description: "slow" } });
    expect(toolResults(h)).toEqual([]);

    h.client().emitStdout(TOOL_TURN.slice(1));
    h.client().close(0);
    await h.done;
    expect(toolUses(h)).toHaveLength(1);
    expect(toolResults(h)).toMatchObject([{ content: [{ tool_use_id: "call_slow1" }] }]);
    const kinds = h.events.map((e) => e.type).filter((t) => t === "agent_assistant" || t === "agent_tool_result");
    expect(kinds).toEqual(["agent_assistant", "agent_tool_result", "agent_assistant"]);
    expect(h.events.at(-1)).toMatchObject({ type: "agent_result", status: "success" });
  });

  it("still emits both halves for a call whose start it never saw", async () => {
    const h = start();
    await announce(h);
    h.client().emitStdout(TOOL_TURN);
    h.client().close(0);
    await h.done;
    expect(toolUses(h).map((b) => (b as { id: string }).id)).toEqual(["call_slow1"]);
    expect(toolResults(h)).toHaveLength(1);
  });

  it("ignores a start that arrives after the call finished", async () => {
    const h = start();
    await announce(h);
    h.client().emitStdout(TOOL_TURN.slice(0, 2));
    h.serverEvent(toolPart("running", BASH_INPUT));
    await new Promise((resolve) => setTimeout(resolve, 20));
    h.client().emitStdout(TOOL_TURN.slice(2));
    h.client().close(0);
    await h.done;
    expect(toolUses(h)).toHaveLength(1);
    expect(toolResults(h)).toHaveLength(1);
  });

  it("holds a start until the turn names its session, and drops another session's calls", async () => {
    const h = start();
    await announce(h);
    h.serverEvent(toolPart("running", { command: "ls" }, "ses_child", "call_child"));
    h.serverEvent(toolPart("running", BASH_INPUT));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(h.events).toEqual([]);

    h.client().emitStdout([TOOL_TURN[0]]);
    await vi.waitFor(() => expect(toolUses(h)).toHaveLength(1));
    expect(h.events[0]).toMatchObject({ type: "agent_init" });
    expect((toolUses(h)[0] as { id: string }).id).toBe("call_slow1");
    h.client().close(0);
    await h.done;
  });

  it("shows a call below the text written before it, which the server closes after the call starts", async () => {
    const textPart = (text: string, time: Record<string, number>, sessionID = SESSION, id = "prt_text") => ({
      id: "evt_t", type: "message.part.updated",
      properties: { sessionID, part: { id, sessionID, messageID: "msg_1", type: "text", text, time }, time: 1 },
    });
    const h = start();
    await announce(h);
    h.client().emitStdout([TOOL_TURN[0]]);
    h.serverEvent(textPart("", { start: 1 }, "ses_child", "prt_child"));
    h.serverEvent(textPart("", { start: 1 }));
    h.serverEvent(toolPart("running", BASH_INPUT));
    h.serverEvent(textPart("Let me run it.", { start: 1, end: 2 }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(toolUses(h)).toEqual([]);

    h.client().emitStdout([
      `{"type":"text","timestamp":2,"sessionID":"${SESSION}","part":{"id":"prt_text","messageID":"msg_1","sessionID":"${SESSION}","type":"text","text":"Let me run it.","time":{"start":1,"end":2}}}`,
    ]);
    const blocks = h.events.flatMap((e) => (e.type === "agent_assistant" ? e.content : []));
    expect(blocks.map((b) => b.type)).toEqual(["text", "tool_use"]);
    h.client().close(0);
    await h.done;
  });

  it("does not hold calls behind text that stdout never prints", async () => {
    const text = (id: string, value: string, time: Record<string, number>) => ({
      id: "evt_t", type: "message.part.updated",
      properties: { sessionID: SESSION, part: { id, sessionID: SESSION, messageID: "msg_1", type: "text", text: value, time } },
    });
    const h = start();
    await announce(h);
    h.client().emitStdout([TOOL_TURN[0]]);
    h.serverEvent(text("prt_empty", "", { start: 1 }));
    h.serverEvent(toolPart("running", BASH_INPUT));
    h.serverEvent(text("prt_empty", " ", { start: 1, end: 2 }));
    await vi.waitFor(() => expect(toolUses(h)).toHaveLength(1));

    // Text the server closed but stdout skipped stops holding once its step has printed.
    h.serverEvent(text("prt_skipped", "unseen", { start: 2, end: 3 }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    h.client().emitStdout(TOOL_TURN.slice(1, 3));
    h.serverEvent(toolPart("running", { command: "ls" }, SESSION, "call_next"));
    await vi.waitFor(() => expect(toolUses(h)).toHaveLength(2));
    h.client().close(0);
    await h.done;
  });

  it("keeps holding for another message's text when one step ends", async () => {
    const text = (id: string, messageID: string) => ({
      id: "evt_t", type: "message.part.updated",
      properties: { sessionID: SESSION, part: { id, sessionID: SESSION, messageID, type: "text", text: "", time: { start: 1 } } },
    });
    const h = start();
    await announce(h);
    h.client().emitStdout([TOOL_TURN[0]]);
    h.serverEvent(text("prt_a", "msg_1"));
    h.serverEvent(text("prt_b", "msg_2"));
    h.serverEvent(toolPart("running", BASH_INPUT));
    await new Promise((resolve) => setTimeout(resolve, 20));
    h.client().emitStdout([TOOL_TURN[2]]);
    expect(toolUses(h)).toEqual([]);
    h.client().emitStdout([TOOL_TURN[5]]);
    expect(toolUses(h)).toHaveLength(1);
    h.client().close(0);
    await h.done;
  });

  it("ignores text the server reports after stdout printed its step's end", async () => {
    const h = start();
    await announce(h);
    h.client().emitStdout(TOOL_TURN.slice(0, 3));
    h.serverEvent({
      id: "evt_t", type: "message.part.updated",
      properties: { sessionID: SESSION, part: { id: "prt_late", sessionID: SESSION, messageID: "msg_1", type: "text", text: "late", time: { start: 1 } } },
    });
    h.serverEvent(toolPart("running", { command: "ls" }, SESSION, "call_next"));
    await vi.waitFor(() => expect(toolUses(h)).toHaveLength(2));
    h.client().close(0);
    await h.done;
  });

  it("stops the server once the client exits, not before", async () => {
    const h = start();
    await announce(h);
    h.client().emitStdout([TOOL_TURN[0]]);
    h.adapter.interrupt();
    h.serverEvent(toolPart("running", BASH_INPUT));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(toolUses(h)).toEqual([]);
    expect(killedTrees()).not.toContain(h.server());
    expect(h.client().kill).toHaveBeenCalledWith("SIGINT");

    h.client().close(130);
    await h.done;
    expect(killedTrees()).toContain(h.server());
    expect(h.streams).toHaveLength(0);
  });

  it("falls back to a plain run when the server does not start", async () => {
    vi.stubEnv("OPENCODE_SERVER_PASSWORD", "inherited");
    const h = start();
    h.server().emit("exit", 1, null);
    await vi.waitFor(() => h.client());
    expect(h.client().stdin.written).toBe("create hello.txt");
    expect(h.spawns[1].args).not.toContain("--attach");
    expect(h.spawns[1].env.OPENCODE_SERVER_PASSWORD).toBeUndefined();
    expect(killedTrees()).toContain(h.server());

    h.client().emitStdout(TOOL_TURN);
    h.client().close(0);
    await h.done;
    expect(toolUses(h)).toHaveLength(1);
    expect(toolResults(h)).toHaveLength(1);
  });

  it("falls back to a plain run when the server exits right after it is ready", async () => {
    const h = start();
    h.server().stdout.emit("data", Buffer.from(`opencode server listening on ${SERVER_URL}\n`));
    h.server().emit("exit", 1, null);
    await vi.waitFor(() => h.client());
    expect(h.spawns[1].args).not.toContain("--attach");
    h.client().emitStdout(TOOL_TURN);
    h.client().close(0);
    expect(await h.done).toBe(0);
    expect(toolUses(h)).toHaveLength(1);
  });

  it("masks the turn password in the fallback warning", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const h = start();
      const password = h.spawns[0].env.OPENCODE_SERVER_PASSWORD;
      h.server().stderr.emit("data", Buffer.from(`bad password ${password}\n`));
      h.server().emit("exit", 1, null);
      await vi.waitFor(() => h.client());
      const warned = warn.mock.calls.map((call) => call.join(" ")).join("\n");
      expect(warned).toContain("bad password ***");
      expect(warned).not.toContain(password);
      h.client().close(0);
      await h.done;
    } finally {
      warn.mockRestore();
    }
  });

  it("refuses a new turn until a turn stopped during server start has ended", async () => {
    const h = start();
    const errors: Error[] = [];
    h.adapter.on("error", (err) => errors.push(err));
    h.adapter.interrupt();
    h.adapter.run(RUN_PARAMS);
    expect(errors.map((e) => e.message)).toEqual(["OpenCode adapter: run() called while a turn is in flight"]);
    expect(h.spawns).toHaveLength(1);
    h.server().emit("exit", null, "SIGTERM");
    expect(await h.done).toBe(1);
  });

  it("masks the turn password in the server output it logs", async () => {
    const h = start();
    const logs: string[] = [];
    h.adapter.on("log", (_source, text: string) => logs.push(text));
    await announce(h);
    const password = h.spawns[0].env.OPENCODE_SERVER_PASSWORD;
    h.server().stderr.emit("data", Buffer.from(`auth with ${password} failed\n`));
    expect(logs).toContain("auth with *** failed");
    h.client().close(0);
    await h.done;
  });

  it("ends the turn without a result when interrupted while the server starts", async () => {
    const h = start();
    h.adapter.interrupt();
    expect(killedTrees()).toContain(h.server());
    h.server().emit("exit", null, "SIGTERM");
    expect(await h.done).toBe(1);
    expect(h.spawns.map((s) => s.args[0])).toEqual(["serve"]);
    expect(h.events).toEqual([]);
  });
});
