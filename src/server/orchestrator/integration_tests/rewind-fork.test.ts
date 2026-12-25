import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../index.js";
import { SessionManager } from "../sessions.js";
import { ChatHistoryManager } from "../chat-history.js";
import { AuthManager } from "../agents/claude/auth-manager.js";
import { GitManager } from "../../shared/git.js";
import { DatabaseManager } from "../../shared/database.js";
import {
  TestClient,
  StubAuthManager,
  FakeClaudeProcess,
  createTestCredentialStore,
  createTestDatabaseManager,
} from "./test-helpers.js";

describe("Integration: rewind and fork", () => {
  let app: FastifyInstance;
  let port: number;
  let tmpDir: string;
  let dbManager: DatabaseManager;
  let sessionManager: SessionManager;
  let chatHistoryManager: ChatHistoryManager;

  beforeEach(async () => {
    dbManager = createTestDatabaseManager();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "shipit-rewind-"));
    sessionManager = new SessionManager(dbManager);
    chatHistoryManager = new ChatHistoryManager(dbManager);

    app = await buildApp({
      credentialStore: createTestCredentialStore(tmpDir),
      createGitManager: (dir: string) => new GitManager(dir),
      sessionManager,
      chatHistoryManager,
      authManager: new StubAuthManager() as unknown as AuthManager,
      agentFactory: () => new FakeClaudeProcess() as any,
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
    await new Promise((r) => setTimeout(r, 50));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  async function createSession(): Promise<{ sessionId: string; sessionDir: string; workspaceDir: string }> {
    const res = await app.inject({
      method: "POST",
      url: "/api/_test/sessions",
      payload: { title: "Rewind test" },
    });
    expect(res.statusCode).toBe(200);
    return res.json() as { sessionId: string; sessionDir: string; workspaceDir: string };
  }

  it("returns preview counts for gap actions with notice messages ignored", async () => {
    const { sessionId } = await createSession();
    chatHistoryManager.append(sessionId, { role: "user", text: "first" });
    chatHistoryManager.append(sessionId, { role: "assistant", text: "ok" });
    chatHistoryManager.append(sessionId, { role: "assistant", text: "Code rolled back", notice: true, noticeLevel: "info" });
    chatHistoryManager.append(sessionId, { role: "user", text: "next" });

    const client = await TestClient.connect(port, sessionId);
    await client.receiveType("preview_status");

    client.send({ type: "rewind_preview_request", gapPosition: 2, action: "chat" });
    await expect(client.receiveType("rewind_preview")).resolves.toMatchObject({
      type: "rewind_preview",
      gapPosition: 2,
      action: "chat",
      discardedTurnGroupCount: 1,
    });

    client.send({ type: "rewind_preview_request", gapPosition: 4, action: "fork" });
    await expect(client.receiveType("rewind_preview")).resolves.toMatchObject({
      type: "rewind_preview",
      gapPosition: 4,
      action: "fork",
      keptTurnGroupCount: 3,
    });

    client.close();
  });

  it("marks code-only rewound messages durably without appending a divider row", async () => {
    const { sessionId, workspaceDir } = await createSession();
    const git = new GitManager(workspaceDir);
    const initialHead = await git.getHeadHash();
    expect(initialHead).toBeTruthy();

    fs.writeFileSync(path.join(workspaceDir, "feature.txt"), "changed\n");
    const { commitHash: changedHead } = await git.autoCommit("change feature");
    expect(changedHead).toBeTruthy();

    chatHistoryManager.append(sessionId, { role: "user", text: "change the file", agentMessageId: "msg-change" });
    chatHistoryManager.append(sessionId, {
      role: "assistant",
      text: "changed",
      commitHash: changedHead ?? undefined,
      parentCommitHash: initialHead ?? undefined,
    });

    const client = await TestClient.connect(port, sessionId);
    await client.receiveType("preview_status");

    client.send({ type: "rewind_at_gap", gapPosition: 1, action: "code" });
    await expect(client.receiveType("rewind_complete")).resolves.toMatchObject({
      type: "rewind_complete",
      gapPosition: 1,
      action: "code",
      commitHash: initialHead,
    });

    const loaded = chatHistoryManager.load(sessionId);
    expect(loaded).toHaveLength(2);
    expect(loaded[0].rolledBack).toBeUndefined();
    expect(loaded[1]).toMatchObject({ rolledBack: true, codeRollbackHash: initialHead });
    expect(loaded.some((m) => m.notice)).toBe(false);
    expect(await git.getHeadHash()).toBe(initialHead);

    client.close();
  });

  it("restores code-only rewind snapshots and clears stale chat markers", async () => {
    const { sessionId, workspaceDir } = await createSession();
    const git = new GitManager(workspaceDir);
    const initialHead = await git.getHeadHash();
    expect(initialHead).toBeTruthy();

    fs.writeFileSync(path.join(workspaceDir, "feature.txt"), "changed\n");
    const { commitHash: changedHead } = await git.autoCommit("change feature");
    expect(changedHead).toBeTruthy();

    chatHistoryManager.append(sessionId, { role: "user", text: "change the file", agentMessageId: "msg-change" });
    chatHistoryManager.append(sessionId, {
      role: "assistant",
      text: "changed",
      commitHash: changedHead ?? undefined,
      parentCommitHash: initialHead ?? undefined,
    });

    const client = await TestClient.connect(port, sessionId);
    await client.receiveType("preview_status");

    client.send({ type: "rewind_at_gap", gapPosition: 1, action: "code" });
    await expect(client.receiveType("rewind_complete")).resolves.toMatchObject({
      type: "rewind_complete",
      action: "code",
      snapshotSessionId: sessionId,
    });
    expect(await git.getHeadHash()).toBe(initialHead);
    expect(chatHistoryManager.load(sessionId)[1]).toMatchObject({ rolledBack: true, codeRollbackHash: initialHead });

    client.send({ type: "rewind_restore_request", sessionId });
    await expect(client.receiveType("rewind_restored")).resolves.toMatchObject({
      type: "rewind_restored",
      sessionId,
      action: "code",
    });
    expect(await git.getHeadHash()).toBe(changedHead);
    expect(chatHistoryManager.load(sessionId)[1].rolledBack).toBeUndefined();
    expect(chatHistoryManager.load(sessionId)[1].codeRollbackHash).toBeUndefined();

    client.close();
  });

  it("truncates chat-only rewinds and removes uploads from discarded messages", async () => {
    const { sessionId, sessionDir } = await createSession();
    const uploadsDir = path.join(sessionDir, "uploads");
    fs.mkdirSync(uploadsDir, { recursive: true });
    fs.writeFileSync(path.join(uploadsDir, "discarded.txt"), "uploaded\n");

    chatHistoryManager.append(sessionId, { role: "user", text: "keep" });
    chatHistoryManager.append(sessionId, { role: "assistant", text: "kept response", agentMessageId: "msg-kept" });
    chatHistoryManager.append(sessionId, {
      role: "user",
      text: "discard",
      files: [{ path: "/uploads/discarded.txt", contentPreview: "uploaded" }],
      uploadPaths: ["/uploads/discarded.txt"],
    });

    const client = await TestClient.connect(port, sessionId);
    await client.receiveType("preview_status");

    client.send({ type: "rewind_at_gap", gapPosition: 2, action: "chat" });
    await expect(client.receiveType("rewind_complete")).resolves.toMatchObject({
      type: "rewind_complete",
      gapPosition: 2,
      action: "chat",
      droppedMessageCount: 1,
    });

    expect(chatHistoryManager.load(sessionId).map((m) => m.text)).toEqual(["keep", "kept response"]);
    expect(fs.existsSync(path.join(uploadsDir, "discarded.txt"))).toBe(false);

    client.close();
  });

  // docs/303 req 11 — a rewind can remove the work the card describes, so it must never
  // read as current afterwards.
  it("marks the session status card stale on rewind", async () => {
    const { sessionId } = await createSession();
    sessionManager.setSessionStatus(sessionId, {
      status: "Routes done.",
      actions: [],
      fresh: true,
      writeSeq: 2, turnSeq: 0,
    });

    chatHistoryManager.append(sessionId, { role: "user", text: "keep" });
    chatHistoryManager.append(sessionId, { role: "assistant", text: "kept response", agentMessageId: "msg-kept" });
    chatHistoryManager.append(sessionId, { role: "user", text: "discard" });

    const client = await TestClient.connect(port, sessionId);
    await client.receiveType("preview_status");

    client.send({ type: "rewind_at_gap", gapPosition: 2, action: "chat" });
    await client.receiveType("rewind_complete");

    expect(sessionManager.get(sessionId)?.sessionStatus).toMatchObject({
      status: "Routes done.",
      fresh: false,
      writeSeq: 2, turnSeq: 0,
    });

    client.close();
  });

  it("keeps an upload a retained message still references", async () => {
    const { sessionId, sessionDir } = await createSession();
    const uploadsDir = path.join(sessionDir, "uploads");
    fs.mkdirSync(uploadsDir, { recursive: true });
    fs.writeFileSync(path.join(uploadsDir, "shared.txt"), "uploaded\n");

    chatHistoryManager.append(sessionId, {
      role: "user",
      text: "look at this",
      files: [{ path: "/uploads/shared.txt", contentPreview: "uploaded" }],
      uploadPaths: ["/uploads/shared.txt"],
    });
    chatHistoryManager.append(sessionId, { role: "assistant", text: "kept response", agentMessageId: "msg-kept" });
    // The same upload re-attached later, which is what the Files tab's "Add to
    // chat" and the `@` menu produce.
    chatHistoryManager.append(sessionId, {
      role: "user",
      text: "and again",
      files: [{ path: "/uploads/shared.txt", contentPreview: "uploaded" }],
      uploadPaths: ["/uploads/shared.txt"],
    });

    const client = await TestClient.connect(port, sessionId);
    await client.receiveType("preview_status");

    client.send({ type: "rewind_at_gap", gapPosition: 2, action: "chat" });
    await expect(client.receiveType("rewind_complete")).resolves.toMatchObject({
      type: "rewind_complete",
      action: "chat",
      droppedMessageCount: 1,
    });

    expect(fs.existsSync(path.join(uploadsDir, "shared.txt"))).toBe(true);

    client.close();
  });

  it("stores a chat rewind snapshot and restores it on request", async () => {
    const { sessionId } = await createSession();
    chatHistoryManager.append(sessionId, { role: "user", text: "keep" });
    chatHistoryManager.append(sessionId, { role: "assistant", text: "kept response", agentMessageId: "msg-kept" });
    chatHistoryManager.append(sessionId, { role: "user", text: "restore me" });

    const client = await TestClient.connect(port, sessionId);
    await client.receiveType("preview_status");

    client.send({ type: "rewind_at_gap", gapPosition: 2, action: "chat" });
    await expect(client.receiveType("rewind_complete")).resolves.toMatchObject({
      type: "rewind_complete",
      action: "chat",
      snapshotSessionId: sessionId,
    });
    expect(chatHistoryManager.load(sessionId).map((m) => m.text)).toEqual(["keep", "kept response"]);

    client.send({ type: "rewind_restore_request", sessionId });
    await expect(client.receiveType("rewind_restored")).resolves.toMatchObject({
      type: "rewind_restored",
      sessionId,
      action: "chat",
    });
    expect(chatHistoryManager.load(sessionId).map((m) => m.text)).toEqual(["keep", "kept response", "restore me"]);

    client.close();
  });

  it.each([
    { action: "chat", commit: false },
    { action: "both", commit: false },
    { action: "both", commit: true },
  ] as const)("brings back the discarded uploads with the messages: $action, commit: $commit", async ({ action, commit }) => {
    const { sessionId, sessionDir, workspaceDir } = await createSession();
    const upload = path.join(sessionDir, "uploads", "discarded.txt");
    fs.mkdirSync(path.dirname(upload), { recursive: true });
    fs.writeFileSync(upload, "uploaded\n");
    const git = new GitManager(workspaceDir);
    const parentCommitHash = (await git.getHeadHash())!;
    let commitHash: string | undefined;
    if (commit) {
      fs.writeFileSync(path.join(workspaceDir, "feature.txt"), "changed\n");
      commitHash = (await git.autoCommit("change feature")).commitHash ?? undefined;
    }

    chatHistoryManager.append(sessionId, { role: "user", text: "keep" });
    chatHistoryManager.append(sessionId, { role: "assistant", text: "kept response", agentMessageId: "msg-kept" });
    chatHistoryManager.append(sessionId, { role: "user", text: "discard", uploadPaths: ["/uploads/discarded.txt"] });
    if (commit) chatHistoryManager.append(sessionId, { role: "assistant", text: "done", commitHash, parentCommitHash });

    const client = await TestClient.connect(port, sessionId);
    await client.receiveType("preview_status");
    client.send({ type: "rewind_at_gap", gapPosition: 2, action });
    await client.receiveType("rewind_complete");
    expect(fs.existsSync(upload)).toBe(false);

    client.send({ type: "rewind_restore_request", sessionId });
    await client.receiveType("rewind_restored");
    expect(fs.readFileSync(upload, "utf-8")).toBe("uploaded\n");

    client.close();
  });

  it("points a restored message at its own upload when a later upload took the name", async () => {
    const { sessionId, sessionDir } = await createSession();
    const uploadsDir = path.join(sessionDir, "uploads");
    fs.mkdirSync(uploadsDir, { recursive: true });
    fs.writeFileSync(path.join(uploadsDir, "image.png"), "first");
    chatHistoryManager.append(sessionId, { role: "assistant", text: "kept", agentMessageId: "msg-kept" });
    chatHistoryManager.append(sessionId, {
      role: "user", text: "discard",
      files: [{ path: "/uploads/image.png", contentPreview: "" }], uploadPaths: ["/uploads/image.png"],
    });
    const client = await TestClient.connect(port, sessionId);
    await client.receiveType("preview_status");
    client.send({ type: "rewind_at_gap", gapPosition: 1, action: "chat" });
    await client.receiveType("rewind_complete");
    fs.writeFileSync(path.join(uploadsDir, "image.png"), "second");

    client.send({ type: "rewind_restore_request", sessionId });
    await client.receiveType("rewind_restored");
    expect(chatHistoryManager.load(sessionId)[1]).toMatchObject({
      files: [{ path: "/uploads/image-1.png" }], uploadPaths: ["/uploads/image-1.png"],
    });
    expect(fs.readFileSync(path.join(uploadsDir, "image-1.png"), "utf-8")).toBe("first");
    client.close();
  });

  it("rewinds code and chat while persisting the rollback notice at the kept boundary", async () => {
    const { sessionId, workspaceDir } = await createSession();
    const git = new GitManager(workspaceDir);
    const initialHead = await git.getHeadHash();
    expect(initialHead).toBeTruthy();

    fs.writeFileSync(path.join(workspaceDir, "feature.txt"), "changed\n");
    const { commitHash: changedHead } = await git.autoCommit("change feature");
    expect(changedHead).toBeTruthy();

    chatHistoryManager.append(sessionId, { role: "user", text: "change the file", agentMessageId: "msg-change" });
    chatHistoryManager.append(sessionId, {
      role: "assistant",
      text: "changed",
      commitHash: changedHead ?? undefined,
      parentCommitHash: initialHead ?? undefined,
    });
    chatHistoryManager.append(sessionId, { role: "user", text: "discard this follow-up" });

    const client = await TestClient.connect(port, sessionId);
    await client.receiveType("preview_status");

    client.send({ type: "rewind_at_gap", gapPosition: 1, action: "both" });
    await expect(client.receiveType("rewind_complete")).resolves.toMatchObject({
      type: "rewind_complete",
      gapPosition: 1,
      action: "both",
      droppedMessageCount: 2,
      commitHash: initialHead,
    });

    const loaded = chatHistoryManager.load(sessionId);
    expect(loaded).toHaveLength(2);
    expect(loaded[0]).toMatchObject({ role: "user", text: "change the file", agentMessageId: "msg-change" });
    expect(loaded[1]).toMatchObject({
      role: "assistant",
      notice: true,
      noticeLevel: "info",
      text: expect.stringContaining(initialHead!.slice(0, 7)),
    });
    expect(await git.getHeadHash()).toBe(initialHead);

    client.close();
  });

  it("rewinds chat when 'both' is requested but no code commits exist", async () => {
    const { sessionId, workspaceDir } = await createSession();
    const git = new GitManager(workspaceDir);
    const initialHead = await git.getHeadHash();
    expect(initialHead).toBeTruthy();

    chatHistoryManager.append(sessionId, { role: "user", text: "first message" });
    chatHistoryManager.append(sessionId, { role: "assistant", text: "first reply", agentMessageId: "msg-first-reply" });
    chatHistoryManager.append(sessionId, { role: "user", text: "discard me" });
    chatHistoryManager.append(sessionId, { role: "assistant", text: "also discard" });

    const client = await TestClient.connect(port, sessionId);
    await client.receiveType("preview_status");

    client.send({ type: "rewind_at_gap", gapPosition: 2, action: "both" });
    await expect(client.receiveType("rewind_complete")).resolves.toMatchObject({
      type: "rewind_complete",
      gapPosition: 2,
      action: "both",
      droppedMessageCount: 2,
    });

    const loaded = chatHistoryManager.load(sessionId);
    expect(loaded.map((m) => m.text)).toEqual(["first message", "first reply"]);
    expect(await git.getHeadHash()).toBe(initialHead);

    client.close();
  });

  it("forks from a gap, copies kept uploads, and persists the parent breadcrumb", async () => {
    const { sessionId, sessionDir } = await createSession();
    const uploadsDir = path.join(sessionDir, "uploads");
    fs.mkdirSync(uploadsDir, { recursive: true });
    fs.writeFileSync(path.join(uploadsDir, "kept.txt"), "kept upload\n");

    chatHistoryManager.append(sessionId, {
      role: "user",
      text: "keep upload",
      files: [{ path: "/uploads/kept.txt", contentPreview: "kept upload" }],
      uploadPaths: ["/uploads/kept.txt"],
    });
    chatHistoryManager.append(sessionId, { role: "assistant", text: "kept response", agentMessageId: "msg-kept" });
    // An armed timer stays with this session (docs/354-session-timers); one that ended is history.
    const timer = { note: "n", dueAt: "2099-01-01T00:00:00.000Z", createdAt: "2026-12-24T00:00:00.000Z" };
    chatHistoryManager.append(sessionId, { role: "assistant", text: "", timerCard: { ...timer, timerId: "armed" } });
    chatHistoryManager.append(sessionId, { role: "assistant", text: "", timerCard: { ...timer, timerId: "fired", ended: "fired" } });

    const client = await TestClient.connect(port, sessionId);
    await client.receiveType("preview_status");

    client.send({ type: "rewind_at_gap", gapPosition: 4, action: "fork", sessionName: "Kept upload" });
    const forked = await client.receiveType("session_forked");
    expect(forked).toMatchObject({
      type: "session_forked",
      parentSessionId: sessionId,
      title: "Kept upload",
    });
    if (forked.type !== "session_forked") throw new Error("Expected session_forked");

    const child = sessionManager.get(forked.childSessionId);
    expect(child?.title).toBe("Kept upload");
    expect(child?.branch).toBeTruthy();
    const copied = chatHistoryManager.load(forked.childSessionId);
    expect(copied.map((m) => m.timerCard?.timerId ?? m.text)).toEqual(["keep upload", "kept response", "fired"]);
    expect(child?.workspaceDir).toBeTruthy();
    expect(fs.existsSync(path.join(path.dirname(child!.workspaceDir!), "uploads", "kept.txt"))).toBe(true);

    const parentMessages = chatHistoryManager.load(sessionId);
    expect(parentMessages.at(-1)).toMatchObject({
      forkChild: {
        childSessionId: forked.childSessionId,
        title: child?.title,
        branch: child?.branch,
      },
    });

    client.close();
  });

  it("forks a session with no code commits from a past gap, basing the clone on HEAD", async () => {
    const { sessionId, workspaceDir } = await createSession();
    const git = new GitManager(workspaceDir);
    const head = await git.getHeadHash();
    expect(head).toBeTruthy();

    chatHistoryManager.append(sessionId, { role: "user", text: "first" });
    chatHistoryManager.append(sessionId, { role: "assistant", text: "reply" });
    chatHistoryManager.append(sessionId, { role: "user", text: "discard" });

    const client = await TestClient.connect(port, sessionId);
    await client.receiveType("preview_status");

    client.send({ type: "rewind_at_gap", gapPosition: 2, action: "fork", sessionName: "No-code fork" });
    const forked = await client.receiveType("session_forked");
    expect(forked).toMatchObject({ type: "session_forked", parentSessionId: sessionId, title: "No-code fork" });
    if (forked.type !== "session_forked") throw new Error("Expected session_forked");

    const child = sessionManager.get(forked.childSessionId);
    expect(child?.workspaceDir).toBeTruthy();
    const childGit = new GitManager(child!.workspaceDir!);
    expect(await childGit.getHeadHash()).toBe(head);

    client.close();
  });

  it("says in the fork's own chat that its branches could not be fetched, without the parent's warnings", async () => {
    const { sessionId } = await createSession();
    chatHistoryManager.setNotice(sessionId, "workspace-fork-0", "The parent's files are placeholders.");
    chatHistoryManager.append(sessionId, { role: "user", text: "first" });
    chatHistoryManager.append(sessionId, { role: "assistant", text: "reply" });

    const client = await TestClient.connect(port, sessionId);
    await client.receiveType("preview_status");
    sessionManager.setRemoteUrl(sessionId, "http://127.0.0.1:9/acme/app.git");
    client.send({ type: "rewind_at_gap", gapPosition: 3, action: "fork", sessionName: "Offline fork" });
    const forked = await client.receiveType("session_forked");
    if (forked.type !== "session_forked") throw new Error("Expected session_forked");

    const child = chatHistoryManager.load(forked.childSessionId);
    expect(child.map((m) => m.role)).toEqual(["user", "assistant", "assistant"]);
    expect(child[2]).toMatchObject({ notice: true, noticeLevel: "warn" });
    expect(child[2].text).toContain("could not fetch the latest branches for this fork");
    expect(chatHistoryManager.load(sessionId).filter((m) => m.notice)).toHaveLength(1);

    client.close();
  });

  it("allows fork while a turn is running but still blocks in-place rewind", async () => {
    const { sessionId } = await createSession();
    chatHistoryManager.append(sessionId, { role: "user", text: "keep" });
    chatHistoryManager.append(sessionId, { role: "assistant", text: "kept response", agentMessageId: "msg-kept" });

    const client = await TestClient.connect(port, sessionId);
    await client.receiveType("preview_status");

    const runningRes = await app.inject({
      method: "POST",
      url: `/api/_test/runner/${sessionId}/running`,
      payload: { running: true },
    });
    expect(runningRes.statusCode).toBe(200);

    client.send({ type: "rewind_at_gap", gapPosition: 1, action: "chat" });
    await expect(client.receiveType("error")).resolves.toMatchObject({
      type: "error",
      message: "Cannot rewind while a turn is running.",
    });

    client.send({ type: "rewind_at_gap", gapPosition: 1, action: "fork", sessionName: "Mid-turn fork" });
    const forked = await client.receiveType("session_forked");
    expect(forked).toMatchObject({ type: "session_forked", parentSessionId: sessionId, title: "Mid-turn fork" });

    client.close();
  });

  it("restores fork snapshots by archiving the child and removing the parent breadcrumb", async () => {
    const { sessionId } = await createSession();
    chatHistoryManager.append(sessionId, { role: "user", text: "keep" });
    chatHistoryManager.append(sessionId, { role: "assistant", text: "kept response", agentMessageId: "msg-kept" });

    const client = await TestClient.connect(port, sessionId);
    await client.receiveType("preview_status");

    client.send({ type: "rewind_at_gap", gapPosition: 2, action: "fork", sessionName: "Undo fork" });
    const forked = await client.receiveType("session_forked");
    expect(forked).toMatchObject({
      type: "session_forked",
      parentSessionId: sessionId,
      snapshotSessionId: sessionId,
    });
    if (forked.type !== "session_forked") throw new Error("Expected session_forked");
    expect(chatHistoryManager.load(sessionId).at(-1)?.forkChild?.childSessionId).toBe(forked.childSessionId);

    client.send({ type: "rewind_restore_request", sessionId });
    await expect(client.receiveType("rewind_restored")).resolves.toMatchObject({
      type: "rewind_restored",
      sessionId,
      action: "fork",
      archivedSessionId: forked.childSessionId,
    });
    expect(sessionManager.get(forked.childSessionId)?.archived).toBe(true);
    expect(chatHistoryManager.load(sessionId).some((m) => m.forkChild?.childSessionId === forked.childSessionId)).toBe(false);

    client.close();
  });

  it("rejects rewind while a turn is running", async () => {
    const { sessionId } = await createSession();
    chatHistoryManager.append(sessionId, { role: "user", text: "keep" });
    chatHistoryManager.append(sessionId, { role: "assistant", text: "kept response", agentMessageId: "msg-kept" });

    const client = await TestClient.connect(port, sessionId);
    await client.receiveType("preview_status");

    const runningRes = await app.inject({
      method: "POST",
      url: `/api/_test/runner/${sessionId}/running`,
      payload: { running: true },
    });
    expect(runningRes.statusCode).toBe(200);

    client.send({ type: "rewind_at_gap", gapPosition: 1, action: "chat" });
    await expect(client.receiveType("error")).resolves.toMatchObject({
      type: "error",
      message: "Cannot rewind while a turn is running.",
    });
    expect(chatHistoryManager.load(sessionId)).toHaveLength(2);

    client.close();
  });

  it("clears queued messages when a rewind succeeds", async () => {
    const { sessionId } = await createSession();
    chatHistoryManager.append(sessionId, { role: "user", text: "keep" });
    chatHistoryManager.append(sessionId, { role: "assistant", text: "kept response", agentMessageId: "msg-kept" });
    chatHistoryManager.append(sessionId, { role: "user", text: "discard" });

    const client = await TestClient.connect(port, sessionId);
    await client.receiveType("preview_status");

    const runningRes = await app.inject({
      method: "POST",
      url: `/api/_test/runner/${sessionId}/running`,
      payload: { running: true },
    });
    expect(runningRes.statusCode).toBe(200);

    client.send({ type: "send_message", text: "queued prompt", sessionId });
    await expect(client.receiveType("message_queued")).resolves.toMatchObject({
      type: "message_queued",
      text: "queued prompt",
    });

    const idleRes = await app.inject({
      method: "POST",
      url: `/api/_test/runner/${sessionId}/running`,
      payload: { running: false },
    });
    expect(idleRes.statusCode).toBe(200);

    client.send({ type: "rewind_at_gap", gapPosition: 2, action: "chat" });
    await expect(client.receiveType("system_notice")).resolves.toMatchObject({
      type: "system_notice",
      message: "Cleared 1 queued message as part of rewind.",
      level: "info",
    });
    await expect(client.receiveType("rewind_complete")).resolves.toMatchObject({
      type: "rewind_complete",
      action: "chat",
      gapPosition: 2,
    });

    const runnerRes = await app.inject({
      method: "GET",
      url: `/api/_test/runner/${sessionId}`,
    });
    expect(runnerRes.statusCode).toBe(200);
    expect(runnerRes.json()).toMatchObject({ queueLength: 0 });

    client.close();
  });

  it("rejects non-fork rewind at the current-state gap", async () => {
    const { sessionId } = await createSession();
    chatHistoryManager.append(sessionId, { role: "user", text: "only message" });

    const client = await TestClient.connect(port, sessionId);
    await client.receiveType("preview_status");

    client.send({ type: "rewind_at_gap", gapPosition: 1, action: "chat" });
    await expect(client.receiveType("error")).resolves.toMatchObject({
      type: "error",
      message: "Nothing to rewind from the current state.",
    });
    expect(chatHistoryManager.load(sessionId)).toHaveLength(1);

    client.close();
  });
});
