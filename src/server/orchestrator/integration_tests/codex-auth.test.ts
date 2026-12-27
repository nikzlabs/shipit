import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ChildProcess } from "node:child_process";
import { buildApp } from "../index.js";
import { GitManager } from "../../shared/git.js";
import { SessionManager } from "../sessions.js";
import { ChatHistoryManager } from "../chat-history.js";
import { AuthManager } from "../agents/claude/auth-manager.js";
import { AgentRegistry } from "../../shared/agent-registry.js";
import { CodexAuthManager, type SpawnFn } from "../agents/codex/auth-manager.js";
import {
  StubAuthManager,
  createTestCredentialStore,
  createTestDatabaseManager,
  recordSse,
  waitFor,
} from "./test-helpers.js";
import { DatabaseManager } from "../../shared/database.js";
import type { FastifyInstance } from "fastify";

/** Canonical stdout the real CLI prints (sans ANSI), URL + one-time code. */
const CANONICAL_OUTPUT =
  "Welcome to Codex\n\n" +
  "1. Open this link in your browser and sign in to your account\n" +
  "   https://auth.openai.com/codex/device\n\n" +
  "2. Enter this one-time code (expires in 15 minutes)\n" +
  "   K8RE-8MIGC\n";

class FakeChildProcess extends EventEmitter {
  pid = 4242;
  stdout = new Readable({ read() {} });
  stderr = new Readable({ read() {} });
  killed = false;
  kill(_signal?: NodeJS.Signals | number): boolean {
    this.killed = true;
    return true;
  }
}

function makeSpawn(): { proc: FakeChildProcess; spawnFn: SpawnFn } {
  const proc = new FakeChildProcess();
  const spawnFn: SpawnFn = () => proc as unknown as ChildProcess;
  return { proc, spawnFn };
}

/** Takes the event off the record, so a second wait for it needs a later one. */
async function takeEvent(
  sse: Awaited<ReturnType<typeof recordSse>>,
  event: string,
  predicate: (data: Record<string, unknown>) => boolean = () => true,
): Promise<Record<string, unknown>> {
  let index = -1;
  await waitFor(() => {
    index = sse.events.findIndex((e) => e.event === event && predicate(e.data as Record<string, unknown>));
    return index !== -1;
  }, `SSE ${event}`, 4000);
  return sse.events.splice(index, 1)[0].data as Record<string, unknown>;
}

const findCodex = (
  data: Record<string, unknown>,
): { hasRunnableModels?: boolean; reasoning?: { options: unknown[] } } | undefined =>
  (
    data.agents as
      | { id: string; hasRunnableModels?: boolean; reasoning?: { options: unknown[] } }[]
      | undefined
  )?.find((a) => a.id === "codex");

describe("Integration: Codex device-auth flow (HTTP -> SSE -> agent_list)", () => {
  let app: FastifyInstance;
  let port: number;
  let tmpDir: string;
  let dbManager: DatabaseManager;
  let codexAuthManager: CodexAuthManager;
  let fakeProc: FakeChildProcess;
  let authFilePath: string;
  let savedOpenAIKey: string | undefined;
  let sse: Awaited<ReturnType<typeof recordSse>> | null = null;

  const createCodexAccount = async (): Promise<string> => {
    const res = await app.inject({
      method: "POST",
      url: "/api/provider-accounts",
      payload: { provider: "codex" },
    });
    expect(res.statusCode).toBe(200);
    const { account } = res.json() as { account: { id: string } };
    authFilePath = path.join(tmpDir, "provider-accounts", "codex", account.id, ".codex", "auth.json");
    fs.mkdirSync(path.dirname(authFilePath), { recursive: true });
    return account.id;
  };

  const startAccountLogin = (accountId: string) =>
    app.inject({ method: "POST", url: `/api/provider-accounts/codex/${accountId}/login` });

  beforeEach(async () => {
    dbManager = createTestDatabaseManager();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "shipit-codex-auth-"));
    // Disable the API-key fallback so it cannot mask device-auth failure.
    savedOpenAIKey = process.env.OPENAI_API_KEY;
    delete process.env.OPENAI_API_KEY;

    authFilePath = path.join(tmpDir, "codex-auth.json");

    const { proc, spawnFn } = makeSpawn();
    fakeProc = proc;
    codexAuthManager = new CodexAuthManager({
      spawn: spawnFn,
      checkAuthFile: () => fs.existsSync(authFilePath) && fs.statSync(authFilePath).size > 0,
      timeoutMs: 60_000,
    });

    const registry = new AgentRegistry({
      checkBinary: async (binary) => binary === "claude" || binary === "codex",
      checkClaudeAuth: () => true,
      checkCodexAuth: () => codexAuthManager.checkCredentials(),
    });
    await registry.detect();

    app = await buildApp({
      credentialStore: createTestCredentialStore(tmpDir),
      createGitManager: (dir: string) => new GitManager(dir),
      sessionManager: new SessionManager(dbManager),
      chatHistoryManager: new ChatHistoryManager(dbManager),
      authManager: new StubAuthManager() as unknown as AuthManager,
      agentRegistry: registry,
      codexAuthManager,
      // Keep account creation out of the real credentials directory.
      credentialsDir: tmpDir,
      workspaceDir: tmpDir,
      serveStatic: false,
    });

    const address = await app.listen({ port: 0, host: "127.0.0.1" });
    port = Number(/:(\d+)$/.exec(address)?.[1] ?? 0);
  });

  afterEach(async () => {
    sse?.close();
    sse = null;
    codexAuthManager.cancel();
    await app.close();
    dbManager.close();
    await new Promise((r) => setTimeout(r, 50));
    if (savedOpenAIKey !== undefined) process.env.OPENAI_API_KEY = savedOpenAIKey;
    else delete process.env.OPENAI_API_KEY;
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
      // Ignore cleanup errors
    }
  });

  it("drives the device flow end to end and flips codex hasRunnableModels", async () => {
    sse = await recordSse(port);

    const initial = await takeEvent(sse, "agent_list", (d) => !!findCodex(d));
    expect(findCodex(initial)?.hasRunnableModels).toBe(false);
    expect(findCodex(initial)?.reasoning?.options.length).toBeGreaterThan(0);

    const accountId = await createCodexAccount();
    const start = await startAccountLogin(accountId);
    expect(start.statusCode).toBe(202);
    expect(start.json()).toMatchObject({ success: true });

    fakeProc.stdout.push(Buffer.from(CANONICAL_OUTPUT, "utf-8"));
    const pending = await takeEvent(
      sse,
      "agent_auth_pending",
      (d) => (d as { loginId?: string }).loginId === "openai-chatgpt",
    ) as { loginId: string; accountId?: string; details: { kind: string; verificationUri: string; userCode: string; expiresInSec: number } };
    expect(pending.accountId).toBe(accountId);
    expect(pending.details.kind).toBe("device-code");
    expect(pending.details.verificationUri).toBe("https://auth.openai.com/codex/device");
    expect(pending.details.userCode).toBe("K8RE-8MIGC");
    expect(pending.details.expiresInSec).toBeGreaterThan(0);

    fs.writeFileSync(authFilePath, JSON.stringify({ tokens: { access_token: "tok" } }));
    fakeProc.emit("close", 0);

    const complete = await takeEvent(
      sse,
      "agent_auth_complete",
      (d) => (d as { loginId?: string }).loginId === "openai-chatgpt",
    ) as { loginId: string; accountId?: string };
    expect(complete.accountId).toBe(accountId);
    const after = await takeEvent(
      sse,
      "agent_list",
      (d) => findCodex(d)?.hasRunnableModels === true,
    );
    expect(findCodex(after)?.hasRunnableModels).toBe(true);

    expect(fs.existsSync(authFilePath)).toBe(true);
  });

  it("broadcasts agent_auth_failed on non-zero exit and leaves codex unauthenticated", async () => {
    sse = await recordSse(port);
    await takeEvent(sse, "agent_list", (d) => !!findCodex(d));

    const start = await startAccountLogin(await createCodexAccount());
    expect(start.statusCode).toBe(202);

    fakeProc.stdout.push(Buffer.from(CANONICAL_OUTPUT, "utf-8"));
    await takeEvent(
      sse,
      "agent_auth_pending",
      (d) => (d as { loginId?: string }).loginId === "openai-chatgpt",
    );

    fakeProc.emit("close", 1);

    const failed = await takeEvent(
      sse,
      "agent_auth_failed",
      (d) => (d as { loginId?: string }).loginId === "openai-chatgpt",
    ) as { loginId: string; accountId?: string; reason: string; message: string };
    expect(failed.accountId).toBeDefined();
    expect(failed.reason).toBe("error");
    expect(failed.message).toMatch(/code 1/);

    expect(fs.existsSync(authFilePath)).toBe(false);
    const boot = await app.inject({ method: "GET", url: "/api/bootstrap" });
    expect(findCodex(boot.json())?.hasRunnableModels).toBe(false);
  });

  it("start is idempotent while a device flow is already in flight", async () => {
    sse = await recordSse(port);

    const accountId = await createCodexAccount();
    const first = await startAccountLogin(accountId);
    expect(first.statusCode).toBe(202);

    fakeProc.stdout.push(Buffer.from(CANONICAL_OUTPUT, "utf-8"));
    await takeEvent(
      sse,
      "agent_auth_pending",
      (d) => (d as { loginId?: string }).loginId === "openai-chatgpt",
    );

    const second = await startAccountLogin(accountId);
    expect(second.statusCode).toBe(202);

    const replay = await takeEvent(
      sse,
      "agent_auth_pending",
      (d) => (d as { loginId?: string }).loginId === "openai-chatgpt",
    ) as { loginId: string; details: { kind: string; userCode: string } };
    expect(replay.details.userCode).toBe("K8RE-8MIGC");
  });
});
