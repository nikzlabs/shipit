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
import type { CredentialStore } from "../credential-store.js";
import type { SessionRunnerInterface } from "../session-runner.js";
import {
  TestClient,
  StubAuthManager,
  FakeClaudeProcess,
  waitForClaude,
  waitFor,
  createTestCredentialStore,
  createTestDatabaseManager,
} from "./test-helpers.js";
import { DatabaseManager } from "../../shared/database.js";
import { testDispatch } from "./dispatch-test-helpers.js";
import type * as Validation from "../validation.js";
import { takeSessionHold } from "../session-hold.js";

// The steer branch reads attachments before it writes to the agent; the test holds that read open.
const attachments = vi.hoisted(() => ({ gate: null as Promise<void> | null, reads: 0 }));

vi.mock("../validation.js", async (importOriginal) => {
  const actual = await importOriginal<typeof Validation>();
  return {
    ...actual,
    resolveFileAttachments: async (...args: Parameters<typeof Validation.resolveFileAttachments>) => {
      attachments.reads += 1;
      if (attachments.gate) await attachments.gate;
      return actual.resolveFileAttachments(...args);
    },
  };
});

describe("Integration: a steer whose turn ended while its attachments were read", () => {
  let app: FastifyInstance;
  let port: number;
  let tmpDir: string;
  let credentialStore: CredentialStore;
  let lastClaude: FakeClaudeProcess = null as never;
  let dbManager: DatabaseManager;
  let commitGate: Promise<void> | null = null;
  let commitsStarted = 0;

  beforeEach(async () => {
    dbManager = createTestDatabaseManager();
    lastClaude = null as never;
    commitGate = null;
    commitsStarted = 0;
    attachments.gate = null;
    attachments.reads = 0;
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "shipit-late-steer-"));
    credentialStore = createTestCredentialStore(tmpDir);
    credentialStore.setLiveSteering(true);

    app = await buildApp({
      credentialStore,
      createGitManager: (dir: string) => {
        const git = new GitManager(dir);
        const autoCommit = git.autoCommit.bind(git);
        git.autoCommit = async (...args) => {
          commitsStarted += 1;
          if (commitGate) await commitGate;
          return autoCommit(...args);
        };
        return git;
      },
      sessionManager: new SessionManager(dbManager),
      chatHistoryManager: new ChatHistoryManager(dbManager),
      authManager: new StubAuthManager() as unknown as AuthManager,
      agentFactory: () => {
        lastClaude = new FakeClaudeProcess();
        return lastClaude as never;
      },
      workspaceDir: tmpDir,
      serveStatic: false,
    });
    const address = await app.listen({ port: 0, host: "127.0.0.1" });
    port = Number(/:(\d+)$/.exec(address)?.[1] ?? 0);
  });

  afterEach(async () => {
    await app.close();
    dbManager.close();
    await new Promise((r) => setTimeout(r, 50));
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch { /* ignore cleanup errors */ }
  });

  async function startResidentTurn(): Promise<{
    client: TestClient;
    resident: FakeClaudeProcess;
    runner: SessionRunnerInterface;
  }> {
    const client = await TestClient.connect(port);
    await client.receive();
    client.send({ type: "send_message", text: "Refactor the parser" });
    const resident = await waitForClaude(() => lastClaude);
    resident.initSession("agent-a");
    return { client, resident, runner: app.runnerRegistry.get(client.sessionId)! };
  }

  /** Sends a message with note.txt, and holds its attachment read open until the returned release is called. */
  async function sendHeldAttachment(client: TestClient, text: string): Promise<() => void> {
    let open = (): void => {};
    attachments.gate = new Promise<void>((resolve) => { open = resolve; });
    const readsBefore = attachments.reads;
    client.send({ type: "send_message", text, files: [{ path: "note.txt" }] });
    await waitFor(() => attachments.reads === readsBefore + 1, "the message is reading its attachment");
    return () => {
      attachments.gate = null;
      open();
    };
  }

  // docs/329-user-steers-every-turn — the hold is re-read after the awaits of a typed send.
  it("queues a message whose attachment read outlasted the start of a session hold", async () => {
    const { client, resident, runner } = await startResidentTurn();
    resident.emit("event", { type: "result", subtype: "success", session_id: "agent-a" });
    await waitFor(() => !runner.running && !runner.postTurnWorkInFlight, "the first turn ended");
    fs.writeFileSync(path.join(runner.sessionDir, "note.txt"), "a note\n");

    const openAttachments = await sendHeldAttachment(client, "read this note");

    const hold = takeSessionHold(runner);
    openAttachments();
    await waitFor(() => runner.queueLength === 1, "the message queued under the hold");

    expect(runner.running).toBe(false);
    expect(resident.stdinData.some((d) => d.includes("read this note"))).toBe(false);
    expect(lastClaude).toBe(resident);
    hold.release();
    client.close();
  });

  it("dispatches the message behind the finished turn's commit instead of writing it to the idle agent", async () => {
    const { client, resident, runner } = await startResidentTurn();
    await waitFor(() => runner.running && runner.isStreamingActive, "the turn runs and streams");
    fs.writeFileSync(path.join(runner.sessionDir, "note.txt"), "a note\n");

    const openAttachments = await sendHeldAttachment(client, "and read this note");

    let landCommit = (): void => {};
    commitGate = new Promise<void>((resolve) => { landCommit = resolve; });
    resident.emit("event", { type: "result", subtype: "success", session_id: "agent-a" });
    await waitFor(() => commitsStarted === 1, "the turn's commit started");
    expect([runner.running, runner.turnCommitPending]).toEqual([false, true]);

    openAttachments();
    await waitFor(() => runner.queueLength === 1, "the message queued behind the commit");
    expect(resident.stdinData.some((d) => d.includes("and read this note"))).toBe(false);

    commitGate = null;
    landCommit();
    await waitFor(
      () => resident.stdinData.some((d) => d.includes("and read this note")),
      "the message reached the agent after the commit",
    );
    expect(runner.turnCommitPending).toBe(false);
    expect(runner.queueLength).toBe(0);
    await new Promise((r) => setTimeout(r, 100));
    expect(resident.stdinData.filter((d) => d.includes("and read this note"))).toHaveLength(1);

    client.close();
  });

  // docs/329-user-steers-every-turn — a turn that ShipIt started takes the steer as a typed one does.
  it("steers into a turn that ShipIt started in place of its own during the attachment read", async () => {
    const { client, resident, runner } = await startResidentTurn();
    await waitFor(() => runner.running && runner.isStreamingActive, "the turn runs and streams");
    fs.writeFileSync(path.join(runner.sessionDir, "note.txt"), "a note\n");
    runner.dispatch(testDispatch({ text: "Child PR #42 merged", automatic: true }), { whenBusy: "queue" });
    expect(runner.queueLength).toBe(1);

    const openAttachments = await sendHeldAttachment(client, "and read this note");

    resident.emit("event", { type: "result", subtype: "success", session_id: "agent-a" });
    await waitFor(
      () => runner.running && resident.stdinData.some((d) => d.includes("Child PR #42 merged")),
      "the queued turn runs on the same agent",
    );
    expect(lastClaude).toBe(resident);

    openAttachments();
    await waitFor(
      () => resident.stdinData.some((d) => d.includes("and read this note")),
      "the message reached the turn that ShipIt started",
    );
    expect(resident.stdinData.find((d) => d.includes("and read this note"))).toContain("a note");
    expect(runner.queueLength).toBe(0);

    client.close();
  });

  // The dispatch the handler falls back to steers the text alone, so a steer that the turn
  // running now can still take must be delivered here, with what it read.
  it("steers into the turn that is running now, and keeps its attachment", async () => {
    const { client, resident, runner } = await startResidentTurn();
    await waitFor(() => runner.running && runner.isStreamingActive, "the turn runs and streams");
    fs.writeFileSync(path.join(runner.sessionDir, "note.txt"), "the note's own words\n");

    const openAttachments = await sendHeldAttachment(client, "and read this note");

    resident.emit("event", { type: "result", subtype: "success", session_id: "agent-a" });
    await waitFor(() => !runner.running && !runner.turnCommitPending, "the first turn ended and committed");
    runner.dispatch(testDispatch({ text: "a follow-up turn" }));
    await waitFor(
      () => runner.running && resident.stdinData.some((d) => d.includes("a follow-up turn")),
      "a second turn runs on the same agent",
    );
    expect(lastClaude).toBe(resident);

    openAttachments();
    await waitFor(
      () => resident.stdinData.some((d) => d.includes("and read this note")),
      "the steer reached the agent",
    );
    expect(resident.stdinData.find((d) => d.includes("and read this note"))).toContain("the note's own words");
    expect(runner.queueLength).toBe(0);
    await new Promise((r) => setTimeout(r, 100));
    expect(resident.stdinData.filter((d) => d.includes("and read this note"))).toHaveLength(1);

    client.close();
  });
  // The fallback is a dispatch, and a dispatch into a running turn tries a steer of its own
  // before it reads the merge hold. That steer sends the text alone, so it must not be taken.
  it("queues the message with its attachment when a merge hold arrived during the read", async () => {
    const { client, resident, runner } = await startResidentTurn();
    await waitFor(() => runner.running && runner.isStreamingActive, "the turn runs and streams");
    fs.writeFileSync(path.join(runner.sessionDir, "note.txt"), "a note\n");

    const openAttachments = await sendHeldAttachment(client, "and read this note");

    runner.mergeHold = true;
    openAttachments();
    await waitFor(() => runner.queueLength === 1, "the message queued");
    expect(runner.messageQueue[0]?.files).toEqual([{ path: "note.txt" }]);
    expect(resident.stdinData.some((d) => d.includes("and read this note"))).toBe(false);

    runner.mergeHold = false;
    client.close();
  });
});
