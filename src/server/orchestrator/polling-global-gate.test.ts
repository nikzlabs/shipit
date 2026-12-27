import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { PrStatusPoller } from "./pr-status-poller.js";
import { PR_STATUS_POLL_INTERVAL_MS } from "./pr-polling-supervisor.js";
import {
  makeFakeRegistry,
  makeGraphQLPrNode,
  makePendingPrNode,
  makeSessionManager,
  makeGitHubAuth,
} from "./pr-poller-test-helpers.js";
import type { GitHubAuthManager } from "./github-auth.js";

describe("PollingGlobalGate — viewer-gated polling (Strategy 1)", () => {
  let poller: PrStatusPoller;
  let sseBroadcast: ReturnType<typeof vi.fn<(event: string, data: unknown) => void>>;
  let githubAuth: GitHubAuthManager;

  beforeEach(() => {
    vi.useFakeTimers();
    sseBroadcast = vi.fn<(event: string, data: unknown) => void>();
  });

  afterEach(() => {
    poller?.destroy();
    vi.useRealTimers();
  });

  function startPoller({ node = makeGraphQLPrNode(), viewers, running, sessionOpts, pollerOpts }: {
    node?: unknown;
    viewers?: number;
    running?: boolean;
    sessionOpts?: Parameters<typeof makeSessionManager>[1];
    pollerOpts?: Partial<ConstructorParameters<typeof PrStatusPoller>[0]>;
  } = {}) {
    githubAuth = makeGitHubAuth({
      data: { repository: { pullRequests: { nodes: [node] } } },
    });
    const sessionManager = makeSessionManager(
      [{ id: "s1", branch: "shipit/abc-feature", remoteUrl: "https://github.com/owner/repo" }],
      sessionOpts,
    );
    const registry = makeFakeRegistry();
    if (viewers) registry.setViewers("s1", viewers);
    if (running) registry.setRunning("s1", true);

    poller = new PrStatusPoller({ githubAuth, sessionManager, sseBroadcast, runnerRegistry: registry, ...pollerOpts });
    if (viewers) poller.notifyViewerAttached();
    poller.trackSession("s1", "https://github.com/owner/repo");
    return registry;
  }

  it("does not poll when no viewers are attached and no autonomous action is in flight", async () => {
    startPoller();

    await vi.advanceTimersByTimeAsync(0);
    expect(githubAuth.graphqlQuery).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(10 * PR_STATUS_POLL_INTERVAL_MS);
    expect(githubAuth.graphqlQuery).not.toHaveBeenCalled();
  });

  it("viewer attach kicks an immediate poll", async () => {
    const registry = startPoller();
    await vi.advanceTimersByTimeAsync(0);
    expect(githubAuth.graphqlQuery).not.toHaveBeenCalled();

    registry.setViewers("s1", 1);
    poller.notifyViewerAttached();
    await poller.forceRefreshSession("s1");

    expect(githubAuth.graphqlQuery).toHaveBeenCalledTimes(1);
  });

  it("viewer detach + grace pauses the supervisor", async () => {
    const registry = startPoller({ viewers: 1 });
    await vi.advanceTimersByTimeAsync(0);
    expect(githubAuth.graphqlQuery).toHaveBeenCalledTimes(1);

    registry.setViewers("s1", 0);
    poller.notifyViewerDetached();

    await vi.advanceTimersByTimeAsync(PR_STATUS_POLL_INTERVAL_MS);
    expect(githubAuth.graphqlQuery).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(60_000);
    const callsAfterPause = (githubAuth.graphqlQuery as ReturnType<typeof vi.fn>).mock.calls.length;
    await vi.advanceTimersByTimeAsync(10 * PR_STATUS_POLL_INTERVAL_MS);
    expect((githubAuth.graphqlQuery as ReturnType<typeof vi.fn>).mock.calls.length).toBe(callsAfterPause);
  });

  it("reconnect within the grace window does not re-burn the budget on resume", async () => {
    const registry = startPoller({ viewers: 1 });
    await vi.advanceTimersByTimeAsync(0);
    expect(githubAuth.graphqlQuery).toHaveBeenCalledTimes(1);

    registry.setViewers("s1", 0);
    poller.notifyViewerDetached();
    await vi.advanceTimersByTimeAsync(20_000);
    registry.setViewers("s1", 1);
    poller.notifyViewerAttached();

    await vi.advanceTimersByTimeAsync(PR_STATUS_POLL_INTERVAL_MS);
    expect((githubAuth.graphqlQuery as ReturnType<typeof vi.fn>).mock.calls.length).toBe(1);
  });

  it("armed auto-fix (enabled, no viewer, no running runner) keeps the gate open and polls continue", async () => {
    startPoller({ node: makePendingPrNode(), pollerOpts: { isAutoFixEnabled: () => true } });
    await vi.advanceTimersByTimeAsync(0);
    expect(githubAuth.graphqlQuery).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(PR_STATUS_POLL_INTERVAL_MS);
    expect((githubAuth.graphqlQuery as ReturnType<typeof vi.fn>).mock.calls.length).toBeGreaterThan(1);
  });

  it("does not keep polling for a viewerless session when auto-fix is disabled", async () => {
    startPoller({ node: makePendingPrNode(), pollerOpts: { isAutoFixEnabled: () => false } });

    await vi.advanceTimersByTimeAsync(0);
    expect(githubAuth.graphqlQuery).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(10 * PR_STATUS_POLL_INTERVAL_MS);
    expect(githubAuth.graphqlQuery).not.toHaveBeenCalled();
  });

  it("armed auto-resolve (enabled, no viewer) keeps the gate open and polls continue", async () => {
    startPoller({
      node: makePendingPrNode({ mergeable: "CONFLICTING" }),
      pollerOpts: { isAutoResolveEnabled: () => true },
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(githubAuth.graphqlQuery).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(PR_STATUS_POLL_INTERVAL_MS);
    expect((githubAuth.graphqlQuery as ReturnType<typeof vi.fn>).mock.calls.length).toBeGreaterThan(1);
  });

  it("does not keep polling for a viewerless session when auto-resolve is disabled", async () => {
    startPoller({
      node: makePendingPrNode({ mergeable: "CONFLICTING" }),
      pollerOpts: { isAutoResolveEnabled: () => false },
    });

    await vi.advanceTimersByTimeAsync(0);
    expect(githubAuth.graphqlQuery).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(10 * PR_STATUS_POLL_INTERVAL_MS);
    expect(githubAuth.graphqlQuery).not.toHaveBeenCalled();
  });

  it("a pending notify-on-merge watch keeps the gate open with no viewer", async () => {
    startPoller({ node: makePendingPrNode(), sessionOpts: { pendingMergeWatches: ["s1"] } });
    await vi.advanceTimersByTimeAsync(0);
    expect(githubAuth.graphqlQuery).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(PR_STATUS_POLL_INTERVAL_MS);
    expect((githubAuth.graphqlQuery as ReturnType<typeof vi.fn>).mock.calls.length).toBeGreaterThan(1);
  });

  it("headless turn (running runner, no viewer) keeps the gate open and polls continue", async () => {
    startPoller({ node: makePendingPrNode(), running: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(githubAuth.graphqlQuery).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(PR_STATUS_POLL_INTERVAL_MS);
    expect((githubAuth.graphqlQuery as ReturnType<typeof vi.fn>).mock.calls.length).toBeGreaterThan(1);
  });
});
