import { EventEmitter } from "node:events";
import { describe, it, expect, afterEach, vi } from "vitest";
import {
  releaseResidentOnPendingRewind,
  releaseResidentOnMcpSignInChange,
  releaseResidentOnServiceMcpChange,
  releaseResidentOnSpawnChange,
  releaseResidentOnStatusCardChange,
  releaseResidentsOnStatusCardToggle,
  releaseResidentThatEndsWithTurn,
} from "./resident-spawn-guard.js";
import { forgetMcpSignInSpawn, recordMcpSignInSpawn } from "./mcp-sign-in-spawn-record.js";
import { forgetServiceMcpSpawn, recordServiceMcpSpawn } from "./service-mcp.js";
import {
  forgetStatusCardSpawn,
  recordStatusCardSpawn,
} from "./session-status-spawn-record.js";
import type { SessionRunnerInterface } from "./session-runner.js";
import type { AgentCardMode } from "./agent-card-mode.js";

function makeAgent(order: string[] = [], agentId = "claude") {
  return {
    agentId,
    emit: vi.fn((event: string) => { order.push(`emit:${event}`); }),
    kill: vi.fn(() => { order.push("kill"); }),
    removeAllListeners: vi.fn(() => { order.push("removeAllListeners"); }),
  };
}

function makeRunner(opts: {
  appliedSpawnIdentity?: string;
  agent?: ReturnType<typeof makeAgent> | null;
  order?: string[];
}) {
  const state = {
    sessionId: "s1",
    appliedSpawnIdentity: opts.appliedSpawnIdentity,
    isStreamingActive: true,
    running: false,
    backgroundWorkDescriptions: [] as string[],
    agent: opts.agent === undefined ? makeAgent(opts.order) : opts.agent,
    clearBackgroundTasks: vi.fn(),
    getAgent() { return state.agent; },
    setAgent(a: unknown) { state.agent = a as typeof state.agent; },
  };
  return state;
}

const asRunner = (r: ReturnType<typeof makeRunner>): SessionRunnerInterface =>
  r as unknown as SessionRunnerInterface;

describe("releaseResidentThatEndsWithTurn", () => {
  it.each(["codex", "opencode2"])("frees the slot of a finished %s process without giving up its post-turn work", (agentId) => {
    const agent = Object.assign(new EventEmitter(), { agentId, kill: vi.fn() });
    // The executor settles at `reused`; at `superseded` it can also let go of the lease and the push.
    const heard: string[] = [];
    agent.on("reused", () => heard.push("reused"));
    agent.on("superseded", () => heard.push("superseded"));
    const runner = makeRunner({ agent: agent as unknown as ReturnType<typeof makeAgent> });

    expect(releaseResidentThatEndsWithTurn(asRunner(runner))).toBe(true);

    expect(heard).toEqual(["reused"]);
    expect(agent.kill).toHaveBeenCalledOnce();
    expect(runner.getAgent()).toBeNull();
    expect(runner.isStreamingActive).toBe(false);
  });

  it("keeps a Claude process, which waits for the next turn", () => {
    const runner = makeRunner({});
    expect(releaseResidentThatEndsWithTurn(asRunner(runner))).toBe(false);
    expect(runner.getAgent()?.kill).not.toHaveBeenCalled();
  });

  it("leaves a process started without steering, whose exit still runs its post-turn work", () => {
    const runner = makeRunner({ agent: makeAgent([], "codex") });
    runner.isStreamingActive = false;
    expect(releaseResidentThatEndsWithTurn(asRunner(runner))).toBe(false);
    expect(runner.getAgent()?.kill).not.toHaveBeenCalled();
  });
});

describe("releaseResidentOnSpawnChange", () => {
  it("kills the resident process when the selected model no longer matches the spawn-time one", () => {
    const order: string[] = [];
    const runner = makeRunner({ appliedSpawnIdentity: "claude-fable-5", order });
    const agent = runner.agent!;

    expect(releaseResidentOnSpawnChange(asRunner(runner), "claude-opus-5")).toBe(true);

    expect(agent.kill).toHaveBeenCalledOnce();
    expect(agent.removeAllListeners).toHaveBeenCalledOnce();
    expect(order).toEqual(["emit:superseded", "removeAllListeners", "kill"]);
    expect(runner.getAgent()).toBeNull();
    expect(runner.isStreamingActive).toBe(false);
    expect(runner.appliedSpawnIdentity).toBeUndefined();
    expect(runner.clearBackgroundTasks).toHaveBeenCalledOnce();
  });

  it("leaves the resident process alone when the model is unchanged", () => {
    const runner = makeRunner({ appliedSpawnIdentity: "claude-opus-5" });
    const agent = runner.agent!;

    expect(releaseResidentOnSpawnChange(asRunner(runner), "claude-opus-5")).toBe(false);

    expect(agent.kill).not.toHaveBeenCalled();
    expect(runner.getAgent()).toBe(agent);
    expect(runner.isStreamingActive).toBe(true);
  });

  it("does not release on an unknown spawn-time model", () => {
    const runner = makeRunner({ appliedSpawnIdentity: undefined });
    const agent = runner.agent!;

    expect(releaseResidentOnSpawnChange(asRunner(runner), "claude-opus-5")).toBe(false);

    expect(agent.kill).not.toHaveBeenCalled();
    expect(runner.getAgent()).toBe(agent);
  });

  it("releases when the selection is cleared back to the agent default", () => {
    const runner = makeRunner({ appliedSpawnIdentity: "claude-fable-5" });
    expect(releaseResidentOnSpawnChange(asRunner(runner), undefined)).toBe(true);
    expect(runner.getAgent()).toBeNull();
  });

  it("is a no-op with no resident process or no runner", () => {
    const runner = makeRunner({ appliedSpawnIdentity: "claude-fable-5", agent: null });
    expect(releaseResidentOnSpawnChange(asRunner(runner), "claude-opus-5")).toBe(false);
    expect(releaseResidentOnSpawnChange(null, "claude-opus-5")).toBe(false);
    expect(releaseResidentOnSpawnChange(undefined, "claude-opus-5")).toBe(false);
  });

  it("survives an adapter that throws on teardown", () => {
    const runner = makeRunner({ appliedSpawnIdentity: "claude-fable-5" });
    const agent = runner.agent!;
    agent.removeAllListeners.mockImplementation(() => { throw new Error("gone"); });
    agent.kill.mockImplementation(() => { throw new Error("already dead"); });

    expect(releaseResidentOnSpawnChange(asRunner(runner), "claude-opus-5")).toBe(true);
    expect(runner.getAgent()).toBeNull();
    expect(runner.isStreamingActive).toBe(false);
  });
});

describe("releaseResidentOnPendingRewind (docs/007 req 7)", () => {
  it("retires a resident while a rewind point waits for a spawn to fork at it", () => {
    const order: string[] = [];
    const runner = makeRunner({ order });
    const agent = runner.agent!;

    expect(releaseResidentOnPendingRewind(asRunner(runner), "msg-7")).toBe(true);

    expect(order).toEqual(["emit:superseded", "removeAllListeners", "kill"]);
    expect(agent.kill).toHaveBeenCalledOnce();
    expect(runner.getAgent()).toBeNull();
    expect(runner.isStreamingActive).toBe(false);
  });

  it("keeps the resident with no point pending, and does nothing without one", () => {
    const runner = makeRunner({});
    const agent = runner.agent!;
    expect(releaseResidentOnPendingRewind(asRunner(runner), undefined)).toBe(false);
    expect(agent.kill).not.toHaveBeenCalled();
    expect(runner.getAgent()).toBe(agent);

    expect(releaseResidentOnPendingRewind(asRunner(makeRunner({ agent: null })), "msg-7")).toBe(false);
    expect(releaseResidentOnPendingRewind(null, "msg-7")).toBe(false);
  });
});

describe("releaseResidentOnStatusCardChange (docs/303 req 21)", () => {
  const note = (value: AgentCardMode): void => { recordStatusCardSpawn("s1", value); };
  afterEach(() => { forgetStatusCardSpawn("s1"); });

  it("ends a resident spawned with the other tool list, so the next turn spawns fresh", () => {
    const order: string[] = [];
    const runner = makeRunner({ appliedSpawnIdentity: "claude-opus-5", order });
    note("actions");

    expect(releaseResidentOnStatusCardChange(asRunner(runner), "status")).toBe(true);

    expect(order).toEqual(["emit:superseded", "removeAllListeners", "kill"]);
    expect(runner.getAgent()).toBeNull();
    expect(runner.isStreamingActive).toBe(false);
    expect(runner.appliedSpawnIdentity).toBeUndefined();
    expect(runner.clearBackgroundTasks).toHaveBeenCalledOnce();
  });

  it.each(["status", "actions"] as const)("ends a resident when the cards go from %s to off, and back (docs/359)", (other) => {
    for (const [spawned, now] of [[other, "none"], ["none", other]] as const) {
      const runner = makeRunner({ appliedSpawnIdentity: "claude-opus-5" });
      note(spawned);
      expect(releaseResidentOnStatusCardChange(asRunner(runner), now)).toBe(true);
      expect(runner.getAgent()).toBeNull();
    }
  });

  it("reuses a resident spawned with the same value", () => {
    const runner = makeRunner({ appliedSpawnIdentity: "claude-opus-5" });
    const agent = runner.agent!;
    note("status");

    expect(releaseResidentOnStatusCardChange(asRunner(runner), "status")).toBe(false);
    expect(agent.kill).not.toHaveBeenCalled();
    expect(runner.getAgent()).toBe(agent);
  });

  it("forgets the record when it releases, so a failed spawn does not retire the next process", () => {
    const runner = makeRunner({ appliedSpawnIdentity: "claude-opus-5" });
    note("actions");
    expect(releaseResidentOnStatusCardChange(asRunner(runner), "status")).toBe(true);

    runner.setAgent(makeAgent());
    expect(releaseResidentOnStatusCardChange(asRunner(runner), "status")).toBe(false);
  });

  it("leaves an unrecorded session alone rather than respawning it every turn", () => {
    const runner = makeRunner({ appliedSpawnIdentity: "claude-opus-5" });
    const agent = runner.agent!;

    expect(releaseResidentOnStatusCardChange(asRunner(runner), "status")).toBe(false);
    expect(agent.kill).not.toHaveBeenCalled();
  });

  it("does nothing without a runner or a resident", () => {
    expect(releaseResidentOnStatusCardChange(null, "status")).toBe(false);
    expect(releaseResidentOnStatusCardChange(asRunner(makeRunner({ agent: null })), "status")).toBe(false);
  });
});

describe("releaseResidentOnServiceMcpChange (docs/327)", () => {
  const verseshot = { name: "verseshot", url: "http://verseshot:8787/mcp" };
  afterEach(() => { forgetServiceMcpSpawn("s1"); });

  it("ends a resident spawned before a declared server existed, so the next turn gives it to the agent", () => {
    const order: string[] = [];
    const runner = makeRunner({ appliedSpawnIdentity: "claude-opus-5", order });
    recordServiceMcpSpawn("s1", []);

    expect(releaseResidentOnServiceMcpChange(asRunner(runner), [verseshot])).toBe(true);

    expect(order).toEqual(["emit:superseded", "removeAllListeners", "kill"]);
    expect(runner.getAgent()).toBeNull();
    expect(runner.isStreamingActive).toBe(false);
    expect(runner.appliedSpawnIdentity).toBeUndefined();
  });

  it("keeps a resident whose servers are the same, in any order", () => {
    const runner = makeRunner({ appliedSpawnIdentity: "claude-opus-5" });
    const dev = { name: "verseshotdev", url: "http://api:8787/mcp" };
    recordServiceMcpSpawn("s1", [verseshot, dev]);

    expect(releaseResidentOnServiceMcpChange(asRunner(runner), [dev, verseshot])).toBe(false);
    expect(runner.agent!.kill).not.toHaveBeenCalled();
  });

  it("ends a resident whose server moved to another port", () => {
    const runner = makeRunner({ appliedSpawnIdentity: "claude-opus-5" });
    recordServiceMcpSpawn("s1", [verseshot]);

    expect(
      releaseResidentOnServiceMcpChange(asRunner(runner), [{ name: "verseshot", url: "http://verseshot:9000/mcp" }]),
    ).toBe(true);
  });

  it("does not end background work for a server that ShipIt calls (docs/358), and does for a service", () => {
    const planner = { name: "planner", url: "http://127.0.0.1:9100/agent-ops/mcp/relay/planner" };
    const runner = makeRunner({ appliedSpawnIdentity: "claude-opus-5" });
    runner.backgroundWorkDescriptions = ["watch the build"];
    // A service name that Compose allows and a URL does not.
    const dotted = { name: "api", url: "http://api.1:80/mcp" };
    recordServiceMcpSpawn("s1", [verseshot, dotted]);
    expect(releaseResidentOnServiceMcpChange(asRunner(runner), [planner, verseshot, dotted])).toBe(false);
    recordServiceMcpSpawn("s1", [verseshot]);

    expect(releaseResidentOnServiceMcpChange(asRunner(runner), [planner, verseshot])).toBe(false);
    const sameName = { ...planner, name: "verseshot" };
    expect(releaseResidentOnServiceMcpChange(asRunner(runner), [sameName])).toBe(false);
    expect(releaseResidentOnServiceMcpChange(asRunner(runner), [planner])).toBe(true);
    recordServiceMcpSpawn("s1", [verseshot]);
    runner.setAgent(makeAgent());
    runner.backgroundWorkDescriptions = [];
    expect(releaseResidentOnServiceMcpChange(asRunner(runner), [planner, verseshot])).toBe(true);
  });

  it("retires nothing while shipit.yaml cannot be read", () => {
    const runner = makeRunner({ appliedSpawnIdentity: "claude-opus-5" });
    recordServiceMcpSpawn("s1", [verseshot]);

    expect(releaseResidentOnServiceMcpChange(asRunner(runner), null)).toBe(false);
    expect(runner.agent!.kill).not.toHaveBeenCalled();
  });

  it("leaves an unrecorded session alone, and forgets the record when it releases", () => {
    const runner = makeRunner({ appliedSpawnIdentity: "claude-opus-5" });
    expect(releaseResidentOnServiceMcpChange(asRunner(runner), [verseshot])).toBe(false);

    recordServiceMcpSpawn("s1", []);
    expect(releaseResidentOnServiceMcpChange(asRunner(runner), [verseshot])).toBe(true);
    runner.setAgent(makeAgent());
    expect(releaseResidentOnServiceMcpChange(asRunner(runner), [verseshot])).toBe(false);
  });
});

describe("releaseResidentsOnStatusCardToggle (docs/303 req 21)", () => {
  const registryOf = (runners: Record<string, ReturnType<typeof makeRunner>>) => ({
    listActive: () => Object.keys(runners),
    get: (id: string) => (runners[id] ? asRunner(runners[id]) : undefined),
  });

  it("retires every idle resident, so the next turn spawns with the other tool list", () => {
    const idle = makeRunner({ appliedSpawnIdentity: "claude-opus-5" });
    const agent = idle.agent!;

    expect(releaseResidentsOnStatusCardToggle(registryOf({ s1: idle }), true)).toBe(1);

    expect(agent.kill).toHaveBeenCalledOnce();
    expect(idle.getAgent()).toBeNull();
    expect(idle.isStreamingActive).toBe(false);
  });

  it("leaves a one-shot process whose turn still has to commit at its exit", () => {
    const oneShot = makeRunner({ appliedSpawnIdentity: "claude-opus-5" });
    oneShot.isStreamingActive = false;
    const agent = oneShot.agent!;

    expect(releaseResidentsOnStatusCardToggle(registryOf({ s1: oneShot }), false)).toBe(0);

    expect(agent.removeAllListeners).not.toHaveBeenCalled();
    expect(oneShot.getAgent()).toBe(agent);
  });

  it("leaves a session mid-turn alone: killing it would lose the turn", () => {
    const busy = makeRunner({ appliedSpawnIdentity: "claude-opus-5" });
    busy.running = true;
    const agent = busy.agent!;

    expect(releaseResidentsOnStatusCardToggle(registryOf({ s1: busy }), false)).toBe(0);

    expect(agent.kill).not.toHaveBeenCalled();
    expect(busy.getAgent()).toBe(agent);
  });

  it("retires a resident with no recorded spawn value — an adopted one after a restart", () => {
    const adopted = makeRunner({ appliedSpawnIdentity: undefined });
    const agent = adopted.agent!;

    expect(releaseResidentsOnStatusCardToggle(registryOf({ s1: adopted }), true)).toBe(1);
    expect(agent.kill).toHaveBeenCalledOnce();
  });

  it("does nothing when a session has background work in flight", () => {
    const working = makeRunner({ appliedSpawnIdentity: "claude-opus-5" });
    working.backgroundWorkDescriptions = ["a review"];

    expect(releaseResidentsOnStatusCardToggle(registryOf({ s1: working }), true)).toBe(0);
    expect(working.getAgent()).not.toBeNull();
  });
});

describe("releaseResidentOnMcpSignInChange (docs/344-mcp-server-sign-in)", () => {
  afterEach(() => { forgetMcpSignInSpawn("s1"); });

  it("ends a resident that started with other sign-ins, and keeps one with the same", () => {
    const runner = makeRunner({ appliedSpawnIdentity: "claude-opus-5" });
    recordMcpSignInSpawn("s1", "[]");
    expect(releaseResidentOnMcpSignInChange(asRunner(runner), "[]")).toBe(false);
    expect(releaseResidentOnMcpSignInChange(asRunner(runner), '[["tunes","t1"]]')).toBe(true);
    expect(runner.getAgent()).toBeNull();
  });

  it("leaves an unrecorded session, an unwired path and running background work alone", () => {
    const runner = makeRunner({ appliedSpawnIdentity: "claude-opus-5" });
    expect(releaseResidentOnMcpSignInChange(asRunner(runner), "x")).toBe(false);
    recordMcpSignInSpawn("s1", "[]");
    expect(releaseResidentOnMcpSignInChange(asRunner(runner), undefined)).toBe(false);
    Object.assign(runner, { backgroundWorkDescriptions: ["a build"] });
    expect(releaseResidentOnMcpSignInChange(asRunner(runner), "x")).toBe(false);
    expect(runner.agent!.kill).not.toHaveBeenCalled();
  });
});
