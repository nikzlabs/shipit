import { describe, it, expect } from "vitest";
import { ProxyAgentProcess, type ProxyAgentRunner } from "./proxy-agent-process.js";
import { WorkerTimeoutError } from "./worker-http.js";
import type { AgentEvent, PermissionMode } from "../shared/types.js";

const flush = () => new Promise((r) => setTimeout(r, 0));

function makeRunner(overrides: Partial<ProxyAgentRunner> = {}): ProxyAgentRunner {
  return {
    _startAgentViaProxy: () => Promise.resolve(),
    writeAgentStdin: () => Promise.resolve(),
    sendAgentMessage: () => Promise.resolve(),
    interruptAgentOnWorker: () => Promise.resolve(),
    killAgentOnWorker: () => Promise.resolve(),
    setAgentPermissionModeOnWorker: () => Promise.resolve(),
    compactAgentOnWorker: () => Promise.resolve(),
    goalCommandOnWorker: () => Promise.resolve({ goal: null }),
    resolvePermissionOnWorker: () => Promise.resolve(),
    ...overrides,
  };
}

function once<T>(emitter: ProxyAgentProcess, event: "error" | "log"): Promise<T> {
  return new Promise((resolve) => {
    emitter.once(event, ((...args: unknown[]) => resolve(args.length === 1 ? args[0] as T : args as unknown as T)) as never);
  });
}

describe("ProxyAgentProcess WorkerTimeoutError translation", () => {
  it("run(): wraps WorkerTimeoutError on /agent/start as a start failure", async () => {
    const runner = makeRunner({
      _startAgentViaProxy: () => Promise.reject(new WorkerTimeoutError("/agent/start", 10_000)),
    });
    const proxy = new ProxyAgentProcess("claude", runner);
    const errorPromise = once<Error>(proxy, "error");
    proxy.run({ initialPrompt: "x" } as never);
    const err = await errorPromise;
    expect(err.message).toContain("agent container is not responding");
    expect(err.message).toContain("Restart all");
    expect(err.cause).toBeInstanceOf(WorkerTimeoutError);
  });

  it("interrupt(): wraps WorkerTimeoutError as an interrupt failure", async () => {
    const runner = makeRunner({
      interruptAgentOnWorker: () => Promise.reject(new WorkerTimeoutError("/agent/interrupt", 10_000)),
    });
    const proxy = new ProxyAgentProcess("claude", runner);
    const errorPromise = once<Error>(proxy, "error");
    proxy.interrupt();
    const err = await errorPromise;
    expect(err.message).toContain("Interrupt request timed out");
  });

  it("writeStdin(): wraps WorkerTimeoutError with stdin-specific message", async () => {
    const runner = makeRunner({
      writeAgentStdin: () => Promise.reject(new WorkerTimeoutError("/agent/stdin", 10_000)),
    });
    const proxy = new ProxyAgentProcess("claude", runner);
    const errorPromise = once<Error>(proxy, "error");
    proxy.writeStdin("hi");
    const err = await errorPromise;
    expect(err.message).toContain("Failed to send input");
  });

  it("non-timeout errors pass through unchanged", async () => {
    const original = new Error("connection refused");
    const runner = makeRunner({
      _startAgentViaProxy: () => Promise.reject(original),
    });
    const proxy = new ProxyAgentProcess("claude", runner);
    const errorPromise = once<Error>(proxy, "error");
    proxy.run({ initialPrompt: "x" } as never);
    const err = await errorPromise;
    expect(err).toBe(original);
  });
});

describe("ProxyAgentProcess live-steering delegation (docs/140)", () => {
  it("messagesSettled waits for every message, also when a later one is answered first", async () => {
    const answers: { accept: () => void; refuse: (err: Error) => void }[] = [];
    const proxy = new ProxyAgentProcess("claude", makeRunner({
      sendAgentMessage: () => new Promise<void>((accept, refuse) => { answers.push({ accept, refuse }); }),
    }));
    proxy.sendUserMessage("the user's");
    proxy.sendUserMessage("a notice");
    let settled = false;
    const all = (async () => { await proxy.messagesSettled(); settled = true; })();

    answers[1].accept();
    await flush();
    expect(settled).toBe(false);

    answers[0].refuse(new Error("No agent running"));
    await all;
    expect(settled).toBe(true);
  });

  it("sendUserMessage POSTs through the runner's sendAgentMessage (/agent/message)", async () => {
    const sent: string[] = [];
    const runner = makeRunner({
      sendAgentMessage: (text: string) => {
        sent.push(text);
        return Promise.resolve();
      },
    });
    const proxy = new ProxyAgentProcess("claude", runner);
    proxy.sendUserMessage("steer this");
    await flush();
    expect(sent).toEqual(["steer this"]);
  });

  it("sendUserMessage failure re-queues the steer instead of failing the running turn", async () => {
    const runner = makeRunner({
      sendAgentMessage: () => Promise.reject(new Error("No agent running")),
    });
    const proxy = new ProxyAgentProcess("claude", runner);
    const errors: Error[] = [];
    const events: AgentEvent[] = [];
    proxy.on("error", (e) => errors.push(e));
    proxy.on("event", (e) => events.push(e));
    proxy.sendUserMessage("steer this");
    await flush();
    expect(errors).toEqual([]);
    expect(events).toEqual([{ type: "agent_steer_rejected", text: "steer this" }]);
  });

  it("setPermissionMode delegates to the runner's setAgentPermissionModeOnWorker", async () => {
    const modes: (PermissionMode | undefined)[] = [];
    const runner = makeRunner({
      setAgentPermissionModeOnWorker: (mode: PermissionMode | undefined) => {
        modes.push(mode);
        return Promise.resolve();
      },
    });
    const proxy = new ProxyAgentProcess("claude", runner);
    proxy.setPermissionMode("plan");
    proxy.setPermissionMode(undefined);
    await flush();
    expect(modes).toEqual(["plan", undefined]);
  });

  it("setPermissionMode failure surfaces on the Logs panel, not as a turn-killing error", async () => {
    const runner = makeRunner({
      setAgentPermissionModeOnWorker: () => Promise.reject(new Error("worker refused")),
    });
    const proxy = new ProxyAgentProcess("claude", runner);
    const logPromise = once<[string, string]>(proxy, "log");
    let errored = false;
    proxy.once("error", () => { errored = true; });
    proxy.setPermissionMode("guarded");
    const [source, text] = await logPromise;
    expect(source).toBe("server");
    expect(text).toContain("Failed to change permission mode");
    expect(errored).toBe(false);
  });
});
