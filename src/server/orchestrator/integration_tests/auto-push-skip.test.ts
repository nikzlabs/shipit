import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { execSync } from "node:child_process";
import { buildApp } from "../index.js";
import {
  TestClient,
  StubAuthManager,
  StubGitHubAuthManager,
  FakeClaudeProcess,
  waitFor,
  waitForClaude,
  createTestCredentialStore,
  createTestDatabaseManager,
} from "./test-helpers.js";
import { DatabaseManager } from "../../shared/database.js";
import { SessionManager } from "../sessions.js";
import { ChatHistoryManager } from "../chat-history.js";
import { UsageManager } from "../usage.js";
import type { WsServerMessage } from "../../shared/types.js";

let tmpDir: string;
let app: Awaited<ReturnType<typeof buildApp>>;
let client: TestClient;
let githubAuth: StubGitHubAuthManager;
let latestClaude: FakeClaudeProcess | null = null;
let dbManager: DatabaseManager;

beforeEach(async () => {
  dbManager = createTestDatabaseManager();
  tmpDir = fs.mkdtempSync("/tmp/shipit-auto-push-test-");
  latestClaude = null;

  githubAuth = new StubGitHubAuthManager();

  app = await buildApp({
    credentialStore: createTestCredentialStore(tmpDir),
    workspaceDir: tmpDir,
    agentFactory: () => {
      const c = new FakeClaudeProcess();
      latestClaude = c;
      return c as any;
    },
    authManager: new StubAuthManager() as any,
    githubAuthManager: githubAuth as any,
    sessionManager: new SessionManager(dbManager),
    chatHistoryManager: new ChatHistoryManager(dbManager),
    usageManager: new UsageManager(dbManager),
    serveStatic: false,
    autoPushDebounceMs: 100,
  });

  await app.listen({ port: 0, host: "127.0.0.1" });
  const addr = app.server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  client = await TestClient.connect(port);
  await client.receive();
});

afterEach(async () => {
  dbManager.close();
  client.close();
  await app.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function createSession(): Promise<{ sessionId: string; sessionDir: string }> {
  client.send({ type: "send_message", text: "hello" });
  const claude = await waitForClaude(() => latestClaude);

  claude.emit("event", { type: "system", subtype: "init", session_id: "test-session-1" });
  claude.finish("test-session-1");

  await client.drain({ quietMs: 500 });

  const sessionsDir = path.join(tmpDir, "sessions");
  const entries = fs.readdirSync(sessionsDir);
  const sessionId = entries[0];
  const sessionDir = path.join(sessionsDir, sessionId, "workspace");

  return { sessionId, sessionDir };
}

describe("auto-push: skip conditions", () => {
  it("does not push when not authenticated", async () => {
    const { sessionId, sessionDir } = await createSession();

    const bareDir = path.join(tmpDir, "bare-remote.git");
    fs.mkdirSync(bareDir, { recursive: true });
    execSync("git init --bare -b main", { cwd: bareDir, env: { ...process.env, HOME: tmpDir } });
    execSync(`git remote add origin ${bareDir}`, {
      cwd: sessionDir,
      env: { ...process.env, HOME: tmpDir },
    });
    // A shared branch is refused on its own, so the session needs a branch of its own.
    execSync("git push origin HEAD:main && git checkout -b shipit/auto-push && git push -u origin shipit/auto-push", {
      cwd: sessionDir,
      env: { ...process.env, HOME: tmpDir },
    });
    const tips = () => ({
      local: execSync("git rev-parse shipit/auto-push", { cwd: sessionDir }).toString(),
      remote: execSync("git rev-parse shipit/auto-push", { cwd: bareDir }).toString(),
    });
    const published = tips().remote;

    fs.writeFileSync(path.join(sessionDir, "file.txt"), "no auth test");

    client.send({ type: "send_message", text: "turn two", sessionId });
    const prevClaude = latestClaude;
    const claude2 = await waitForClaude(() => latestClaude, prevClaude);
    claude2.finish("test-session-1");

    // An armed push holds the runner busy until it ends, so a push would be over by then.
    await waitFor(
      () => tips().local !== published && !app.runnerRegistry.get(sessionId)!.agentBusy,
      "the turn committed and its post-turn work ended",
    );
    const messages = await client.drain();
    expect(messages.find((m) => m.type === "github_push_result")).toBeUndefined();
    expect(tips().remote).toBe(published);
  });

  it("does not push when no origin remote is configured", async () => {
    await githubAuth.setToken("test-token");
    const { sessionId, sessionDir } = await createSession();

    fs.writeFileSync(path.join(sessionDir, "file.txt"), "no remote test");

    client.send({ type: "send_message", text: "turn two", sessionId });
    const prevClaude = latestClaude;
    const claude2 = await waitForClaude(() => latestClaude, prevClaude);
    claude2.finish("test-session-1");

    const isSkipLog = (m: WsServerMessage) =>
      m.type === "log_append" && m.records.some((r) => r.text.includes("has no `origin` remote"));
    const messages = await client.collectUntil(isSkipLog);
    expect(messages.some(isSkipLog)).toBe(true);
    const pushResult = messages.find((m) => m.type === "github_push_result");
    expect(pushResult).toBeUndefined();
  });
});
