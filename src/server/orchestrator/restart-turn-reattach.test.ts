import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import {
  followReportedTurn,
  followWorkerTurn,
  reattachInFlightTurns,
  stopWorkerAgent,
  unprobedAfterRestart,
  workerHasLiveTurn,
  workAfterRestart,
  workerHasLiveWork,
} from "./restart-turn-reattach.js";
import { BACKGROUND_TASK_TTL_MS } from "./background-task-tracker.js";
import type { SessionContainerManager } from "./session-container.js";
import type { SessionRunnerRegistry, SessionRunnerInterface } from "./session-runner.js";
import type { SessionManager } from "./sessions.js";
import type { WorkerAgentStatus } from "../shared/types.js";

async function startFakeWorker(
  status: Partial<WorkerAgentStatus>,
  laterStatus?: Partial<WorkerAgentStatus> | "fails",
): Promise<{ url: string; close: () => Promise<void>; probes: () => number }> {
  let probes = 0;
  const server = http.createServer((req, res) => {
    if (req.url?.startsWith("/agent/status")) {
      probes++;
      if (probes > 1 && laterStatus === "fails") {
        req.socket.destroy();
        return;
      }
      const body = probes > 1 && laterStatus && laterStatus !== "fails" ? laterStatus : status;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ running: false, latestSseSeq: 0, ...body }));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => { server.close(() => resolve()); }),
    probes: () => probes,
  };
}

interface Harness {
  deps: Parameters<typeof reattachInFlightTurns>[0];
  created: string[];
  resumed: string[];
  destroyed: string[];
  disposed: string[];
  runners: Map<string, FakeRunner>;
}

interface FakeRunner {
  agentBusy: boolean;
  viewerCount: number;
  disposed: boolean;
  declineDispose: boolean;
  preserveComposeOnDispose: boolean;
}

interface HarnessOpts {
  sessions?: Set<string>;
  existingRunners?: Map<string, Partial<FakeRunner>> | Set<string>;
  standby?: Set<string>;
  resumeResult?: boolean;
  reserved?: Set<string>;
  /** Sessions whose container Docker lists as running though discovery did not track it. */
  dockerRunning?: Set<string>;
  dockerFails?: boolean;
  parents?: Record<string, string>;
}

function makeHarness(
  containers: { sessionId: string; workerUrl: string; status?: string; workerBuildId?: string }[],
  opts: HarnessOpts = {},
): Harness {
  const created: string[] = [];
  const resumed: string[] = [];
  const destroyed: string[] = [];
  const disposed: string[] = [];
  const sessions = opts.sessions ?? new Set(containers.map((c) => c.sessionId));
  const runnerSpecs = opts.existingRunners instanceof Set
    ? new Map([...opts.existingRunners].map((id) => [id, {} as Partial<FakeRunner>]))
    : opts.existingRunners ?? new Map<string, Partial<FakeRunner>>();

  const runners = new Map<string, FakeRunner>();
  for (const [id, spec] of runnerSpecs) {
    runners.set(id, {
      agentBusy: false,
      viewerCount: 0,
      disposed: false,
      declineDispose: false,
      preserveComposeOnDispose: false,
      ...spec,
    });
  }

  const containerManager = {
    getAll: () => containers.map((c) => ({ ...c, status: c.status ?? "running" })),
    get: (id: string) => containerManager.getAll().find((c) => c.sessionId === id),
    dockerClient: {
      listContainers: async ({ filters }: { filters: { label: string[] } }) => {
        if (opts.dockerFails) throw new Error("docker is down");
        const id = filters.label[0].split("=")[1];
        return opts.dockerRunning?.has(id) ? [{ Id: `c-${id}` }] : [];
      },
    },
    isStandby: (id: string) => opts.standby?.has(id) ?? false,
    destroyAgentContainer: async (id: string) => { destroyed.push(id); },
  } as unknown as SessionContainerManager;

  const runnerRegistry = {
    get: (id: string) => runners.get(id) as unknown as SessionRunnerInterface | undefined,
    getOrCreate: (id: string) => {
      created.push(id);
      return {
        resumeInFlightTurn: async () => {
          resumed.push(id);
          return opts.resumeResult ?? true;
        },
      } as unknown as SessionRunnerInterface;
    },
    dispose: (id: string) => {
      disposed.push(id);
      const r = runners.get(id);
      if (r && !r.declineDispose) r.disposed = true;
    },
  } as unknown as SessionRunnerRegistry;

  const sessionManager = {
    isArchiving: () => false,
    setLastTurnErrored: () => {},
    get: (id: string) =>
      sessions.has(id)
        ? {
          id,
          title: `Title ${id}`,
          workspaceDir: `/ws/${id}`,
          archived: false,
          ...(opts.parents?.[id] ? { parentSessionId: opts.parents[id] } : {}),
          ...(opts.reserved?.has(id) ? { keepPreviewRunning: true } : {}),
        }
        : undefined,
  } as unknown as SessionManager;

  return {
    deps: {
      containerManager, runnerRegistry, sessionManager, defaultAgentId: "claude",
      orchestratorBuildId: "current-build",
      confirmDelayMs: 0,
    },
    created,
    resumed,
    destroyed,
    disposed,
    runners,
  };
}

describe("followWorkerTurn", () => {
  it("gives the session a runner and lets its first connect decide", async () => {
    const h = makeHarness([], { sessions: new Set(["s1"]), resumeResult: true });

    expect(await followWorkerTurn(h.deps, "s1")).toBe(true);
    expect(h.resumed).toEqual(["s1"]);
  });

  it("makes no runner for a session it does not know", async () => {
    const h = makeHarness([], { sessions: new Set(["s1"]) });

    expect(await followWorkerTurn(h.deps, "other")).toBe(false);
    expect(h.created).toEqual([]);
  });
});

describe("followReportedTurn", () => {
  const workers: { close: () => Promise<void> }[] = [];
  afterEach(async () => {
    for (const w of workers.splice(0)) await w.close();
  });

  async function reported(status: Partial<WorkerAgentStatus>, opts: HarnessOpts = {}): Promise<Harness> {
    const w = await startFakeWorker(status);
    workers.push(w);
    const h = makeHarness([{ sessionId: "s1", workerUrl: w.url }], opts);
    return h;
  }

  it("gives the session a runner when its worker has a turn in flight", async () => {
    const h = await reported({ running: true, turnActive: true });

    expect(await followReportedTurn(h.deps, "s1")).toBe(true);
    expect(h.resumed).toEqual(["s1"]);
  });

  it("makes no runner when the worker has no turn in flight, or the session has no container", async () => {
    const h = await reported({ running: true, turnActive: false, backgroundTaskCount: 1 });

    expect(await followReportedTurn(h.deps, "s1")).toBe(false);
    expect(await followReportedTurn(h.deps, "other")).toBe(false);
    expect(h.created).toEqual([]);
  });

  // The worker's status cannot say that no work is left, and a missing container is not proof
  // that it ended (docs/288-agent-merge-arming plan.md, "Nothing clears that mark").
  it("keeps the mark of a failed boot probe when the worker then reports no turn, or has no container", async () => {
    unprobedAfterRestart.add("s1").add("other");
    try {
      const h = await reported({ running: true, turnActive: false });

      await followReportedTurn(h.deps, "s1");
      await followReportedTurn(h.deps, "other");

      expect([...unprobedAfterRestart].sort()).toEqual(["other", "s1"]);
    } finally {
      unprobedAfterRestart.delete("s1");
      unprobedAfterRestart.delete("other");
    }
  });
});

describe("stopWorkerAgent", () => {
  let server: http.Server | undefined;
  afterEach(async () => {
    await new Promise<void>((resolve) => { if (server) server.close(() => resolve()); else resolve(); });
    server = undefined;
  });

  /** A worker whose resident agent keeps background tasks until it is killed, as the worker's own slot does. */
  async function workerWithResident(status: Partial<WorkerAgentStatus>) {
    let current: Partial<WorkerAgentStatus> = { running: true, latestSseSeq: 0, ...status };
    const kills: unknown[] = [];
    server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (chunk: Buffer) => { body += chunk.toString(); });
      req.on("end", () => {
        res.writeHead(200, { "Content-Type": "application/json" });
        if (req.url?.startsWith("/agent/kill")) {
          kills.push(body ? JSON.parse(body) : null);
          current = { running: false, latestSseSeq: 0, turnActive: false, backgroundTaskCount: 0 };
          res.end(JSON.stringify({ killed: true }));
          return;
        }
        res.end(JSON.stringify(current));
      });
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    const containerManager = {
      get: (id: string) => (id === "s1" ? { sessionId: "s1", workerUrl: `http://127.0.0.1:${port}`, status: "running" } : undefined),
    } as unknown as SessionContainerManager;
    return { containerManager, kills };
  }

  it("kills the resident agent a session without a runner still works in, and only that one", async () => {
    const { containerManager, kills } = await workerWithResident({ turnActive: false, backgroundTaskCount: 2, runToken: "tok-1" });
    expect(await workerHasLiveWork(containerManager, "s1")).toBe(true);
    // A background job alone does not hold a timer back (docs/354-session-timers).
    expect(await workerHasLiveTurn(containerManager, "s1")).toBe(false);

    expect(await stopWorkerAgent(containerManager, "s1")).toBe(true);
    expect(kills).toEqual([{ runToken: "tok-1" }]);
    expect(await workerHasLiveWork(containerManager, "s1")).toBe(false);
  });

  it("sees a turn, also one that the CLI started itself, and takes no answer for one", async () => {
    const turn = await workerWithResident({ turnActive: true });
    expect(await workerHasLiveTurn(turn.containerManager, "s1")).toBe(true);
    const ownWake = await workerWithResident({ turnActive: false, selfWakeActive: true });
    expect(await workerHasLiveTurn(ownWake.containerManager, "s1")).toBe(true);
    const silent = { get: () => ({ status: "running", workerUrl: "http://127.0.0.1:1" }) } as unknown as SessionContainerManager;
    expect(await workerHasLiveTurn(silent, "s1")).toBe(true);
  });

  it("tells work after a restart from no answer, also for a container that rediscovery missed", async () => {
    const working = await workerWithResident({ turnActive: true });
    expect(await workAfterRestart(working.containerManager, "s1")).toBe("working");
    server?.close();
    for (const [status, answer] of [
      [{ otherWork: true }, "working"],
      [{ otherWork: false, backgroundTaskCount: 1 }, "working"],
      [{}, "unknown"],
    ] as const) {
      const worker = await workerWithResident({ turnActive: false, ...status });
      expect(await workAfterRestart(worker.containerManager, "s1")).toBe(answer);
      server?.close();
    }
    const idle = await workerWithResident({ turnActive: false, otherWork: false });
    expect(await workAfterRestart(idle.containerManager, "s1")).toBe("idle");
    expect(await workAfterRestart(null, "s1")).toBe("idle");

    // Without a runner nothing ends a background task that never ends, and auto-merge would wait for ever.
    const endless = await workerWithResident({ turnActive: false, otherWork: false, backgroundTaskCount: 1 });
    const uptime = vi.spyOn(process, "uptime").mockReturnValue(BACKGROUND_TASK_TTL_MS / 1000);
    expect(await workAfterRestart(endless.containerManager, "s1")).toBe("idle");
    uptime.mockRestore();

    const untracked = (listContainers: () => Promise<unknown[]>) =>
      ({ get: () => undefined, dockerClient: { listContainers } }) as unknown as SessionContainerManager;
    expect(await workAfterRestart(untracked(async () => []), "s1")).toBe("idle");
    expect(await workAfterRestart(untracked(async () => [{ Id: "c1" }]), "s1")).toBe("unknown");
    expect(await workAfterRestart(untracked(async () => { throw new Error("docker is down"); }), "s1")).toBe("unknown");
    const silent = { get: () => ({ status: "running", workerUrl: "http://127.0.0.1:1" }) } as unknown as SessionContainerManager;
    expect(await workAfterRestart(silent, "s1")).toBe("unknown");
  });

  it("does nothing for a worker with no resident agent, or a session with no running container", async () => {
    const { containerManager, kills } = await workerWithResident({ running: false, turnActive: false, terminalActive: true });
    // The user's shell keeps no run going, and Stop cannot end it.
    expect(await workerHasLiveWork(containerManager, "s1")).toBe(false);
    expect(await stopWorkerAgent(containerManager, "s1")).toBe(false);
    expect(await stopWorkerAgent(containerManager, "other")).toBe(false);
    expect(kills).toEqual([]);
  });
});

describe("reattachInFlightTurns", () => {
  const workers: { close: () => Promise<void> }[] = [];

  beforeEach(() => { workers.length = 0; });
  afterEach(async () => { for (const w of workers) await w.close(); });

  async function worker(
    status: Partial<WorkerAgentStatus>,
    laterStatus?: Partial<WorkerAgentStatus>,
  ): Promise<string> {
    const w = await startFakeWorker(status, laterStatus);
    workers.push(w);
    return w.url;
  }

  it("reattaches a session whose worker still has a turn in flight", async () => {
    const url = await worker({ running: true, turnActive: true, turnStartSseSeq: 3, latestSseSeq: 9 });
    const h = makeHarness([{ sessionId: "s1", workerUrl: url }]);

    const adopted = await reattachInFlightTurns(h.deps);

    expect(adopted).toBe(1);
    expect(h.created).toEqual(["s1"]);
    expect(h.resumed).toEqual(["s1"]);
  });

  it("reclaims a stale container whose agent process is stopped, without recreating it", async () => {
    const url = await worker({ running: false, turnActive: false, latestSseSeq: 9 });
    const h = makeHarness([{ sessionId: "s1", workerUrl: url, workerBuildId: "old-build" }]);

    expect(await reattachInFlightTurns(h.deps)).toBe(0);
    expect(h.destroyed).toEqual(["s1"]);
    expect(h.created).toEqual([]);
    expect(h.resumed).toEqual([]);
  });

  it("reclaims a stale container whose agent CLI is merely idle-resident", async () => {
    const url = await worker({ running: true, turnActive: false, latestSseSeq: 9 });
    const h = makeHarness([{ sessionId: "s1", workerUrl: url, workerBuildId: "old-build" }]);

    expect(await reattachInFlightTurns(h.deps)).toBe(0);
    expect(h.destroyed).toEqual(["s1"]);
    expect(h.created).toEqual([]);
  });

  it("leaves a stale idle worker alone while it has outstanding background tasks", async () => {
    const url = await worker({ running: true, turnActive: false, backgroundTaskCount: 1 });
    const h = makeHarness([{ sessionId: "s1", workerUrl: url, workerBuildId: "old-build" }]);

    expect(await reattachInFlightTurns(h.deps)).toBe(0);
    expect(h.destroyed).toEqual([]);
  });

  it("leaves a stale worker alone while a self-woken turn is in flight", async () => {
    const url = await worker({ running: true, turnActive: false, selfWakeActive: true });
    const h = makeHarness([{ sessionId: "s1", workerUrl: url, workerBuildId: "old-build" }]);

    expect(await reattachInFlightTurns(h.deps)).toBe(0);
    expect(h.destroyed).toEqual([]);
  });

  // Its runner would restart the session's Compose services under the task that uses them.
  it("creates no runner for a session with outstanding background tasks", async () => {
    const url = await worker({ running: true, turnActive: false, backgroundTaskCount: 1 });
    const h = makeHarness([{ sessionId: "s1", workerUrl: url }]);

    expect(await reattachInFlightTurns(h.deps)).toBe(0);
    expect(h.created).toEqual([]);
  });

  it("leaves a stale worker alone while a terminal or an install is live", async () => {
    const term = await worker({ running: true, turnActive: false, terminalActive: true });
    const inst = await worker({ running: false, turnActive: false, installRunning: true });
    const h = makeHarness([
      { sessionId: "terminal", workerUrl: term, workerBuildId: "old-build" },
      { sessionId: "installing", workerUrl: inst, workerBuildId: "old-build" },
    ]);

    expect(await reattachInFlightTurns(h.deps)).toBe(0);
    expect(h.destroyed).toEqual([]);
  });

  it("re-probes before destroying, keeps a worker that woke in between, and adopts a turn that started", async () => {
    const woke = await worker(
      { running: true, turnActive: false },
      { running: true, turnActive: false, selfWakeActive: true },
    );
    const started = await worker(
      { running: true, turnActive: false },
      { running: true, turnActive: true },
    );
    const h = makeHarness([
      { sessionId: "self-woke", workerUrl: woke, workerBuildId: "old-build" },
      { sessionId: "turn-started", workerUrl: started, workerBuildId: "old-build" },
    ]);

    expect(await reattachInFlightTurns(h.deps)).toBe(1);
    expect(h.destroyed).toEqual([]);
    // The server is not listening yet, so the worker's own report of that turn was lost.
    expect(h.resumed).toEqual(["turn-started"]);
  });

  it("keeps a worker whose confirming probe fails", async () => {
    const w = await startFakeWorker({ running: true, turnActive: false }, "fails");
    workers.push(w);
    const h = makeHarness([{ sessionId: "s1", workerUrl: w.url, workerBuildId: "old-build" }]);

    expect(await reattachInFlightTurns(h.deps)).toBe(0);
    expect(w.probes()).toBe(2);
    expect(h.destroyed).toEqual([]);
  });

  it("never reclaims a session holding an always-on preview reservation", async () => {
    const url = await worker({ running: true, turnActive: false });
    const h = makeHarness(
      [{ sessionId: "s1", workerUrl: url, workerBuildId: "old-build" }],
      { reserved: new Set(["s1"]) },
    );

    expect(await reattachInFlightTurns(h.deps)).toBe(0);
    expect(h.destroyed).toEqual([]);
    expect(h.disposed).toEqual([]);
  });

  it("disposes an existing bootstrap runner before reclaiming its stale container", async () => {
    const url = await worker({ running: false, turnActive: false });
    const h = makeHarness(
      [{ sessionId: "s1", workerUrl: url, workerBuildId: "old-build" }],
      { existingRunners: new Set(["s1"]) },
    );

    expect(await reattachInFlightTurns(h.deps)).toBe(0);
    expect(h.disposed).toEqual(["s1"]);
    expect(h.destroyed).toEqual(["s1"]);
    expect(h.created).toEqual([]);
    expect(h.runners.get("s1")?.preserveComposeOnDispose).toBe(true);
  });

  it("leaves the container alone when its runner is busy or has a viewer", async () => {
    const url = await worker({ running: true, turnActive: false });
    const h = makeHarness(
      [
        { sessionId: "busy", workerUrl: url, workerBuildId: "old-build" },
        { sessionId: "watched", workerUrl: url, workerBuildId: "old-build" },
      ],
      {
        existingRunners: new Map([
          ["busy", { agentBusy: true }],
          ["watched", { viewerCount: 1 }],
        ]),
      },
    );

    expect(await reattachInFlightTurns(h.deps)).toBe(0);
    expect(h.disposed).toEqual([]);
    expect(h.destroyed).toEqual([]);
  });

  it("leaves the container alone when its runner declines disposal", async () => {
    const url = await worker({ running: true, turnActive: false });
    const h = makeHarness(
      [{ sessionId: "s1", workerUrl: url, workerBuildId: "old-build" }],
      { existingRunners: new Map([["s1", { declineDispose: true }]]) },
    );

    expect(await reattachInFlightTurns(h.deps)).toBe(0);
    expect(h.disposed).toEqual(["s1"]);
    expect(h.destroyed).toEqual([]);
    expect(h.runners.get("s1")?.preserveComposeOnDispose).toBe(false);
  });

  it("preserves a stale container while its turn is active", async () => {
    const url = await worker({ running: true, turnActive: true, latestSseSeq: 9 });
    const h = makeHarness([{ sessionId: "s1", workerUrl: url, workerBuildId: "old-build" }]);

    expect(await reattachInFlightTurns(h.deps)).toBe(1);
    expect(h.destroyed).toEqual([]);
    expect(h.created).toEqual(["s1"]);
    expect(h.resumed).toEqual(["s1"]);
  });

  it("does not reclaim an idle agent when the worker is current or its build is unknown", async () => {
    const url = await worker({ running: false, turnActive: false });
    const residentUrl = await worker({ running: true, turnActive: false });
    const h = makeHarness([
      { sessionId: "current", workerUrl: url, workerBuildId: "current-build" },
      { sessionId: "current-resident", workerUrl: residentUrl, workerBuildId: "current-build" },
      { sessionId: "unknown", workerUrl: url },
    ]);

    expect(await reattachInFlightTurns(h.deps)).toBe(0);
    expect(h.destroyed).toEqual([]);
    expect(h.created).toEqual([]);
  });

  it("skips standby containers, archived/unknown sessions, and live turns that already have a runner", async () => {
    const url = await worker({ running: true, turnActive: true });
    const h = makeHarness(
      [
        { sessionId: "standby", workerUrl: url, workerBuildId: "old-build" },
        { sessionId: "unknown", workerUrl: url, workerBuildId: "old-build" },
        { sessionId: "has-runner", workerUrl: url, workerBuildId: "old-build" },
        { sessionId: "stopped", workerUrl: url, status: "exited", workerBuildId: "old-build" },
      ],
      {
        standby: new Set(["standby"]),
        sessions: new Set(["standby", "has-runner", "stopped"]),
        existingRunners: new Set(["has-runner"]),
      },
    );

    expect(await reattachInFlightTurns(h.deps)).toBe(0);
    expect(h.created).toEqual([]);
    expect(h.destroyed).toEqual([]);
  });

  it("keeps going when one worker is unreachable, and leaves its container untouched", async () => {
    const live = await worker({ running: true, turnActive: true });
    const h = makeHarness([
      { sessionId: "dead", workerUrl: "http://127.0.0.1:1", workerBuildId: "old-build" },
      { sessionId: "live", workerUrl: live },
    ]);

    expect(await reattachInFlightTurns(h.deps)).toBe(1);
    expect(h.created).toEqual(["live"]);
    expect(h.destroyed).toEqual([]);
  });

  it("treats a legacy worker (no turnActive field) as neither adoptable nor idle", async () => {
    const url = await worker({ running: true, latestSseSeq: 4 });
    const h = makeHarness([{ sessionId: "s1", workerUrl: url, workerBuildId: "old-build" }]);

    expect(await reattachInFlightTurns(h.deps)).toBe(0);
    expect(h.created).toEqual([]);
    expect(h.destroyed).toEqual([]);
  });

  it("is a no-op without a container manager (local / test runtime)", async () => {
    const h = makeHarness([]);
    expect(await reattachInFlightTurns({ ...h.deps, containerManager: null })).toBe(0);
  });

  describe("unfinished turn rows", () => {
    // A stateful stand-in: closing or finalizing a session's rows takes them out of the list.
    function history(sessionsWithRows: string[]) {
      const open = new Set(sessionsWithRows);
      const finalized: string[] = [];
      const notices: { sessionId: string; text: string }[] = [];
      return {
        finalized,
        notices,
        chatHistoryManager: {
          sessionsWithInProgressRows: () => [...open],
          finalizeInheritedInProgress: (id: string) => { if (open.delete(id)) finalized.push(id); },
          closeInterruptedTurn: (id: string, text: string, alongside?: () => void) => {
            if (!open.has(id)) return false;
            alongside?.();
            open.delete(id);
            notices.push({ sessionId: id, text });
            return true;
          },
        },
      };
    }

    function inbox(opts: { fails?: boolean } = {}) {
      const added: { sessionId: string; body: string }[] = [];
      return {
        added,
        sessionInbox: {
          add: (sessionId: string, m: { body: string }) => {
            if (opts.fails) throw new Error("inbox is broken");
            added.push({ sessionId, body: m.body });
          },
        },
      };
    }

    const BOOT = () => new Date("2026-12-28T09:43:15Z");

    it("finalizes the rows of a turn its worker reports as ended", async () => {
      const idle = await worker({ running: true, turnActive: false });
      const legacyStopped = await worker({ running: false });
      const stale = await worker({ running: false, turnActive: false });
      const h = makeHarness([
        { sessionId: "ended", workerUrl: idle, workerBuildId: "current-build" },
        { sessionId: "legacy-stopped", workerUrl: legacyStopped, workerBuildId: "current-build" },
        { sessionId: "reclaimed", workerUrl: stale, workerBuildId: "old-build" },
      ]);
      const { finalized, notices, chatHistoryManager } = history(["ended", "legacy-stopped", "reclaimed"]);

      await reattachInFlightTurns({ ...h.deps, chatHistoryManager });

      expect(h.destroyed).toEqual(["reclaimed"]);
      expect(finalized.sort()).toEqual(["ended", "legacy-stopped", "reclaimed"]);
      expect(notices).toEqual([]);
    });

    // docs/357-interrupted-turn-notice — the 2026-12-28 incident: the host shut down mid-turn.
    it("closes with a notice the turn of a session whose container stopped with the restart", async () => {
      const h = makeHarness(
        [{ sessionId: "exited", workerUrl: "http://127.0.0.1:1", status: "exited" }],
        { sessions: new Set(["exited", "child", "parent"]), parents: { child: "parent" } },
      );
      const { finalized, notices, chatHistoryManager } = history(["exited", "child"]);
      const { added, sessionInbox } = inbox();

      await reattachInFlightTurns({ ...h.deps, chatHistoryManager, sessionInbox, now: BOOT });

      expect(finalized).toEqual([]);
      expect(notices.map((n) => n.sessionId).sort()).toEqual(["child", "exited"]);
      expect(notices[0].text).toContain("interrupted by a restart of ShipIt at 2026-12-28 09:43 UTC");
      expect(added).toEqual([{ sessionId: "parent", body: expect.stringContaining("Child session stopped mid-turn: Title child (child)") }]);
      expect(h.created).toEqual([]);
    });

    // Discovery can miss a live container; the runner that later gets a new container finalizes.
    it("leaves the rows when Docker lists a container discovery missed, or does not answer", async () => {
      const missed = makeHarness([], { sessions: new Set(["missed"]), dockerRunning: new Set(["missed"]) });
      const missedRows = history(["missed"]);
      await reattachInFlightTurns({ ...missed.deps, chatHistoryManager: missedRows.chatHistoryManager, now: BOOT });

      const down = makeHarness([], { sessions: new Set(["unknown"]), dockerFails: true });
      const downRows = history(["unknown"]);
      await reattachInFlightTurns({ ...down.deps, chatHistoryManager: downRows.chatHistoryManager, now: BOOT });

      expect([...missedRows.notices, ...downRows.notices]).toEqual([]);
      expect([...missedRows.finalized, ...downRows.finalized]).toEqual([]);
    });

    it("closes nothing when it cannot list the unfinished turns", async () => {
      const h = makeHarness([], { sessions: new Set(["s1"]) });
      const { finalized, notices, chatHistoryManager } = history(["s1"]);
      let calls = 0;
      const flaky = {
        ...chatHistoryManager,
        sessionsWithInProgressRows: () => {
          if (calls++ === 0) throw new Error("database is busy");
          return chatHistoryManager.sessionsWithInProgressRows();
        },
      };

      await reattachInFlightTurns({ ...h.deps, containerManager: null, chatHistoryManager: flaky, now: BOOT });

      expect([...notices, ...finalized]).toEqual([]);
    });

    it("tells no parent that is archived or gone", async () => {
      const h = makeHarness([], { sessions: new Set(["child"]), parents: { child: "gone" } });
      const { notices, chatHistoryManager } = history(["child"]);
      const { added, sessionInbox } = inbox();

      await reattachInFlightTurns({ ...h.deps, chatHistoryManager, sessionInbox, now: BOOT });

      expect(notices.map((n) => n.sessionId)).toEqual(["child"]);
      expect(added).toEqual([]);
    });

    // The parent's notice has no other retry: the open rows are what the next boot finds.
    it.each([["with containers", false], ["in local mode", true]])(
      "leaves the turn open when its parent's inbox cannot be written (%s)",
      async (_mode, local) => {
        const h = makeHarness([], { sessions: new Set(["child", "parent"]), parents: { child: "parent" } });
        const { notices, finalized, chatHistoryManager } = history(["child"]);
        const { sessionInbox } = inbox({ fails: true });

        await reattachInFlightTurns({
          ...h.deps, ...(local ? { containerManager: null } : {}), chatHistoryManager, sessionInbox, now: BOOT,
        });

        expect(notices).toEqual([]);
        expect(finalized).toEqual([]);
        expect(chatHistoryManager.sessionsWithInProgressRows()).toEqual(["child"]);
      },
    );

    it("leaves the rows of a turn that is, or may be, still in flight", async () => {
      const live = await worker({ running: true, turnActive: true });
      const legacyRunning = await worker({ running: true });
      const started = await worker({ running: true, turnActive: false }, { running: true, turnActive: true });
      const h = makeHarness([
        { sessionId: "live", workerUrl: live },
        { sessionId: "legacy-running", workerUrl: legacyRunning },
        { sessionId: "unreachable", workerUrl: "http://127.0.0.1:1" },
        { sessionId: "started-between-probes", workerUrl: started, workerBuildId: "old-build" },
      ]);
      const { finalized, notices, chatHistoryManager } = history(["live", "legacy-running", "unreachable", "started-between-probes"]);

      await reattachInFlightTurns({ ...h.deps, chatHistoryManager });

      expect(finalized).toEqual([]);
      expect(notices).toEqual([]);
    });

    it("closes every session's rows with a notice without a container manager, where no agent outlives a restart", async () => {
      const h = makeHarness([], { sessions: new Set(["s1"]) });
      const { finalized, notices, chatHistoryManager } = history(["s1", "unknown-session"]);

      await reattachInFlightTurns({ ...h.deps, containerManager: null, chatHistoryManager, now: BOOT });

      expect(notices.map((n) => n.sessionId)).toEqual(["s1"]);
      expect(finalized).toEqual(["unknown-session"]);
    });
  });
});
