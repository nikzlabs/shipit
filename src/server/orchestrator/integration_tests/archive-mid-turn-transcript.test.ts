import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../index.js";
import { SessionManager } from "../sessions.js";
import { ChatHistoryManager } from "../chat-history.js";
import { GitManager } from "../../shared/git.js";
import type { DatabaseManager } from "../../shared/database.js";
import { RepoStore } from "../repo-store.js";
import { SessionContainerManager } from "../session-container.js";
import { SessionWorker } from "../../session/session-worker.js";
import type { AuthManager } from "../agents/claude/auth-manager.js";
import {
  TestClient,
  StubAuthManager,
  FakeClaudeProcess,
  createTestCredentialStore,
  createTestDatabaseManager,
} from "./test-helpers.js";
import { FakeWorkerAgent, allocateDeadLoopbackPort, waitFor } from "./container-test-helpers.js";

const LABEL_SESSION = "shipit-session-id";

describe("Integration: a session archived mid-turn keeps that turn's transcript", () => {
  let app: FastifyInstance;
  let port: number;
  let workerPort: number;
  let tmpDir: string;
  let dbManager: DatabaseManager;
  let sessionManager: SessionManager;
  let chatHistoryManager: ChatHistoryManager;
  let repoStore: RepoStore;
  let workers: SessionWorker[];
  /** Every agent a session's workers started, oldest first. */
  let agents: Map<string, FakeWorkerAgent[]>;
  let clients: TestClient[];

  // Each container is a real worker on its own loopback address.
  function dockerWithRealWorkers() {
    let counter = 0;
    const containers = new Map<string, { sessionId: string; started: boolean; labels: Record<string, string> }>();
    const remove = async (id: string): Promise<void> => { containers.delete(id); };
    return {
      ping: async () => "OK",
      createNetwork: async () => ({ id: "net-fake" }),
      getNetwork: () => ({
        inspect: async () => { throw new Error("not found"); },
        remove: async () => {},
      }),
      listNetworks: async () => [],
      listVolumes: async () => ({ Volumes: [] }),
      createContainer: async (opts: { Labels?: Record<string, string> }) => {
        counter++;
        const id = `fake-container-${counter}`;
        const ip = `127.0.0.${counter + 2}`;
        const labels = opts.Labels ?? {};
        const sessionId = labels[LABEL_SESSION] ?? "";
        containers.set(id, { sessionId, started: false, labels });
        return {
          id,
          start: async () => {
            const worker = new SessionWorker({
              agentFactory: () => {
                const agent = new FakeWorkerAgent();
                agents.set(sessionId, [...(agents.get(sessionId) ?? []), agent]);
                return agent;
              },
              workspaceDir: tmpDir,
              port: workerPort,
              host: ip,
            });
            await worker.start();
            workers.push(worker);
            containers.get(id)!.started = true;
          },
          inspect: async () => ({ id, NetworkSettings: { Networks: { "shipit-test": { IPAddress: ip } } } }),
          stop: async () => {},
          remove: () => remove(id),
        };
      },
      getContainer: (id: string) => ({ stop: async () => {}, remove: () => remove(id) }),
      listContainers: async ({ filters }: { filters?: { label?: string[]; network?: string[] } } = {}) =>
        filters?.network ? [] : [...containers.entries()]
          .filter(([, c]) => (filters?.label ?? []).every((f) => {
            const eq = f.indexOf("=");
            return eq < 0 ? f in c.labels : c.labels[f.slice(0, eq)] === f.slice(eq + 1);
          }))
          .map(([id, c]) => ({ Id: id, Labels: c.labels, State: c.started ? "running" : "exited" })),
      getEvents: async () => new EventEmitter(),
    };
  }

  beforeEach(async () => {
    workers = [];
    agents = new Map();
    clients = [];
    dbManager = createTestDatabaseManager();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "shipit-archive-mid-turn-"));
    sessionManager = new SessionManager(dbManager);
    chatHistoryManager = new ChatHistoryManager(dbManager);
    repoStore = new RepoStore(dbManager);
    workerPort = await allocateDeadLoopbackPort();
    await startApp({
      sessionContainerManager: new SessionContainerManager({
        docker: dockerWithRealWorkers() as never,
        imageName: "shipit-session-worker:test",
        networkName: "shipit-test",
        workerPort,
        skipHealthCheck: true,
        stackName: "shipit-test",
      }),
    });
  });

  async function startApp(overrides: Partial<Parameters<typeof buildApp>[0]>): Promise<void> {
    app = await buildApp({
      credentialStore: createTestCredentialStore(tmpDir),
      createGitManager: (dir: string) => new GitManager(dir),
      sessionManager,
      chatHistoryManager,
      repoStore,
      authManager: new StubAuthManager() as unknown as AuthManager,
      agentFactory: () => new FakeClaudeProcess() as never,
      workspaceDir: tmpDir,
      credentialsDir: tmpDir,
      serveStatic: false,
      ...overrides,
    });
    const address = await app.listen({ port: 0, host: "127.0.0.1" });
    port = Number(/:(\d+)$/.exec(address)?.[1] ?? 0);
  }

  afterEach(async () => {
    for (const c of clients) c.close();
    await app.close();
    for (const w of workers) await w.stop();
    dbManager.close();
    await new Promise((r) => setTimeout(r, 50));
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  async function createSession(title: string): Promise<string> {
    const res = await app.inject({ method: "POST", url: "/api/_test/sessions", payload: { title } });
    return (res.json() as { sessionId: string }).sessionId;
  }

  async function connect(sessionId: string): Promise<TestClient> {
    const client = await TestClient.connect(port, sessionId);
    clients.push(client);
    return client;
  }

  async function startTurn(client: TestClient, sessionId: string, text: string): Promise<FakeWorkerAgent> {
    const before = agents.get(sessionId)?.length ?? 0;
    client.send({ type: "send_message", text });
    await waitFor(() => agents.get(sessionId)?.[before]?.runCalled === true, 10_000, `turn "${text}" started`);
    const agent = agents.get(sessionId)![before]!;
    // A new session saves the user's message on this event.
    agent.emit("event", { type: "agent_init", sessionId: `cli-${text}`, model: "test" } as never);
    return agent;
  }

  const texts = (sessionId: string): string[] => chatHistoryManager.load(sessionId).map((m) => m.text);

  /** A turn with one saved tool call and one sentence that no row holds yet. */
  async function runHalfATurn(sessionId: string): Promise<TestClient> {
    const client = await connect(sessionId);
    const agent = await startTurn(client, sessionId, "first question");
    agent.emit("event", { type: "agent_assistant", content: [
      { type: "text", text: "SAVED_TEXT" },
      { type: "tool_use", id: "toolu_1", name: "Bash", input: { command: "ls" } },
    ] });
    agent.emit("event", { type: "agent_tool_result", content: [
      { type: "tool_result", tool_use_id: "toolu_1", content: "ok" },
    ] });
    agent.emit("event", { type: "agent_assistant", content: [{ type: "text", text: "LATEST_TEXT" }] });
    await waitFor(() => texts(sessionId).includes("SAVED_TEXT"), 5000, "saved row");
    while ((await client.receiveType("agent_event") as { event: { type: string; content?: { text?: string }[] } })
      .event.content?.[0]?.text !== "LATEST_TEXT");
    return client;
  }

  async function restoreAndRunNextTurn(sessionId: string): Promise<void> {
    const res = await app.inject({ method: "POST", url: `/api/sessions/${sessionId}/unarchive` });
    expect(res.statusCode).toBe(200);
    const agent = await startTurn(await connect(sessionId), sessionId, "second question");
    agent.emit("event", { type: "agent_assistant", content: [{ type: "text", text: "SECOND_ANSWER" }] });
    agent.emit("event", { type: "agent_result", status: "success", sessionId: "cli-2" });
    await waitFor(() => texts(sessionId).includes("SECOND_ANSWER"), 5000, "second answer");
  }

  it("keeps the interrupted turn of the session and of its child past the next turn", async () => {
    const parentId = await createSession("Parent");
    const childId = await createSession("Child");
    sessionManager.setParentSession(childId, parentId);
    await runHalfATurn(parentId);
    await runHalfATurn(childId);

    const res = await app.inject({ method: "DELETE", url: `/api/sessions/${parentId}` });
    expect(res.statusCode).toBe(200);
    expect(sessionManager.get(childId)?.archived).toBe(true);

    for (const id of [parentId, childId]) {
      await restoreAndRunNextTurn(id);
      expect(texts(id)).toEqual([
        "first question", "SAVED_TEXT", "LATEST_TEXT", "second question", "SECOND_ANSWER",
      ]);
    }
  }, 40_000);

  // Its agent is a child process: output still in the pipe and the exit arrive after the kill.
  it("keeps it in local mode, with the output that arrives after the kill", async () => {
    await app.close();
    const locals: FakeClaudeProcess[] = [];
    await startApp({ agentFactory: () => {
      const agent = new FakeClaudeProcess();
      locals.push(agent);
      return agent as never;
    } });
    const sessionId = await createSession("Local");
    const client = await connect(sessionId);
    client.send({ type: "send_message", text: "first question" });
    await waitFor(() => locals[0]?.runCalled ?? false, 5000, "local turn");
    const agent = locals[0]!;
    agent.emit("event", { type: "agent_init", sessionId: "cli-local", model: "test" });
    agent.emit("event", { type: "agent_assistant", content: [{ type: "text", text: "SAVED_TEXT" }] });

    const res = await app.inject({ method: "DELETE", url: `/api/sessions/${sessionId}` });
    expect(res.statusCode).toBe(200);
    expect(agent.killed).toBe(true);
    agent.emit("event", { type: "agent_assistant", content: [{ type: "text", text: " LATEST_TEXT" }] });
    agent.emit("done", 143);

    await waitFor(() => texts(sessionId).includes("SAVED_TEXT LATEST_TEXT"), 5000, "the turn's row");
    chatHistoryManager.replaceInProgress(sessionId, []);
    expect(texts(sessionId)).toContain("SAVED_TEXT LATEST_TEXT");
  }, 40_000);

  it("keeps both turns in local mode when the killed agent exits after the next turn started", async () => {
    await app.close();
    const locals: FakeClaudeProcess[] = [];
    await startApp({ agentFactory: () => {
      const agent = new FakeClaudeProcess();
      locals.push(agent);
      return agent as never;
    } });
    const say = (agent: FakeClaudeProcess, text: string, toolId: string): void => {
      agent.emit("event", { type: "agent_init", sessionId: `cli-${toolId}`, model: "test" });
      agent.emit("event", { type: "agent_assistant", content: [
        { type: "text", text }, { type: "tool_use", id: toolId, name: "Bash", input: { command: "ls" } },
      ] });
      agent.emit("event", { type: "agent_tool_result", content: [{ type: "tool_result", tool_use_id: toolId, content: "ok" }] });
    };
    const sessionId = await createSession("Local");
    (await connect(sessionId)).send({ type: "send_message", text: "first question" });
    await waitFor(() => locals[0]?.runCalled ?? false, 5000, "first turn");
    say(locals[0]!, "FIRST_ANSWER", "t1");
    await app.inject({ method: "DELETE", url: `/api/sessions/${sessionId}` });
    await app.inject({ method: "POST", url: `/api/sessions/${sessionId}/unarchive` });
    (await connect(sessionId)).send({ type: "send_message", text: "second question" });
    await waitFor(() => locals[1]?.runCalled ?? false, 5000, "second turn");
    say(locals[1]!, "SECOND_ANSWER", "t2");

    locals[0]!.emit("done", 143);
    await new Promise((r) => setTimeout(r, 300));

    expect(texts(sessionId).filter((t) => !t.startsWith("Error:"))).toEqual([
      "first question", "FIRST_ANSWER", "second question", "SECOND_ANSWER",
    ]);
  }, 40_000);

  it("keeps it when removing the repository archives the session", async () => {
    const sessionId = await createSession("Repo session");
    const url = "https://github.com/test-user/archive-mid-turn.git";
    await runHalfATurn(sessionId);
    sessionManager.setRemoteUrl(sessionId, url);
    repoStore.add(url);

    const res = await app.inject({ method: "DELETE", url: `/api/repos/${encodeURIComponent(url)}` });
    expect(res.statusCode).toBe(200);
    expect(sessionManager.get(sessionId)?.archived).toBe(true);

    // What the next turn's first saved row does to rows still in progress.
    chatHistoryManager.replaceInProgress(sessionId, []);
    expect(texts(sessionId)).toEqual(["first question", "SAVED_TEXT", "LATEST_TEXT"]);
  }, 40_000);

  it("keeps it when recovering a rewind archives the fork", async () => {
    const parentId = await createSession("Forked");
    chatHistoryManager.append(parentId, { role: "user", text: "keep" });
    // Saved by a turn that still runs in the parent.
    chatHistoryManager.append(parentId, { role: "assistant", text: "kept response", inProgress: true });
    const client = await connect(parentId);
    await client.receiveType("preview_status");
    client.send({ type: "rewind_at_gap", gapPosition: 2, action: "fork", sessionName: "Undo fork" });
    const forked = await client.receiveType("session_forked");
    if (forked.type !== "session_forked") throw new Error("Expected session_forked");
    const forkId = forked.childSessionId;
    await runHalfATurn(forkId);

    client.send({ type: "rewind_restore_request", sessionId: parentId });
    await client.receiveType("rewind_restored", 10_000);
    expect(sessionManager.get(forkId)?.archived).toBe(true);

    chatHistoryManager.replaceInProgress(forkId, []);
    expect(texts(forkId)).toEqual(["keep", "kept response", "first question", "SAVED_TEXT", "LATEST_TEXT"]);
  }, 40_000);
});
