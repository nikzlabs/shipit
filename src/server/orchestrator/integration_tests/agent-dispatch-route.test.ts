import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";

import { buildApp } from "../index.js";
import { GitManager } from "../../shared/git.js";
import { SessionManager } from "../sessions.js";
import { ChatHistoryManager } from "../chat-history.js";
import { AuthManager } from "../agents/claude/auth-manager.js";
import { DatabaseManager } from "../../shared/database.js";
import type { CredentialStore } from "../credential-store.js";

import {
  TestClient,
  StubAuthManager,
  FakeClaudeProcess,
  waitFor,
  waitForClaude,
  createTestCredentialStore,
  createTestDatabaseManager,
} from "./test-helpers.js";

import { turnTakesMessages } from "../turn-stop-request.js";

type AnyMsg = any;

describe("Integration: POST /api/sessions/:id/agent/dispatch", () => {
  let app: FastifyInstance;
  let port: number;
  let tmpDir: string;
  let sessionManager: SessionManager;
  let chatHistoryManager: ChatHistoryManager;
  let lastClaude: FakeClaudeProcess = null as any;
  let factoryError: string | null = null;
  let dbManager: DatabaseManager;
  let stubAuth: StubAuthManager;
  let credentialStore: CredentialStore;

  beforeEach(async () => {
    dbManager = createTestDatabaseManager();
    lastClaude = null as any;
    factoryError = null;
    stubAuth = new StubAuthManager();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "shipit-dispatch-"));

    sessionManager = new SessionManager(dbManager);
    chatHistoryManager = new ChatHistoryManager(dbManager);

    credentialStore = createTestCredentialStore(tmpDir);
    const now = Date.now();
    credentialStore.upsertCredentialRoute({
      id: "acct-added-claude",
      serviceId: "anthropic", billingMode: "sub", via: "account",
      label: "Added Claude subscription",
      isPrimary: true,
      status: "ready",
      createdAt: now,
      updatedAt: now,
    });

    app = await buildApp({
      credentialStore,
      credentialsDir: path.join(tmpDir, "credentials"),
      createGitManager: (dir: string) => new GitManager(dir),
      sessionManager,
      chatHistoryManager,
      authManager: stubAuth as unknown as AuthManager,
      agentFactory: () => {
        if (factoryError) throw new Error(factoryError);
        lastClaude = new FakeClaudeProcess();
        return lastClaude as any;
      },
      workspaceDir: tmpDir,
      serveStatic: false,
    });

    const address = await app.listen({ port: 0, host: "127.0.0.1" });
    const match = /:(\d+)$/.exec(address);
    port = match ? Number(match[1]) : 0;
  });

  afterEach(async () => {
    await app.close();
    dbManager.close();
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
      // Ignore cleanup errors
    }
  });

  const dispatch = (sessionId: string, payload: Record<string, unknown>) =>
    app.inject({ method: "POST", url: `/api/sessions/${sessionId}/agent/dispatch`, payload });

  it("400 — empty text is rejected before reaching the runner", async () => {
    const client = await TestClient.connect(port);
    await client.receive();
    const res = await dispatch(client.sessionId, { text: "   " });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: expect.stringMatching(/text is required/i) });
    client.close();
  });

  it("400 — unknown permission mode is rejected", async () => {
    const client = await TestClient.connect(port);
    await client.receive();
    const res = await dispatch(client.sessionId, { text: "do a thing", permissionMode: "wide-open" });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: expect.stringMatching(/permission mode/i) });
    client.close();
  });

  describe("the agent process starts in the permission mode of its message", () => {
    const nextClaude = async (after: FakeClaudeProcess | null) => {
      await waitFor(() => lastClaude !== after && lastClaude?.runCalled, "agent run");
      return lastClaude;
    };
    const finish = (claude: FakeClaudeProcess) => {
      claude.emit("event", { type: "result", subtype: "success", session_id: "cli" });
      claude.emit("done", 0);
    };

    it.each(["plan", "guarded", "auto", undefined])("%s", async (permissionMode) => {
      const client = await TestClient.connect(port);
      await client.receive();
      await dispatch(client.sessionId!, { text: "go", ...(permissionMode ? { permissionMode } : {}) });
      expect((await nextClaude(null)).lastPermissionMode).toBe(permissionMode);
      client.close();
    });

    it("also for a message that waited in the queue, and not for the one after it", async () => {
      credentialStore.setLiveSteering(false);
      const client = await TestClient.connect(port);
      await client.receive();
      const id = client.sessionId!;
      await dispatch(id, { text: "first" });
      const first = await nextClaude(null);
      await dispatch(id, { text: "second", permissionMode: "plan" });
      await dispatch(id, { text: "third" });
      finish(first);
      const second = await nextClaude(first);
      expect([second.lastPrompt, second.lastPermissionMode]).toEqual([expect.stringContaining("second"), "plan"]);
      finish(second);
      const third = await nextClaude(second);
      expect([third.lastPrompt, third.lastPermissionMode]).toEqual([expect.stringContaining("third"), undefined]);
      client.close();
    });

    it("stays Guarded for a CLI that reports no mode", async () => {
      credentialStore.setLiveSteering(false);
      const client = await TestClient.connect(port);
      await client.receive();
      const id = client.sessionId!;
      await dispatch(id, { text: "first", permissionMode: "guarded" });
      const first = await nextClaude(null);
      first.emit("event", { type: "system", subtype: "init", session_id: "cli" });
      finish(first);
      await dispatch(id, { text: "second", permissionMode: "guarded" });
      expect((await nextClaude(first)).lastPermissionMode).toBe("guarded");
      client.close();
    });

    it("says that Guarded is not available on a harness without it, whose CLI reports no mode", async () => {
      const client = await TestClient.connect(port);
      await client.receive();
      const id = client.sessionId!;
      await dispatch(id, { text: "first", permissionMode: "guarded" });
      const first = await nextClaude(null);
      first.emit("event", { type: "agent_init", agentId: "codex", sessionId: "cli", tools: [] });
      expect(chatHistoryManager.load(id).some((m) => m.text.includes("Guarded mode isn't available"))).toBe(true);
      client.close();
    });

    it("falls back to Auto after the CLI refused Guarded mode", async () => {
      credentialStore.setLiveSteering(false);
      const client = await TestClient.connect(port);
      await client.receive();
      const id = client.sessionId!;
      await dispatch(id, { text: "first", permissionMode: "guarded" });
      const first = await nextClaude(null);
      expect(first.lastPermissionMode).toBe("guarded");
      first.emit("event", { type: "system", subtype: "init", session_id: "cli", permissionMode: "bypassPermissions" });
      finish(first);
      await dispatch(id, { text: "second", permissionMode: "guarded" });
      expect((await nextClaude(first)).lastPermissionMode).toBeUndefined();
      client.close();
    });
  });

  describe("uploads reach the agent once, without a warning", () => {
    const IMAGE_A = "/uploads/a.png";
    const IMAGE_B = "/uploads/b.png";
    const PDF = "/uploads/report.pdf";
    const TEXT = "/uploads/notes.txt";

    const connectWithUploads = async () => {
      const client = await TestClient.connect(port);
      await client.receive();
      const uploadsDir = path.join(path.dirname(sessionManager.get(client.sessionId)!.workspaceDir!), "uploads");
      fs.mkdirSync(uploadsDir, { recursive: true });
      for (const upload of [IMAGE_A, IMAGE_B, PDF, TEXT]) {
        fs.writeFileSync(path.join(uploadsDir, path.basename(upload)), `content of ${upload}`);
      }
      return client;
    };

    const expectDeliveredOnce = (sessionId: string, text: string, uploads: string[]) => {
      const attached = [...lastClaude.lastPrompt!.matchAll(/^- (\/uploads\/\S+)$|<file path="([^"]+)">/gm)]
        .map((m) => m[1] ?? m[2]);
      expect(attached.sort()).toEqual([...uploads].sort());

      const history = chatHistoryManager.load(sessionId);
      expect(history.filter((m) => m.text.includes("couldn't be read"))).toEqual([]);
      const row = history.find((m) => m.role === "user" && m.text === text);
      expect(row?.uploadPaths).toEqual(uploads);
      expect(row?.images ?? []).toHaveLength(uploads.filter((u) => u.endsWith(".png")).length);
    };

    const cases: [string, string[]][] = [
      ["one image", [IMAGE_A]],
      ["two images", [IMAGE_A, IMAGE_B]],
      ["an image with a PDF", [IMAGE_A, PDF]],
      ["a text file", [TEXT]],
    ];

    it.each(cases)("%s", async (_name, uploads) => {
      const client = await connectWithUploads();
      const res = await dispatch(client.sessionId, { text: "look", uploads: uploads.map((p) => ({ path: p })) });
      expect(res.statusCode).toBe(200);
      await waitForClaude(() => lastClaude);
      expectDeliveredOnce(client.sessionId, "look", uploads);
      client.close();
    });

    it.each(cases)("%s, for a message that waited in the queue", async (_name, uploads) => {
      const client = await connectWithUploads();
      await dispatch(client.sessionId, { text: "first" });
      const first = await waitForClaude(() => lastClaude);
      const res = await dispatch(client.sessionId, { text: "look", uploads: uploads.map((p) => ({ path: p })) });
      expect(res.json()).toMatchObject({ queued: true });
      first.emit("event", { type: "result", subtype: "success", session_id: "cli" });
      first.emit("done", 0);
      await waitForClaude(() => lastClaude, first);
      expectDeliveredOnce(client.sessionId, "look", uploads);
      client.close();
    });

    it("400 — an upload that does not exist is refused before a turn starts", async () => {
      const client = await connectWithUploads();
      const res = await dispatch(client.sessionId, { text: "look", uploads: [{ path: "/uploads/gone.png" }] });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ error: expect.stringContaining("Upload not found") });
      expect(lastClaude).toBe(null);
      client.close();
    });
  });

  it("404 — an unknown session id returns not active", async () => {
    const res = await dispatch("nonexistent-session", { text: "go" });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ error: expect.stringMatching(/not active/i) });
  });

  it("401 — unauthenticated Claude blocks dispatch", async () => {
    const client = await TestClient.connect(port);
    await client.receive();
    credentialStore.deleteCredentialRoute("acct-added-claude");
    stubAuth.authenticated = false;
    const res = await dispatch(client.sessionId, { text: "do thing" });
    expect(res.statusCode).toBe(401);
    expect(res.json()).toMatchObject({ error: expect.stringMatching(/not authenticated/i) });
    client.close();
  });

  it("idle session — dispatch starts a turn immediately (queued: false)", async () => {
    const client = await TestClient.connect(port);
    await client.receive();

    const res = await dispatch(client.sessionId, { text: "Please create a PR", activity: "Creating PR…" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ ok: true, queued: false });

    const claude = await waitForClaude(() => lastClaude);
    expect(claude.lastPrompt).toBe("Please create a PR");

    const sys = await client.receiveType("system_user_message");
    expect(sys).toMatchObject({
      type: "system_user_message",
      text: "Please create a PR",
      activity: "Creating PR…",
    });

    client.close();
  });

  it("tells an attached viewer that the turn could not start, and keeps it in the history", async () => {
    const client = await TestClient.connect(port);
    await client.receive();
    factoryError = "container unreachable";

    const res = await dispatch(client.sessionId, { text: "Please create a PR" });
    expect(res.statusCode).toBe(200);

    const error: AnyMsg = await client.receiveType("error");
    expect(error.message).toContain("container unreachable");
    expect(chatHistoryManager.load(client.sessionId).filter((m) => m.isError)).toEqual([
      expect.objectContaining({ noticeId: error.id, text: expect.stringContaining("Please create a PR") }),
    ]);
    client.close();
  });

  it("tells the viewer the same of a typed message that waited in the queue", async () => {
    credentialStore.setLiveSteering(false);
    const client = await TestClient.connect(port);
    await client.receive();
    client.send({ type: "send_message", text: "First" });
    const first = await waitForClaude(() => lastClaude);
    client.send({ type: "send_message", text: "Second" });
    expect(await client.receiveType("message_queued")).toMatchObject({ text: "Second" });

    factoryError = "container unreachable";
    first.emit("event", { type: "result", subtype: "success", session_id: "cli" });
    first.emit("done", 0);

    const error: AnyMsg = await client.receiveType("error", 5000);
    expect(error.message).toContain("Second");
    expect(chatHistoryManager.load(client.sessionId).filter((m) => m.isError)).toHaveLength(1);
    client.close();
  });

  it("saves the reason for each queued typed message whose attachment is gone, and runs the next one", async () => {
    credentialStore.setLiveSteering(false);
    const client = await TestClient.connect(port);
    await client.receive();
    const dir = sessionManager.get(client.sessionId)!.workspaceDir!;
    fs.writeFileSync(path.join(dir, "gone.txt"), "x");
    client.send({ type: "send_message", text: "First" });
    const first = await waitForClaude(() => lastClaude);
    client.send({ type: "send_message", text: "Second", files: [{ path: "gone.txt" }] });
    client.send({ type: "send_message", text: "Third", files: [{ path: "gone.txt" }] });
    client.send({ type: "send_message", text: "Fourth" });
    await client.receiveUntil((m) => m.type === "message_queued" && m.text === "Fourth");
    fs.rmSync(path.join(dir, "gone.txt"));

    first.emit("event", { type: "result", subtype: "success", session_id: "cli" });
    first.emit("done", 0);

    await waitFor(() => lastClaude !== first && lastClaude.runCalled, "fourth run");
    expect(lastClaude.lastPrompt).toContain("Fourth");
    const errors = chatHistoryManager.load(client.sessionId).filter((m) => m.isError);
    expect(errors.map((m) => m.text)).toEqual([expect.stringContaining("Second"), expect.stringContaining("Third")]);
    client.close();
  });

  it("SDK dispatch preserves host provenance and wraps the agent input", async () => {
    const client = await TestClient.connect(port);
    await client.receive();
    const res = await dispatch(client.sessionId, {
      text: "Apply the selected settings",
      agentInterface: { source: "agent_interface_sdk", surface: "present" },
    });
    expect(res.statusCode).toBe(200);
    const claude = await waitForClaude(() => lastClaude);
    expect(claude.lastPrompt).toContain("Agent Interface SDK message from the active Present surface");
    expect(claude.lastPrompt).toContain("<agent-interface-message>\nApply the selected settings\n</agent-interface-message>");

    const sys = await client.receiveType("system_user_message");
    expect(sys).toMatchObject({
      text: "Apply the selected settings",
      agentInterface: { source: "agent_interface_sdk", surface: "present" },
    });
    expect(chatHistoryManager.load(client.sessionId)[0]).toMatchObject({
      text: "Apply the selected settings",
      agentInterface: { source: "agent_interface_sdk", surface: "present" },
    });
    client.close();
  });

  it("running session — dispatch queues and broadcasts message_queued (docs/150)", async () => {
    const client = await TestClient.connect(port);
    await client.receive();

    client.send({ type: "send_message", text: "First" });
    const firstClaude = await waitForClaude(() => lastClaude);
    expect(firstClaude.lastPrompt).toBe("First");

    const res = await dispatch(client.sessionId, { text: "Second via HTTP", activity: "Creating PR…" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ ok: true, queued: true });

    const queued = await client.receiveType("message_queued");
    expect(queued).toMatchObject({
      type: "message_queued",
      text: "Second via HTTP",
      position: 1,
    });

    expect(lastClaude).toBe(firstClaude);
    client.close();
  });

  // planning#691 — the queue row and the echo name the sender's optimistic bubble.
  it("carries the sender's request id to the queue row and to the echo", async () => {
    const client = await TestClient.connect(port);
    await client.receive();

    client.send({ type: "send_message", text: "First" });
    const firstClaude = await waitForClaude(() => lastClaude);
    firstClaude.emit("event", { type: "agent_init", sessionId: "s-id", model: "m", tools: [] });

    const res = await dispatch(client.sessionId, { text: "Second via HTTP", requestId: "http-1" });
    expect(res.statusCode).toBe(200);
    expect(await client.receiveType("message_queued")).toMatchObject({
      sessionId: client.sessionId, id: "http-1",
    });

    firstClaude.emit("event", { type: "agent_result", status: "success", sessionId: "s-id", durationMs: 10 });
    firstClaude.emit("done", 0);
    expect(await client.receiveUntil((m) => m.type === "system_user_message" && m.text === "Second via HTTP", 5000))
      .toMatchObject({ clientRequestId: "http-1" });
    client.close();
  });

  it("400 — a request id that is not a short string is refused", async () => {
    const client = await TestClient.connect(port);
    await client.receive();
    const res = await dispatch(client.sessionId, { text: "go", requestId: 42 });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: expect.stringMatching(/requestId/) });
    client.close();
  });

  it.each([
    [{ fromUser: "true" }, /fromUser must be a boolean/],
    [{ fromUser: true, automatic: true }, /cannot be combined/],
    [{ fromUser: true, agentInterface: { source: "agent_interface_sdk", surface: "present" } }, /cannot be combined/],
  ])("400 — a fromUser that does not fit is refused: %j", async (payload, error) => {
    const client = await TestClient.connect(port);
    await client.receive();
    const res = await dispatch(client.sessionId, { text: "go", ...payload });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: expect.stringMatching(error) });
    client.close();
  });

  // docs/330-stop-returns-queued-messages — the Stop's rule for what the user sent.
  it("returns a waiting fromUser message to the input box on a Stop", async () => {
    credentialStore.setLiveSteering(false);
    const client = await TestClient.connect(port);
    await client.receive();
    await dispatch(client.sessionId, { text: "first" });
    await waitForClaude(() => lastClaude);
    await dispatch(client.sessionId, { text: "theirs", fromUser: true, requestId: "u1" });
    await dispatch(client.sessionId, { text: "not theirs" });

    client.send({ type: "interrupt_agent" });
    const update: AnyMsg = await client.receiveUntil((m) => m.type === "queue_updated" && (m as AnyMsg).returned);
    expect(update.returned).toEqual([{ id: "u1", text: "theirs" }]);
    client.close();
  });

  it("warm session — dispatch graduates it (docs/156)", async () => {
    const client = await TestClient.connect(port);
    await client.receive();

    sessionManager.setWarm(client.sessionId!, true);
    expect(sessionManager.get(client.sessionId!)?.warm).toBe(true);

    const res = await dispatch(client.sessionId, { text: "Add a compose block to shipit.yaml", activity: "Setting up preview…" });
    expect(res.statusCode).toBe(200);

    const graduated = sessionManager.get(client.sessionId!);
    expect(graduated?.warm).toBeFalsy();
    expect(graduated?.title).toBe("Add a compose block to shipit.yaml");

    const claude = await waitForClaude(() => lastClaude);
    expect(claude.lastPrompt).toBe("Add a compose block to shipit.yaml");

    client.close();
  });

  // Graduation here must resolve the background-work choice like every other
  // entry point. Without the credential store it silently skipped resolution
  // and named on the session's own harness (docs/299-direct-provider-calls).
  it("warm session — dispatch graduation resolves the background-work choice", async () => {
    credentialStore.setNonTurnModel({
      serviceId: "openai", billingMode: "key", modelId: "gpt-6-luna",
    });
    const client = await TestClient.connect(port);
    await client.receive();
    sessionManager.setWarm(client.sessionId!, true);

    const res = await dispatch(client.sessionId, { text: "Add a compose block to shipit.yaml" });
    expect(res.statusCode).toBe(200);

    // The pinned model does not exist, so resolution reports it. A graduation
    // that never resolved would name silently and persist nothing.
    const namingCard = (): AnyMsg => chatHistoryManager
      .load(client.sessionId!)
      .find((m) => m.nonTurnFailure?.purpose === "session-naming");
    await waitFor(() => !!namingCard(), "session-naming notice");
    expect(namingCard().nonTurnFailure.serviceName).toBe("OpenAI");

    credentialStore.setNonTurnModel(null);
    client.close();
  });

  it("dispatch persists tool calls and splits assistant text at tool-result boundary", async () => {
    const client = await TestClient.connect(port);
    await client.receive();

    const res = await dispatch(client.sessionId, { text: "Please fix this", activity: "Auto-fixing CI…" });
    expect(res.statusCode).toBe(200);

    const claude = await waitForClaude(() => lastClaude);
    expect(claude.lastPrompt).toBe("Please fix this");

    claude.emit("event", {
      type: "system",
      subtype: "init",
      session_id: "agent-session-dispatch",
    });
    await client.receiveType("session_started");

    claude.emit("event", {
      type: "assistant",
      message: {
        content: [
          { type: "text", text: "I'll examine the failing test and fix it." },
          {
            type: "tool_use",
            id: "tool_x",
            name: "Read",
            input: { file_path: "src/some-file.ts" },
          },
        ],
      },
    });
    claude.emit("event", {
      type: "user",
      message: {
        content: [
          { type: "tool_result", tool_use_id: "tool_x", content: "file contents..." },
        ],
      },
    });
    claude.emit("event", {
      type: "assistant",
      message: { content: [{ type: "text", text: "Found it — patched the typo." }] },
    });
    claude.emit("event", {
      type: "result",
      subtype: "success",
      session_id: "agent-session-dispatch",
      duration_ms: 10,
    });
    claude.emit("done", 0);

    await waitFor(
      () => chatHistoryManager.load(client.sessionId).filter((m) => m.role === "assistant").length === 2,
      "both assistant rows persisted",
    );

    const history = chatHistoryManager.load(client.sessionId);
    const userRows = history.filter((m) => m.role === "user");
    const assistantRows = history.filter((m) => m.role === "assistant");

    expect(userRows.length).toBe(1);
    expect(userRows[0].text).toBe("Please fix this");

    expect(assistantRows.length).toBe(2);
    expect(assistantRows[0].text).toBe("I'll examine the failing test and fix it.");
    expect(assistantRows[0].toolUse?.length).toBe(1);
    expect(assistantRows[0].toolUse?.[0].name).toBe("Read");
    expect(assistantRows[0].toolResults?.length).toBe(1);
    expect(assistantRows[0].toolResults?.[0].toolUseId).toBe("tool_x");

    expect(assistantRows[1].text).toBe("Found it — patched the typo.");
    expect(assistantRows[1].toolUse).toBeUndefined();

    client.close();
  });

  it("dispatched turn links the auto-commit to the last chat message", async () => {
    const client = await TestClient.connect(port);
    await client.receive();

    const workspaceDir = path.join(tmpDir, "sessions", client.sessionId, "workspace");
    const initialHead = await new GitManager(workspaceDir).getHeadHash();
    expect(initialHead).toBeTruthy();

    const res = await dispatch(client.sessionId, { text: "Make a change" });
    expect(res.statusCode).toBe(200);

    const claude = await waitForClaude(() => lastClaude);

    claude.emit("event", {
      type: "system",
      subtype: "init",
      session_id: "agent-session-link",
    });
    await client.receiveType("session_started");

    claude.emit("event", {
      type: "assistant",
      message: { content: [{ type: "text", text: "Done — patched it." }] },
    });
    claude.emit("event", {
      type: "result",
      subtype: "success",
      session_id: "agent-session-link",
      duration_ms: 5,
    });

    fs.writeFileSync(path.join(workspaceDir, "patched.txt"), "patched\n");
    claude.emit("done", 0);

    const linked = await client.receiveType("commit_linked", 5000);
    expect(linked).toMatchObject({
      type: "commit_linked",
      parentCommitHash: initialHead,
    });

    const history = chatHistoryManager.load(client.sessionId);
    const lastAssistant = [...history].reverse().find((m) => m.role === "assistant");
    expect(lastAssistant?.commitHash).toBeTruthy();
    expect(lastAssistant?.parentCommitHash).toBe(initialHead);

    client.close();
  });

  it("queued dispatch threads activity through the drain (docs/150)", async () => {
    const client = await TestClient.connect(port);
    await client.receive();

    client.send({ type: "send_message", text: "First" });
    const firstClaude = await waitForClaude(() => lastClaude);

    await dispatch(client.sessionId, { text: "Drain me", activity: "Auto-fixing CI…" });

    const queued = await client.receiveType("message_queued");
    expect(queued).toMatchObject({ text: "Drain me", position: 1 });

    firstClaude.emit("event", { type: "agent_result", status: "success", sessionId: "s-a", durationMs: 10 });
    firstClaude.emit("done", 0);

    const secondClaude = await waitForClaude(() => lastClaude, firstClaude);
    expect(secondClaude.lastPrompt).toBe("Drain me");

    const echoed = await client.receiveUntil((m) => m.type === "system_user_message" && m.text === "Drain me");
    expect(echoed).toMatchObject({ activity: "Auto-fixing CI…" });

    client.close();
  });

  it("cold session — dispatch wakes it and runs the turn (docs/131 req 8)", async () => {
    const sessionDir = fs.mkdtempSync(path.join(tmpDir, "cold-"));
    sessionManager.track("cold-session", "From an earlier boot", sessionDir);

    const res = await dispatch("cold-session", { text: "Fix the failing test" });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ ok: true, queued: false });
    const claude = await waitForClaude(() => lastClaude);
    expect(claude.lastPrompt).toBe("Fix the failing test");
  });

  it("a woken session reports running, then finished (docs/131 req 10)", async () => {
    const sessionDir = fs.mkdtempSync(path.join(tmpDir, "cold-status-"));
    sessionManager.track("status-session", "Cold", sessionDir);

    const before = await app.inject({ method: "GET", url: "/api/sessions/status-session/status" });
    expect(before.json()).toMatchObject({ running: false });

    await dispatch("status-session", { text: "Do the thing" });
    const claude = await waitForClaude(() => lastClaude);

    const during = await app.inject({ method: "GET", url: "/api/sessions/status-session/status" });
    expect(during.json()).toMatchObject({ running: true, queueLength: 0 });

    claude.emit("event", {
      type: "result", subtype: "success", session_id: "s-cold", duration_ms: 10,
    });
    claude.emit("done", 0);
    await vi.waitFor(async () => {
      const after = await app.inject({ method: "GET", url: "/api/sessions/status-session/status" });
      expect(after.json()).toMatchObject({ running: false });
    });
  });

  it("a woken session's turn is readable from history afterwards (docs/131 req 9)", async () => {
    const sessionDir = fs.mkdtempSync(path.join(tmpDir, "cold-history-"));
    sessionManager.track("history-session", "Cold", sessionDir);

    await dispatch("history-session", { text: "Summarize the repo" });
    const claude = await waitForClaude(() => lastClaude);
    claude.emit("event", {
      type: "assistant",
      message: { content: [{ type: "text", text: "It is a todo list." }] },
    });
    claude.emit("event", {
      type: "result", subtype: "success", session_id: "s-hist", duration_ms: 10,
    });
    claude.emit("done", 0);

    await vi.waitFor(async () => {
      const res = await app.inject({ method: "GET", url: "/api/sessions/history-session/history" });
      const texts = (res.json().messages as AnyMsg[]).map((m) => m.text);
      expect(texts).toContain("Summarize the repo");
      expect(texts).toContain("It is a todo list.");
    });
  });

  describe("the history says which messages ShipIt put in by itself (docs/322 req 10)", () => {
    const marks = async (sessionId: string) => {
      const res = await app.inject({ method: "GET", url: `/api/sessions/${sessionId}/history` });
      return (res.json().messages as AnyMsg[]).filter((m) => m.role === "user").map((m) => [m.text, m.fromShipIt]);
    };
    const end = (claude: FakeClaudeProcess) => {
      claude.emit("event", { type: "result", subtype: "success", session_id: "cli" });
      claude.emit("done", 0);
    };

    it("for a turn of its own, also one that waited, and not for a click or the user's words", async () => {
      credentialStore.setLiveSteering(false);
      const client = await TestClient.connect(port);
      await client.receive();
      client.send({ type: "send_message", text: "typed" });
      let claude = await waitForClaude(() => lastClaude);
      claude.initSession("cli");
      await dispatch(client.sessionId, { text: "passed on", fromUser: true });
      await dispatch(client.sessionId, { text: "clicked" });
      await dispatch(client.sessionId, {
        text: "from a page", automatic: true, agentInterface: { source: "agent_interface_sdk", surface: "present" },
      });
      await dispatch(client.sessionId, { text: "preview errors", automatic: true });
      // As one held before the mark existed comes back.
      (app as AnyMsg).runnerRegistry.get(client.sessionId)
        .enqueue({ text: "held errors", execution: "interactive", automatic: true });
      for (let i = 0; i < 5; i++) {
        end(claude);
        claude = await waitForClaude(() => lastClaude, claude);
        claude.initSession("cli");
      }
      expect(await marks(client.sessionId)).toEqual([
        ["typed", undefined], ["passed on", undefined], ["clicked", undefined],
        ["from a page", undefined], ["preview errors", true], ["held errors", true],
      ]);
      client.close();
    });

    it("for one that goes into the running turn, and for one that the agent refused there", async () => {
      credentialStore.setLiveSteering(true);
      const client = await TestClient.connect(port);
      await client.receive();
      client.send({ type: "send_message", text: "typed" });
      const claude = await waitForClaude(() => lastClaude);
      claude.initSession("cli");
      const runner = (app as AnyMsg).runnerRegistry.get(client.sessionId);
      await waitFor(() => turnTakesMessages(runner), "the agent has the prompt");
      await dispatch(client.sessionId, { text: "first errors", automatic: true });
      await dispatch(client.sessionId, { text: "more errors", automatic: true });
      const expected = [["typed", undefined], ["first errors", true], ["more errors", true]];
      expect(await marks(client.sessionId)).toEqual(expected);

      claude.emit("event", { type: "agent_user_replay", text: "first errors" });
      claude.emit("event", { type: "agent_steer_rejected", text: "more errors" });
      expect(await marks(client.sessionId)).toEqual(expected.slice(0, 2));
      end(claude);
      await vi.waitFor(async () => expect(await marks(client.sessionId)).toEqual(expected), 5000);
      client.close();
    });
  });

  it("archived sessions stay unreachable — waking must not resurrect one", async () => {
    const sessionDir = fs.mkdtempSync(path.join(tmpDir, "archived-"));
    sessionManager.track("archived-session", "Old work", sessionDir);
    sessionManager.archive("archived-session");

    const res = await dispatch("archived-session", { text: "wake up" });
    expect(res.statusCode).toBe(404);
    expect(lastClaude).toBe(null);
  });
});
