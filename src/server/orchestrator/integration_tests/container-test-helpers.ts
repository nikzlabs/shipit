import { EventEmitter } from "node:events";
import http from "node:http";
import net from "node:net";
import type { AgentProcess, AgentProcessEvents, AgentId, AgentRunParams } from "../../shared/types.js";
import type { ContainerSessionRunner } from "../container-session-runner.js";
import type { SystemTurnDeps } from "../session-runner.js";
import type { AgentListenerDeps } from "../ws-handlers/agent-listeners.js";

export class FakeWorkerAgent extends EventEmitter<AgentProcessEvents> implements AgentProcess {
  readonly agentId: AgentId;
  readonly isStreaming: boolean;

  runCalled = false;
  lastParams: AgentRunParams | null = null;
  killed = false;
  interrupted = false;
  stdinData: string[] = [];
  /** User messages alone; `stdinData` also holds raw stdin writes. */
  sentMessages: string[] = [];

  constructor(opts: { agentId?: AgentId; isStreaming?: boolean } = {}) {
    super();
    this.agentId = opts.agentId ?? "claude";
    this.isStreaming = opts.isStreaming ?? false;
  }

  run(params: AgentRunParams): void {
    this.runCalled = true;
    this.lastParams = params;
  }
  writeStdin(data: string): void { this.stdinData.push(data); }
  sendUserMessage(text: string): void {
    this.sentMessages.push(text);
    this.writeStdin(text);
  }
  interrupt(): void { this.interrupted = true; }
  kill(): void { this.killed = true; }
  writeMcpConfig(): { mcpConfigPath?: string; runtimeEnv?: Record<string, string>; cleanup?: () => void } {
    return {};
  }
}

export class StubTerminal extends EventEmitter {
  startCalled = false;
  lastCwd = "";
  lastCols = 0;
  lastRows = 0;
  writtenData: string[] = [];
  resizedTo: { cols: number; rows: number }[] = [];
  killed = false;
  paused = false;

  start(cwd: string, cols: number, rows: number): void {
    this.startCalled = true;
    this.lastCwd = cwd;
    this.lastCols = cols;
    this.lastRows = rows;
  }

  write(data: string): void { this.writtenData.push(data); }
  resize(cols: number, rows: number): void { this.resizedTo.push({ cols, rows }); }
  pause(): void { this.paused = true; }
  resume(): void { this.paused = false; }
  kill(): void { this.killed = true; }
  get running(): boolean { return this.startCalled; }
}

export class StubWatcher extends EventEmitter {
  startCalled = false;
  stopCalled = false;
  lastPath = "";

  start(path: string): void {
    this.startCalled = true;
    this.lastPath = path;
  }

  stop(): void { this.stopCalled = true; }
  removeAllListeners() { super.removeAllListeners(); return this; }

  simulateChanges(paths: string[]) {
    this.emit("changes", paths);
  }
}

export function createFakeDocker() {
  let containerCounter = 0;
  const containers = new Map<string, {
    id: string; started: boolean; labels: Record<string, string>; ip: string;
    hostConfig: Record<string, unknown>;
  }>();
  const eventEmitter = new EventEmitter();

  return {
    _containers: containers,
    _eventEmitter: eventEmitter,

    ping: async () => "OK",
    createNetwork: async () => ({ id: "net-fake" }),
    getNetwork: () => ({
      inspect: async () => { throw new Error("not found"); },
    }),

    createContainer: async (opts: { Labels?: Record<string, string>; HostConfig?: Record<string, unknown> }) => {
      containerCounter++;
      const id = `fake-container-${containerCounter}`;
      const ip = `127.0.0.${containerCounter + 2}`;
      containers.set(id, {
        id, started: false, labels: opts.Labels ?? {}, ip,
        hostConfig: opts.HostConfig ?? {},
      });

      return {
        id,
        start: async () => { containers.get(id)!.started = true; },
        inspect: async () => ({
          id,
          NetworkSettings: {
            Networks: { "shipit-test": { IPAddress: ip } },
          },
        }),
        stop: async () => { if (containers.has(id)) containers.get(id)!.started = false; },
        remove: async () => { containers.delete(id); },
      };
    },

    getContainer: (id: string) => ({
      inspect: async () => {
        const c = [...containers.values()].find((v) => v.id === id);
        if (!c) throw new Error("not found");
        return {
          id,
          NetworkSettings: {
            Networks: { "shipit-test": { IPAddress: c.ip } },
          },
        };
      },
      stop: async () => { if (containers.has(id)) containers.get(id)!.started = false; },
      remove: async () => { containers.delete(id); },
    }),

    // Preserve label filtering to distinguish standby and Compose cleanup.
    listContainers: async (opts?: { filters?: { label?: string[] } }) => {
      const wanted = opts?.filters?.label ?? [];
      return [...containers.values()]
        .filter((c) => wanted.every((f) => {
          const eq = f.indexOf("=");
          if (eq === -1) return f in c.labels;
          return c.labels[f.slice(0, eq)] === f.slice(eq + 1);
        }))
        .map((c) => ({
          Id: c.id,
          Labels: c.labels,
          State: c.started ? "running" : "exited",
        }));
    },

    getEvents: async () => eventEmitter,
  };
}

type RestartListenerDeps =
  & Pick<AgentListenerDeps, "sessionManager" | "chatHistoryManager" | "usageManager">
  & Partial<AgentListenerDeps>;

export function restartTurnDeps(
  runner: ContainerSessionRunner,
  listenerDeps: RestartListenerDeps,
  overrides: Partial<Omit<SystemTurnDeps, "listenerDeps">> = {},
): SystemTurnDeps {
  return {
    agentFactory: (agentId) => runner.createAgent(agentId),
    autoCommit: async () => ({
      commitHash: null, parentHash: null, conflictedFiles: [], rebaseInProgress: false, secretFindings: [], unreadable: null, hookFailure: null,
    }),
    scheduleAutoPush: () => {},
    buildRunParams: async (_sessionId, _agentId, prompt) => ({ prompt, cwd: "/workspace" }),
    ...overrides,
    listenerDeps: {
      sseBroadcast: () => {},
      broadcastLog: () => {},
      getSelectedModel: () => undefined,
      ...listenerDeps,
    },
  };
}

// Avoid port 9100 and bridge IPs: fixture recovery could kill real session workers.
// This port is closed, not reserved; another process could bind it later.
export async function allocateDeadLoopbackPort(): Promise<number> {
  const srv = net.createServer();
  const port = await new Promise<number>((resolve, reject) => {
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      resolve((srv.address() as net.AddressInfo).port);
    });
  });
  await new Promise<void>((resolve, reject) => {
    srv.close((err) => (err ? reject(err) : resolve()));
  });
  return port;
}

export function collectSSE(
  workerUrl: string,
  onEvent: (type: string, data: unknown) => void,
): { close: () => void } {
  const url = new URL("/events", workerUrl);
  const req = http.request(
    { hostname: url.hostname, port: url.port, path: url.pathname, method: "GET", headers: { Accept: "text/event-stream" } },
    (res) => {
      let buffer = "";
      let currentEvent = "";
      let currentData = "";
      res.setEncoding("utf-8");
      res.on("data", (chunk: string) => {
        buffer += chunk;
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          if (line.startsWith("event: ")) currentEvent = line.slice(7).trim();
          else if (line.startsWith("data: ")) currentData = line.slice(6);
          else if (line === "") {
            if (currentEvent && currentData) {
              try { onEvent(currentEvent, JSON.parse(currentData)); } catch { /* ignore */ }
            }
            currentEvent = "";
            currentData = "";
          }
        }
      });
    },
  );
  req.end();
  return { close: () => req.destroy() };
}

export async function waitFor(fn: () => boolean, timeoutMs = 3000, label = "condition"): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error(`waitFor(${label}) timed out after ${timeoutMs}ms`);
}
