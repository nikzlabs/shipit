import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

// Keep naming local and preserve the supplied titles.
vi.mock("../session-namer.js", () => ({
  generateSessionName: vi.fn().mockResolvedValue({ name: null }),
}));

import type { FastifyInstance } from "fastify";
import type { SessionManager } from "../sessions.js";
import { buildInboxNotice, INBOX_TURN_TEXT } from "../services/session-inbox-notice.js";
import { TestClient, StubGitHubAuthManager, type FakeClaudeProcess } from "./test-helpers.js";
import { waitFor } from "./container-test-helpers.js";
import { createSpawnTestApp, type SpawnTestApp } from "./spawn-test-helpers.js";

const REPO_URL = "https://github.com/owner/notify-on-merge-test.git";

// docs/328-session-message-inbox req 6 — the parent's agent reads this in its inbox. It is
// in no prompt: the turn that ShipIt starts only says that messages wait.
const mergeNotice = (prNumber: number) => expect.stringContaining(`Child PR #${prNumber} merged:`);

const namesAChildPr = (prompt: string | undefined): boolean => prompt?.includes("Child PR #") === true;

const isInboxTurn = (agent: FakeClaudeProcess): boolean =>
  agent.runCalled && agent.lastPrompt.endsWith(INBOX_TURN_TEXT);

const isSelfWakePrompt = (prompt: string | undefined): boolean =>
  prompt?.includes("shipit branch reset-to-base") === true;

describe("Integration: notify-on-merge watch (docs/196)", () => {
  let spawnApp: SpawnTestApp;
  let app: FastifyInstance;
  let port: number;
  let sessionManager: SessionManager;
  let spawnedAgents: FakeClaudeProcess[];
  let createParent: SpawnTestApp["createParent"];
  let githubAuth: StubGitHubAuthManager;

  beforeEach(async () => {
    githubAuth = new StubGitHubAuthManager();
    spawnApp = await createSpawnTestApp(REPO_URL, githubAuth);
    ({ app, port, sessionManager, spawnedAgents, createParent } = spawnApp);
  });

  afterEach(() => spawnApp.close());

  const spawnChild = (parentId: string, title = "Child API") =>
    spawnApp.spawnChild(parentId, { prompt: "Build the foundation", title });

  function armWatch(parentId: string, childId: string) {
    return app.inject({
      method: "POST",
      url: `/api/sessions/${parentId}/children/${childId}/notify-on-merge`,
    });
  }

  const terminalPr = (childId: string, outcome: "merged" | "closed" = "merged") => ({
    sessionId: childId,
    outcome,
    prNumber: 7,
    prUrl: "https://github.com/owner/notify-on-merge-test/pull/7",
    prTitle: "Foundation",
    branch: sessionManager.get(childId)!.branch!,
    ...(outcome === "merged" ? { mergeSha: "deadbeefcafe1234" } : {}),
  });

  const prData = (n: number) => ({
    url: `https://github.com/owner/notify-on-merge-test/pull/${n}`,
    number: n,
    base: "main",
    title: `Step ${n}`,
  });

  // The spawn starts the child's first turn; a wake must find the child idle to start at once.
  async function idleChild(parentId: string, title?: string): Promise<string> {
    const childId = await spawnChild(parentId, title);
    await waitFor(() => spawnedAgents.some((a) => a.runCalled && a.lastPrompt?.includes("Build the foundation")), 10_000);
    spawnedAgents.find((a) => a.lastPrompt?.includes("Build the foundation"))!.finish("child-first-turn");
    await waitFor(() => app.runnerRegistry.get(childId)?.running === false, 10_000, "child idle");
    return childId;
  }

  async function mergeSeenByPoller(childId: string, n: number): Promise<void> {
    githubAuth.setPrData(null);
    githubAuth.setFindPrAnyStateResult({
      ...prData(n), body: "", state: "closed", merged_at: "2026-10-10T02:53:43Z", additions: 3, deletions: 1,
    });
    app.prStatusPoller!.trackSession(childId, REPO_URL);
    await app.prStatusPoller!.forceVerifySessionPrState(childId);
  }

  interface HistoryCard {
    outcome: string;
    prNumber: number;
    deliveryFailure?: { attempts: number; error?: string };
  }

  async function parentCards(parentId: string): Promise<HistoryCard[]> {
    const res = await app.inject({ method: "GET", url: `/api/sessions/${parentId}/history` });
    const messages = (res.json() as { messages: { childMerged?: HistoryCard }[] }).messages;
    return messages.filter((m) => m.childMerged).map((m) => m.childMerged!);
  }

  async function parentCardOutcomes(parentId: string): Promise<string[]> {
    return (await parentCards(parentId)).map((c) => c.outcome);
  }

  /** What `shipit session inbox` gives the session's agent; `all` reads without marking. */
  async function inbox(sessionId: string, all = false): Promise<string[]> {
    const res = await app.inject({ method: "POST", url: `/api/sessions/${sessionId}/inbox/read`, payload: { all } });
    expect(res.statusCode).toBe(200);
    return (res.json() as { messages: { text: string }[] }).messages.map((m) => m.text);
  }

  it("arms a watch via the register route", { timeout: 15_000 }, async () => {
    const parentId = await createParent();
    const childId = await spawnChild(parentId);

    const res = await armWatch(parentId, childId);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ armed: true, state: "armed" });
    expect(sessionManager.getMergeWatch(childId)?.state).toBe("armed");
    expect(sessionManager.getMergeWatch(childId)?.parentSessionId).toBe(parentId);
  });

  it("rejects watching a session this parent did not spawn (cross-tenancy 404)", { timeout: 15_000 }, async () => {
    const parentId = await createParent();
    const otherParent = await createParent("Other");
    const strangerChild = await spawnChild(otherParent);

    const res = await armWatch(parentId, strangerChild);
    expect(res.statusCode).toBe(404);
    expect(sessionManager.getMergeWatch(strangerChild)).toBeUndefined();
  });

  it("merged: the parent card, a watch that ends at once, and one short turn that tells an idle parent", { timeout: 15_000 }, async () => {
    const parentId = await createParent();
    const childId = await spawnChild(parentId);
    await armWatch(parentId, childId);

    await app.mergeWatchManager!.handleChildPrTerminal(terminalPr(childId));

    expect(await parentCardOutcomes(parentId)).toEqual(["merged"]);
    // The stored notice is the delivery: the watch does not wait for a turn.
    expect(sessionManager.getMergeWatch(childId)).toMatchObject({
      state: "delivered",
      reportedPr: { prNumber: 7, outcome: "merged" },
    });

    await waitFor(() => spawnedAgents.some(isInboxTurn), 10_000, "the turn that tells the parent");
    const turn = spawnedAgents.find(isInboxTurn)!;
    expect(turn.lastPrompt).toContain(buildInboxNotice(1));
    expect(namesAChildPr(turn.lastPrompt)).toBe(false);

    expect(await inbox(parentId)).toEqual([mergeNotice(7)]);
    expect(await inbox(parentId)).toEqual([]);
    turn.finish();
  });

  it("merged: a parent that is busy with the user's turn gets no queued turn, and is told when that turn ends", { timeout: 20_000 }, async () => {
    const parentId = await createParent();
    const childId = await spawnChild(parentId);
    await armWatch(parentId, childId);

    const client = await TestClient.connect(port, parentId);
    client.send({ type: "send_message", text: "Keep working on the integration" });
    await waitFor(
      () => spawnedAgents.some((a) => a.runCalled && a.lastPrompt?.includes("Keep working on the integration")),
      10_000,
      "parent user turn started",
    );
    const userTurn = spawnedAgents.find((a) => a.lastPrompt?.includes("Keep working on the integration"))!;
    const runner = app.runnerRegistry.get(parentId)!;
    expect(runner.running).toBe(true);

    await app.mergeWatchManager!.handleChildPrTerminal(terminalPr(childId));

    expect(await parentCardOutcomes(parentId)).toEqual(["merged"]);
    expect(sessionManager.getMergeWatch(childId)?.state).toBe("delivered");
    // docs/328-session-message-inbox req 1 — nothing waits in the queue behind the user's turn.
    expect(runner.queueLength).toBe(0);
    expect(spawnedAgents.some(isInboxTurn)).toBe(false);

    userTurn.finish("parent-user-turn");
    await waitFor(() => spawnedAgents.some(isInboxTurn), 10_000, "the turn that tells the parent");
    expect(spawnedAgents.some((a) => namesAChildPr(a.lastPrompt))).toBe(false);
    expect(await inbox(parentId)).toEqual([mergeNotice(7)]);

    spawnedAgents.find(isInboxTurn)!.finish("parent-inbox-turn");
    client.close();
  });

  it("merged: a restart after the notice was stored reports nothing again", { timeout: 15_000 }, async () => {
    const parentId = await createParent();
    const childId = await spawnChild(parentId);
    await armWatch(parentId, childId);

    const info = terminalPr(childId);

    await app.mergeWatchManager!.handleChildPrTerminal(info);
    await waitFor(() => spawnedAgents.some(isInboxTurn), 10_000, "the turn that tells the parent");
    spawnedAgents.find(isInboxTurn)!.finish();

    app.runnerRegistry.dispose(parentId, { force: true });
    app.mergeWatchManager!.setPrStatusLookup((id) =>
      id === childId
        ? ({
            sessionId: childId,
            prNumber: 7,
            prUrl: info.prUrl,
            prTitle: "Foundation",
            prBody: "",
            prState: "merged",
            baseBranch: "main",
            headBranch: info.branch,
            insertions: 1,
            deletions: 0,
            checks: { state: "none", total: 0, passed: 0, failed: 0, pending: 0 },
            mergeable: "unknown",
            reviewDecision: "none",
            autoMergeEnabled: false,
          } as never)
        : undefined,
    );
    await app.mergeWatchManager!.reconcilePending();
    await app.mergeWatchManager!.retryStalledDeliveries();

    expect(sessionManager.getMergeWatch(childId)?.state).toBe("delivered");
    expect(await inbox(parentId, true)).toEqual([mergeNotice(7)]);
    expect(await parentCardOutcomes(parentId)).toEqual(["merged"]);
  });

  it("is fire-once: a second terminal observation adds no second card", { timeout: 15_000 }, async () => {
    const parentId = await createParent();
    const childId = await spawnChild(parentId);
    await armWatch(parentId, childId);

    // GitHub can report a merge without its commit.
    const info = { ...terminalPr(childId), mergeSha: undefined };
    await app.mergeWatchManager!.handleChildPrTerminal(info);
    await app.mergeWatchManager!.handleChildPrTerminal(info);

    expect(await parentCardOutcomes(parentId)).toEqual(["merged"]);
    expect(await inbox(parentId, true)).toHaveLength(1);
  });

  it("merged: a parent that cannot be started loses nothing: the watch ends, and the notice waits in its inbox", { timeout: 20_000 }, async () => {
    const parentId = await createParent();
    const childId = await spawnChild(parentId);
    await armWatch(parentId, childId);

    const getOrCreate = vi
      .spyOn(app.runnerRegistry, "getOrCreate")
      .mockImplementationOnce(() => { throw new Error("container could not be resumed"); });

    await app.mergeWatchManager!.handleChildPrTerminal(terminalPr(childId));
    expect(getOrCreate).toHaveBeenCalled();
    getOrCreate.mockRestore();

    // The watch has no attempt to count and no failure card: its inbox starts the parent later.
    const watch = sessionManager.getMergeWatch(childId);
    expect(watch?.state).toBe("delivered");
    expect(watch?.deliveryAttempts).toBeUndefined();
    expect(sessionManager.listPendingMergeWatches()).toHaveLength(0);
    expect(spawnedAgents.some(isInboxTurn)).toBe(false);
    const cards = await parentCards(parentId);
    expect(cards.map((c) => c.outcome)).toEqual(["merged"]);
    expect(cards[0].deliveryFailure).toBeUndefined();
    expect(await inbox(parentId)).toEqual([mergeNotice(7)]);
  });

  it("closed-unmerged: surfaces a distinct card and a terminal watch state", { timeout: 15_000 }, async () => {
    const parentId = await createParent();
    const childId = await spawnChild(parentId);
    await armWatch(parentId, childId);

    await app.mergeWatchManager!.handleChildPrTerminal(terminalPr(childId, "closed"));

    expect(sessionManager.getMergeWatch(childId)?.state).toBe("closed-unmerged");
    expect(await parentCardOutcomes(parentId)).toEqual(["closed-unmerged"]);
    expect(await inbox(parentId)).toEqual([expect.stringContaining("Child PR #7 closed without merging:")]);
  });

  describe("a child that also watches its own PR (docs/239)", () => {
    async function armSelf(childId: string) {
      await githubAuth.setToken("test-token");
      githubAuth.setPrData(prData(7));
      return app.inject({ method: "POST", url: `/api/sessions/${childId}/notify-on-merge-self` });
    }

    it("neither arm displaces the other, in either order", { timeout: 15_000 }, async () => {
      const parentId = await createParent();
      const selfFirst = await spawnChild(parentId, "Self first");
      const parentFirst = await spawnChild(parentId, "Parent first");

      expect((await armSelf(selfFirst)).statusCode).toBe(200);
      expect((await armWatch(parentId, selfFirst)).statusCode).toBe(200);
      expect((await armWatch(parentId, parentFirst)).statusCode).toBe(200);
      expect((await armSelf(parentFirst)).statusCode).toBe(200);

      for (const childId of [selfFirst, parentFirst]) {
        expect(sessionManager.getMergeWatch(childId)).toMatchObject({ parentSessionId: parentId, state: "armed" });
        expect(sessionManager.getSelfMergeWatch(childId)).toMatchObject({ kind: "self", prNumber: 7, state: "armed" });
      }
    });

    it("one merge, seen by the poller, tells the parent AND wakes the child", { timeout: 30_000 }, async () => {
      const parentId = await createParent();
      const childId = await idleChild(parentId);

      expect((await armSelf(childId)).statusCode).toBe(200);
      expect((await armWatch(parentId, childId)).statusCode).toBe(200);

      await mergeSeenByPoller(childId, 7);

      await waitFor(() => spawnedAgents.some(isInboxTurn), 15_000, "the turn that tells the parent");
      // A branch that can be reset gets a compaction turn before its wake; whether this one can
      // depends on how the child's first post-turn flow interleaves with the merge. End it if it runs.
      const compacted = new Set<FakeClaudeProcess>();
      await waitFor(
        () => {
          for (const a of spawnedAgents) {
            if (!a.runCalled || !a.lastCompact || compacted.has(a)) continue;
            compacted.add(a);
            a.finish("child-compaction");
          }
          return spawnedAgents.some((a) => a.runCalled && !a.lastCompact && isSelfWakePrompt(a.lastPrompt));
        },
        15_000,
        "child wake-turn started",
      );
      expect(await parentCardOutcomes(parentId)).toEqual(["merged"]);
      expect(spawnedAgents.find((a) => !a.lastCompact && isSelfWakePrompt(a.lastPrompt))!.lastPrompt).toContain("#7");

      expect(sessionManager.getMergeWatch(childId)?.state).toBe("delivered");
      expect(await inbox(parentId)).toEqual([mergeNotice(7)]);
      spawnedAgents.find(isInboxTurn)!.finish("parent-inbox-turn");
      spawnedAgents.find((a) => !a.lastCompact && isSelfWakePrompt(a.lastPrompt))!.finish("child-wake-turn");
      await waitFor(
        () => sessionManager.getSelfMergeWatch(childId)?.state === "delivered",
        10_000,
        "self-watch delivered",
      );
      expect(sessionManager.listPendingMergeWatches()).toEqual([]);
    });
  });

  describe("a parent that follows a child across several PRs (docs/196-session-notify-on-merge)", () => {
    const settle = () => new Promise((r) => setTimeout(r, 300));
    const reportedPr = (childId: string) => sessionManager.getMergeWatch(childId)?.reportedPr;

    it("an arm after each notice gives one notice for each PR, and none twice", { timeout: 40_000 }, async () => {
      const parentId = await createParent();
      const childId = await idleChild(parentId);
      await githubAuth.setToken("test-token");
      expect((await armWatch(parentId, childId)).statusCode).toBe(200);

      await mergeSeenByPoller(childId, 7);
      await waitFor(() => reportedPr(childId)?.prNumber === 7, 15_000, "PR #7 reported");
      await waitFor(() => spawnedAgents.some(isInboxTurn), 15_000, "the turn that tells the parent");

      // req 5 — the child is resolved and PR #7 was reported, so an arm in the turn that reads
      // the notice is refused and writes nothing.
      expect(await inbox(parentId)).toEqual([mergeNotice(7)]);
      const during = await armWatch(parentId, childId);
      expect(during.statusCode).toBe(409);
      expect(during.json().error).toContain("#7, merged");
      spawnedAgents.find(isInboxTurn)!.finish("parent-inbox-7");
      expect(sessionManager.getMergeWatch(childId)).toMatchObject({ state: "delivered", reportedPr: { prNumber: 7, outcome: "merged" } });
      await settle();
      expect(await inbox(parentId, true)).toHaveLength(1);
      expect((await parentCards(parentId)).map((c) => c.prNumber)).toEqual([7]);

      // req 2 — the child continues (its snapshot is cleared) and its next PR merges. The ended
      // watch keeps it for the next arm.
      app.prStatusPoller!.reArm(childId, 7);
      await mergeSeenByPoller(childId, 8);
      await waitFor(() => sessionManager.getMergeWatch(childId)?.unreportedPrs?.[0]?.prNumber === 8, 15_000, "PR #8 kept");

      // req 4 — that arm reports PR #8 at once, and not PR #7 again.
      expect((await armWatch(parentId, childId)).json()).toMatchObject({ state: "armed", alreadyArmed: false, skipsPr: 7 });
      await waitFor(() => reportedPr(childId)?.prNumber === 8, 15_000, "PR #8 reported");
      expect(await inbox(parentId)).toEqual([mergeNotice(8)]);
      expect((await parentCards(parentId)).map((c) => c.prNumber)).toEqual([7, 8]);
      // End the turns that are still running, so the app closes with nothing in flight.
      for (const a of spawnedAgents) if (a.runCalled) a.finish("done");
    });
  });

  describe("the --self arm card says when its watch is gone (docs/239)", () => {
    async function armSelfOn(sessionId: string, n: number): Promise<string> {
      await githubAuth.setToken("test-token");
      githubAuth.setPrData(prData(n));
      const res = await app.inject({ method: "POST", url: `/api/sessions/${sessionId}/notify-on-merge-self` });
      expect(res.statusCode).toBe(200);
      return (res.json() as { watchId: string }).watchId;
    }

    async function armCards(sessionId: string): Promise<{ prNumber: number; ended?: string }[]> {
      const res = await app.inject({ method: "GET", url: `/api/sessions/${sessionId}/history` });
      const messages = (res.json() as { messages: { selfMergeWatch?: { prNumber: number; ended?: string } }[] }).messages;
      return messages.flatMap((m) => (m.selfMergeWatch ? [{ prNumber: m.selfMergeWatch.prNumber, ended: m.selfMergeWatch.ended }] : []));
    }

    it("replaced, cancelled and merged are in the history that a reload reads", { timeout: 40_000 }, async () => {
      // A spawned session has a branch for the poller, and its first turn left it a runner.
      const sessionId = await idleChild(await createParent(), "Chained");

      await armSelfOn(sessionId, 7);
      const second = await armSelfOn(sessionId, 8);
      expect(await armCards(sessionId)).toEqual([
        { prNumber: 7, ended: "replaced" },
        { prNumber: 8, ended: undefined },
      ]);

      const cancel = await app.inject({
        method: "POST",
        url: `/api/sessions/${sessionId}/armed/self-merge/${second}/disarm`,
      });
      expect(cancel.json()).toEqual({ disarmed: true });
      expect((await armCards(sessionId)).map((c) => c.ended)).toEqual(["replaced", "cancelled"]);

      await armSelfOn(sessionId, 9);
      await mergeSeenByPoller(sessionId, 9);

      await waitFor(
        () => sessionManager.getSelfMergeWatch(sessionId)?.state === "merge-observed",
        15_000,
        "self-watch observed its merge",
      );
      expect((await armCards(sessionId)).map((c) => c.ended)).toEqual(["replaced", "cancelled", "merged"]);
      // End the turns that the wake started, so the app closes with nothing in flight.
      for (const a of spawnedAgents) if (a.runCalled) a.finish("done");
    });
  });
});
