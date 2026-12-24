import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../index.js";
import { SessionManager } from "../sessions.js";
import { ChatHistoryManager } from "../chat-history.js";
import { RepoStore } from "../repo-store.js";
import { GitManager } from "../../shared/git.js";
import { DatabaseManager } from "../../shared/database.js";
import { SessionContainerManager } from "../session-container.js";
import { composeProjectName } from "../compose-stack-reaper.js";
import type { AuthManager } from "../agents/claude/auth-manager.js";
import {
  TestClient,
  StubAuthManager,
  FakeClaudeProcess,
  createTestCredentialStore,
  createTestDatabaseManager,
} from "./test-helpers.js";
import { allocateDeadLoopbackPort, waitFor } from "./container-test-helpers.js";

/** Docker ANDs label filters; a bare `key` tests presence and `key=value` tests equality. */
function matchesLabelFilters(labels: Record<string, string>, wanted: string[] | undefined): boolean {
  return (wanted ?? []).every((filter) => {
    const eq = filter.indexOf("=");
    return eq < 0 ? filter in labels : labels[filter.slice(0, eq)] === filter.slice(eq + 1);
  });
}

function createFakeDocker() {
  let counter = 0;
  const containers = new Map<string, { id: string; started: boolean; labels: Record<string, string> }>();
  const removedNetworks: string[] = [];

  return {
    _containers: containers,
    _removedNetworks: removedNetworks,
    ping: async () => "OK",
    createNetwork: async () => ({ id: "net-fake" }),
    getNetwork: (name: string) => ({
      inspect: async () => { throw new Error("not found"); },
      remove: async () => { removedNetworks.push(name); },
    }),
    listNetworks: async () => [],
    listVolumes: async () => ({ Volumes: [] }),
    createContainer: async (opts: { Labels?: Record<string, string> }) => {
      counter++;
      const id = `fake-container-${counter}`;
      const ip = `127.0.0.${counter + 2}`;
      containers.set(id, { id, started: false, labels: opts.Labels ?? {} });
      return {
        id,
        start: async () => { containers.get(id)!.started = true; },
        inspect: async () => ({ id, NetworkSettings: { Networks: { "shipit-test": { IPAddress: ip } } } }),
        stop: async () => { const c = containers.get(id); if (c) c.started = false; },
        remove: async () => { containers.delete(id); },
      };
    },
    getContainer: (id: string) => ({
      stop: async () => { const c = containers.get(id); if (c) c.started = false; },
      remove: async () => { containers.delete(id); },
    }),
    // Honouring the filters is what makes the teardown assertion mean anything: an
    // unfiltered fake lets a session-scoped sweep delete every other session's container.
    listContainers: async ({ filters }: { filters?: { label?: string[]; network?: string[] } } = {}) =>
      // No container here is on a session network.
      filters?.network ? [] : [...containers.values()]
        .filter((c) => matchesLabelFilters(c.labels, filters?.label))
        .map((c) => ({ Id: c.id, Labels: c.labels, State: c.started ? "running" : "exited" })),
    getEvents: async () => new EventEmitter(),
  };
}

describe("Integration: archiving tears the agent container down", () => {
  let app: FastifyInstance;
  let port: number;
  let tmpDir: string;
  let dbManager: DatabaseManager;
  let sessionManager: SessionManager;
  let chatHistoryManager: ChatHistoryManager;
  let repoStore: RepoStore;
  let containerManager: SessionContainerManager;
  let docker: ReturnType<typeof createFakeDocker>;

  beforeEach(async () => {
    dbManager = createTestDatabaseManager();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "shipit-archive-teardown-"));
    sessionManager = new SessionManager(dbManager);
    chatHistoryManager = new ChatHistoryManager(dbManager);
    repoStore = new RepoStore(dbManager);

    docker = createFakeDocker();
    containerManager = new SessionContainerManager({
      docker: docker as never,
      imageName: "shipit-session-worker:test",
      networkName: "shipit-test",
      workerPort: await allocateDeadLoopbackPort(),
      skipHealthCheck: true,
      stackName: "shipit-test",
    });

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
      sessionContainerManager: containerManager,
    });

    const address = await app.listen({ port: 0, host: "127.0.0.1" });
    port = Number(/:(\d+)$/.exec(address)?.[1] ?? 0);
  });

  afterEach(async () => {
    await app.close();
    dbManager.close();
    await new Promise((r) => setTimeout(r, 50));
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  async function createSession(): Promise<string> {
    const res = await app.inject({ method: "POST", url: "/api/_test/sessions", payload: { title: "Archive test" } });
    expect(res.statusCode).toBe(200);
    return (res.json() as { sessionId: string }).sessionId;
  }

  // What the idle enforcer leaves when it takes only the agent container (docs/284): no runner, no
  // container record, and the session's other containers still running.
  async function leaveSessionContainers(sessionId: string): Promise<string[]> {
    const labels = { "shipit-parent-session": sessionId, "shipit-stack": "shipit-test" };
    const service = await docker.createContainer({
      Labels: { ...labels, "com.docker.compose.project": composeProjectName(sessionId), "shipit-service-name": "web" },
    });
    const agentMade = await docker.createContainer({ Labels: labels });
    await service.start();
    await agentMade.start();
    expect(containerManager.get(sessionId)).toBeUndefined();
    return [service.id, agentMade.id];
  }

  it("removes the containers a reclaimed session and its child still run when it is archived", async () => {
    const sessionId = await createSession();
    const childId = await createSession();
    const otherId = await createSession();
    sessionManager.setParentSession(childId, sessionId);
    const left = [...await leaveSessionContainers(sessionId), ...await leaveSessionContainers(childId)];
    const others = await leaveSessionContainers(otherId);

    const res = await app.inject({ method: "DELETE", url: `/api/sessions/${sessionId}` });

    expect(res.statusCode).toBe(200);
    expect(sessionManager.get(childId)?.archived).toBe(true);
    expect(left.filter((id) => docker._containers.has(id))).toEqual([]);
    expect(others.every((id) => docker._containers.has(id))).toBe(true);
  });

  it("removes them when the repository is removed", async () => {
    const url = "https://github.com/test-user/reclaimed.git";
    repoStore.add(url);
    const sessionId = await createSession();
    sessionManager.setRemoteUrl(sessionId, url);
    const left = await leaveSessionContainers(sessionId);

    const res = await app.inject({ method: "DELETE", url: `/api/repos/${encodeURIComponent(url)}` });

    expect(res.statusCode).toBe(200);
    expect(sessionManager.get(sessionId)?.archived).toBe(true);
    expect(left.filter((id) => docker._containers.has(id))).toEqual([]);
  });

  it("tears down a claimed draft when its repository is removed", async () => {
    const url = "https://github.com/test-user/draft.git";
    repoStore.add(url);
    const draftId = await createSession();
    sessionManager.setWarm(draftId, true);
    const client = await TestClient.connect(port, draftId);
    await waitFor(() => containerManager.get(draftId) !== undefined, 5000, "draft container");
    const agentContainerId = containerManager.get(draftId)!.id;
    const reclaimedId = await createSession();
    sessionManager.setWarm(reclaimedId, true);
    const left = [agentContainerId, ...await leaveSessionContainers(reclaimedId)];
    const dirs = [draftId, reclaimedId].map((id) => {
      sessionManager.setRemoteUrl(id, url);
      return sessionManager.get(id)!.workspaceDir!;
    });

    const res = await app.inject({ method: "DELETE", url: `/api/repos/${encodeURIComponent(url)}` });

    expect(res.statusCode).toBe(200);
    expect(left.filter((id) => docker._containers.has(id))).toEqual([]);
    expect([draftId, reclaimedId].map((id) => sessionManager.get(id))).toEqual([undefined, undefined]);
    expect(dirs.filter((dir) => fs.existsSync(dir))).toEqual([]);
    client.close();
  });

  it("archives a draft that gets its first message while its repository is removed", async () => {
    const url = "https://github.com/test-user/graduating.git";
    repoStore.add(url);
    // The draft comes first, so the archive pass has gone past it by then.
    const [draftId, startedId] = [await createSession(), await createSession()];
    for (const id of [draftId, startedId]) sessionManager.setRemoteUrl(id, url);
    sessionManager.setWarm(draftId, true);
    const left = await leaveSessionContainers(draftId);
    vi.spyOn(containerManager, "destroy").mockImplementationOnce(async () => { sessionManager.setWarm(draftId, false); });

    // The stored URL, not the raw parameter, selects the sessions.
    const res = await app.inject({ method: "DELETE", url: `/api/repos/${encodeURIComponent(`${url} `)}` });

    expect(res.statusCode).toBe(200);
    expect(sessionManager.get(startedId)?.archived).toBe(true);
    expect(sessionManager.get(draftId)?.archived).toBe(true);
    expect(left.filter((id) => docker._containers.has(id))).toEqual([]);
  });

  it("leaves a session of the same repository when it is added again during the removal", async () => {
    const url = "https://github.com/test-user/again.git";
    repoStore.add(url);
    const draftId = await createSession();
    sessionManager.setRemoteUrl(draftId, url);
    sessionManager.setWarm(draftId, true);
    const newId = await createSession();
    vi.spyOn(containerManager, "destroy").mockImplementationOnce(async () => {
      repoStore.add(url);
      sessionManager.setRemoteUrl(newId, url);
    });

    const res = await app.inject({ method: "DELETE", url: `/api/repos/${encodeURIComponent(url)}` });

    expect(res.statusCode).toBe(200);
    expect(sessionManager.get(draftId)).toBeUndefined();
    expect(sessionManager.get(newId)?.userArchived).toBeFalsy();
  });

  it.each([
    { type: "send_message" as const, text: "hello" },
    { type: "answer_question" as const, toolUseId: "t1", answers: { q: "yes" } },
  ])("refuses a $type to an archived session that kept its files", async (message) => {
    const sessionId = await createSession();
    expect((await app.inject({ method: "DELETE", url: `/api/sessions/${sessionId}` })).statusCode).toBe(200);
    expect(fs.existsSync(sessionManager.get(sessionId)!.workspaceDir!)).toBe(true);
    const client = await TestClient.connect(port, sessionId);

    client.send(message as never);

    const error = await client.receiveType("error");
    expect(error).toMatchObject({ message: expect.stringContaining("archived") });
    expect(containerManager.get(sessionId)).toBeUndefined();
    expect(docker._containers.size).toBe(0);
    client.close();
  });

  it("refuses a message when the archive began while it was being prepared", async () => {
    const sessionId = await createSession();
    const client = await TestClient.connect(port, sessionId);
    await waitFor(() => containerManager.get(sessionId) !== undefined, 5000, "container");
    let endArchive = () => {};
    const access = vi.spyOn(fs.promises, "access").mockImplementationOnce(async () => {
      void sessionManager.whileArchiving(sessionId, () => new Promise<void>((resolve) => { endArchive = resolve; }));
    });

    client.send({ type: "send_message", text: "hello", sessionId } as never);

    expect(await client.receiveType("error")).toMatchObject({ message: expect.stringContaining("archived") });
    endArchive();
    access.mockRestore();
    client.close();
  });

  it("says that a session is archived when its files are gone too", async () => {
    const sessionId = await createSession();
    expect((await app.inject({ method: "DELETE", url: `/api/sessions/${sessionId}` })).statusCode).toBe(200);
    fs.rmSync(sessionManager.get(sessionId)!.workspaceDir!, { recursive: true });
    const client = await TestClient.connect(port, sessionId);

    client.send({ type: "send_message", text: "hello", sessionId } as never);

    expect(await client.receiveType("error")).toMatchObject({ message: expect.stringContaining("archived") });
    client.close();
  });

  it("removes them when recovering a rewind archives a reclaimed fork", async () => {
    const sessionId = await createSession();
    chatHistoryManager.append(sessionId, { role: "user", text: "keep" });
    chatHistoryManager.append(sessionId, { role: "assistant", text: "kept response" });
    const client = await TestClient.connect(port, sessionId);
    await client.receiveType("preview_status");
    client.send({ type: "rewind_at_gap", gapPosition: 2, action: "fork", sessionName: "Undo fork" });
    const forked = await client.receiveType("session_forked");
    if (forked.type !== "session_forked") throw new Error("Expected session_forked");
    const left = await leaveSessionContainers(forked.childSessionId);

    client.send({ type: "rewind_restore_request", sessionId });
    await client.receiveType("rewind_restored");

    expect(left.filter((id) => docker._containers.has(id))).toEqual([]);
    client.close();
  });

  it("destroys the fork's container when recovering a rewind archives it", async () => {
    const sessionId = await createSession();
    chatHistoryManager.append(sessionId, { role: "user", text: "keep" });
    chatHistoryManager.append(sessionId, { role: "assistant", text: "kept response" });

    const client = await TestClient.connect(port, sessionId);
    await client.receiveType("preview_status");
    await waitFor(() => containerManager.get(sessionId) !== undefined, 5000, "parent container");
    const parentContainerId = containerManager.get(sessionId)!.id;

    client.send({ type: "rewind_at_gap", gapPosition: 2, action: "fork", sessionName: "Undo fork" });
    const forked = await client.receiveType("session_forked");
    if (forked.type !== "session_forked") throw new Error("Expected session_forked");
    const childId = forked.childSessionId;

    // The child only leaks a container once it has one, which is what activating it does.
    const childClient = await TestClient.connect(port, childId);
    await waitFor(() => containerManager.get(childId) !== undefined, 5000, "child container");
    const childContainerId = containerManager.get(childId)!.id;
    expect(childContainerId).not.toBe(parentContainerId);
    childClient.close();

    client.send({ type: "rewind_restore_request", sessionId });
    await expect(client.receiveType("rewind_restored")).resolves.toMatchObject({
      action: "fork",
      archivedSessionId: childId,
    });

    expect(sessionManager.get(childId)?.archived).toBe(true);
    await waitFor(() => containerManager.get(childId) === undefined, 5000, "child container destroyed");
    // Dropping the manager entry is not teardown: assert Docker itself, and that the
    // session-scoped sweep took the child's container and nothing else.
    expect(docker._containers.has(childContainerId)).toBe(false);
    expect(docker._containers.has(parentContainerId)).toBe(true);
    // The agent can be the last container on the network of a stack that stopped before it (docs/091).
    await waitFor(
      () => docker._removedNetworks.includes(`shipit-session-${childId}`), 5000, "child session network released",
    );
    expect(docker._removedNetworks).not.toContain(`shipit-session-${sessionId}`);

    client.close();
  });
});
