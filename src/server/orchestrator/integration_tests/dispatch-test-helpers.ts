import { vi } from "vitest";
import { EventEmitter } from "node:events";
import { prepareDispatch, type AgentDispatchInit, type PreparedDispatch } from "../prepared-dispatch.js";
import type { AgentDispatchOptions, SystemTurnDeps } from "../session-runner.js";
import { GitManager } from "../../shared/git.js";

// Test literals may omit fields; production queue conversions must preserve every field.
export function testDispatch(
  opts: Partial<AgentDispatchOptions> & { text: string },
): PreparedDispatch {
  return prepareDispatch(opts as AgentDispatchInit);
}

export interface FakeAgent extends EventEmitter {
  run: ReturnType<typeof vi.fn>;
  kill: ReturnType<typeof vi.fn>;
  removeAllListeners: () => this;
  setPermissionMode: ReturnType<typeof vi.fn>;
  sendUserMessage: ReturnType<typeof vi.fn>;
}

export function makeFakeAgent(onRun?: (agent: FakeAgent) => void): FakeAgent {
  const agent = new EventEmitter() as FakeAgent;
  agent.run = vi.fn(() => onRun?.(agent));
  agent.kill = vi.fn();
  agent.setPermissionMode = vi.fn();
  agent.sendUserMessage = vi.fn();
  return agent;
}

type ListenerDeps = SystemTurnDeps["listenerDeps"];

/** Manager entries are added to the stubs; every other field replaces its default. */
export function makeListenerDeps(
  { sessionManager, chatHistoryManager, ...over }: Omit<Partial<ListenerDeps>, "sessionManager" | "chatHistoryManager">
    & { sessionManager?: object; chatHistoryManager?: object } = {},
): ListenerDeps {
  return {
    sessionManager: {
      setAgentSessionId: vi.fn(),
      setLastTurnErrored: vi.fn(),
      get: vi.fn(),
      track: vi.fn(),
      touchUnlessResolved: vi.fn(),
      setMuted: vi.fn(),
      list: vi.fn().mockReturnValue([]),
      ...sessionManager,
    } as never,
    chatHistoryManager: {
      replaceInProgress: vi.fn(),
      finalizeInProgress: vi.fn(),
      append: vi.fn(),
      updateLastMessage: vi.fn().mockReturnValue(null),
      indexOfMessageId: vi.fn().mockReturnValue(-1),
      ...chatHistoryManager,
    } as never,
    usageManager: { record: vi.fn(), getSessionUsage: vi.fn(), getSessionTokenTotals: vi.fn() } as never,
    sseBroadcast: vi.fn(),
    broadcastLog: vi.fn(),
    getSelectedModel: () => undefined,
    ...over,
  };
}

/** Commits `sessionDir` with real git, as production's `autoCommit` does. */
export async function realAutoCommit(sessionDir: string, summary: string) {
  const git = new GitManager(sessionDir);
  const parentHash = await git.getHeadHash();
  const r = await git.autoCommit(summary);
  return { ...r, parentHash };
}

export function makeDispatchTurnDeps(agents: FakeAgent[], appended: unknown[]): {
  deps: SystemTurnDeps;
  sseBroadcast: ReturnType<typeof vi.fn>;
} {
  const sseBroadcast = vi.fn();
  const deps: SystemTurnDeps = {
    agentFactory: () => {
      const a = makeFakeAgent();
      agents.push(a);
      return a as unknown as ReturnType<SystemTurnDeps["agentFactory"]>;
    },
    autoCommit: vi.fn().mockResolvedValue({
      commitHash: null,
      parentHash: null,
      conflictedFiles: [],
      rebaseInProgress: false,
      secretFindings: [],
    }),
    scheduleAutoPush: vi.fn(),
    listenerDeps: makeListenerDeps({
      chatHistoryManager: { append: (_sid: string, msg: unknown) => { appended.push(msg); } },
      sseBroadcast,
    }),
    buildRunParams: vi.fn().mockResolvedValue({ prompt: "do work", cwd: "/tmp/s1" }),
  };
  return { deps, sseBroadcast };
}

/** Replaces `buildRunParams` with one that records each prompt. */
export function capturePrompts(deps: SystemTurnDeps): string[] {
  const prompts: string[] = [];
  deps.buildRunParams = vi.fn(async (_sid: string, _agentId: string, prompt: string) => {
    prompts.push(prompt);
    return { prompt, cwd: "/tmp/s1" } as never;
  });
  return prompts;
}

export async function flushTurn(): Promise<void> {
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setTimeout(r, 0));
}

export async function waitForTurn(fn: () => boolean, label = "condition", timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return;
    await flushTurn();
  }
  throw new Error(`Timed out waiting for ${label}`);
}
