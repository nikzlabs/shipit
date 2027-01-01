import { describe, it, expect, vi } from "vitest";
import { toggleAutoMerge, activatePendingAutoMergeForPr, mergePullRequest, updateMergeMethod } from "./github.js";
import { resetMergeAttribution } from "./merge-attribution.js";
import { noCheckCommand } from "../pr-poller-test-helpers.js";
import { AutoMergeManager } from "../auto-merge-manager.js";
import type { GitManager } from "../../shared/git.js";
import type { GitHubAuthManager } from "../github-auth.js";
import type { PrStatusPoller } from "../pr-status-poller.js";
import type { AutoMergeState, PrStatusSummary } from "../../shared/types/github-types.js";

const PR_URL = "https://github.com/o/r/pull/42";

function summary(over: Partial<PrStatusSummary> = {}): PrStatusSummary {
  return {
    sessionId: "s1",
    prNumber: 42,
    prUrl: PR_URL,
    prTitle: "t",
    prState: "open",
    baseBranch: "main",
    headBranch: "h",
    insertions: 0,
    deletions: 0,
    checks: { state: "success", total: 1, passed: 1, failed: 0, pending: 0 },
    mergeable: "mergeable",
    reviewDecision: "none",
    autoMergeEnabled: false,
    ...over,
  } as PrStatusSummary;
}

function makePoller(
  initial: PrStatusSummary,
  armed?: AutoMergeState,
  opts: { liveRunner?: boolean } = {},
) {
  let status: PrStatusSummary | undefined = initial;
  let autoMerge: AutoMergeState | undefined = armed;
  const setAutoMergeEnabled = vi.fn((_sessionId: string, enabled: boolean) => {
    autoMerge = { ...(autoMerge ?? { mergeMethod: "squash" as const }), enabled };
    return autoMerge;
  });
  const setAutoMergeManaged = vi.fn();
  return {
    poller: {
      getStatus: () => status,
      getAutoMergeState: () => autoMerge,
      setAutoMergeEnabled,
      setAutoMergeManaged,
      turnOffAutoMergeForOtherPr: () => false,
      setMergeMethod: vi.fn((_sessionId: string, method: "squash" | "merge" | "rebase") => {
        if (autoMerge) autoMerge = { ...autoMerge, mergeMethod: method };
      }),
      hasLiveRunner: () => opts.liveRunner === true,
      mergeCheck: noCheckCommand,
    } as unknown as PrStatusPoller,
    setAutoMergeEnabled,
    setAutoMergeManaged,
    observeMerge: () => {
      status = summary({ prState: "merged" });
      autoMerge = undefined;
    },
    setStatus: (next: PrStatusSummary) => { status = next; },
  };
}

describe("toggleAutoMerge — PR merges during the GitHub round-trip", () => {
  it("does not re-arm a PR that merged while auto-merge was being enabled", async () => {
    const p = makePoller(summary());
    const githubAuth = {
      authenticated: true,
      enableAutoMerge: vi.fn(async () => {
        p.observeMerge();
        return { success: true };
      }),
    } as unknown as GitHubAuthManager;

    const result = await toggleAutoMerge(githubAuth, p.poller, "s1", true);

    expect(p.setAutoMergeEnabled).not.toHaveBeenCalled();
    expect(result).toEqual({ enabled: false, mergeMethod: "squash" });
  });

  it("does not fall back to managed auto-merge on a PR that merged mid-call", async () => {
    const p = makePoller(summary());
    const githubAuth = {
      authenticated: true,
      enableAutoMerge: vi.fn(async () => {
        p.observeMerge();
        return { success: false, message: "Allow auto-merge is turned off" };
      }),
    } as unknown as GitHubAuthManager;

    const result = await toggleAutoMerge(githubAuth, p.poller, "s1", true);

    expect(p.setAutoMergeManaged).not.toHaveBeenCalled();
    expect(p.setAutoMergeEnabled).not.toHaveBeenCalled();
    expect(result).toEqual({ enabled: false, mergeMethod: "squash" });
  });

  it("arms GitHub native when the PR is still open and the sync state is unknown — absence is not a verdict", async () => {
    const p = makePoller(summary());
    const githubAuth = {
      authenticated: true,
      enableAutoMerge: vi.fn(async () => ({ success: true })),
    } as unknown as GitHubAuthManager;

    const result = await toggleAutoMerge(githubAuth, p.poller, "s1", true);

    expect(githubAuth.enableAutoMerge).toHaveBeenCalledTimes(1);
    expect(p.setAutoMergeEnabled).toHaveBeenCalledWith("s1", true);
    expect(result).toEqual({ enabled: true, mergeMethod: "squash" });
  });
});

describe("arming while the session is live", () => {
  it("toggleAutoMerge keeps the merge managed instead of arming GitHub native", async () => {
    const p = makePoller(summary(), undefined, { liveRunner: true });
    const enableAutoMerge = vi.fn(async () => ({ success: true }));
    const githubAuth = { authenticated: true, enableAutoMerge } as unknown as GitHubAuthManager;

    const result = await toggleAutoMerge(githubAuth, p.poller, "s1", true);

    expect(enableAutoMerge).not.toHaveBeenCalled();
    expect(p.setAutoMergeEnabled).toHaveBeenCalledWith("s1", true);
    expect(p.setAutoMergeManaged).toHaveBeenCalledWith("s1", true, { prNumber: 42, managedReason: "session-live" });
    expect(result).toEqual({
      enabled: true,
      mergeMethod: "squash",
      managed: true,
      managedReason: "session-live",
    });
  });

  it("does not report a live session as a repository misconfiguration", async () => {
    const p = makePoller(summary(), undefined, { liveRunner: true });
    const githubAuth = {
      authenticated: true,
      enableAutoMerge: vi.fn(async () => ({ success: true })),
    } as unknown as GitHubAuthManager;

    const result = await toggleAutoMerge(githubAuth, p.poller, "s1", true);

    expect(result).not.toHaveProperty("reason");
    const managedCall = p.setAutoMergeManaged.mock.calls.at(-1);
    expect(managedCall?.[2]).toEqual({ prNumber: 42, managedReason: "session-live" });
    expect(managedCall?.[2]).not.toHaveProperty("settingsUrl");
  });

  it("still reports native-unavailable when GitHub refuses on a quiet session", async () => {
    const p = makePoller(summary());
    const githubAuth = {
      authenticated: true,
      enableAutoMerge: vi.fn(async () => ({ success: false, message: "Allow auto-merge is turned off" })),
    } as unknown as GitHubAuthManager;

    const result = await toggleAutoMerge(githubAuth, p.poller, "s1", true);

    expect(result).toEqual({
      enabled: true,
      mergeMethod: "squash",
      managed: true,
      managedReason: "native-unavailable",
      reason: "Allow auto-merge is turned off",
    });
  });

  describe("arming while the branch is not on GitHub yet", () => {
    const unsynced = (state: "ahead" | "diverged") =>
      summary({ branchSync: { state, ahead: 2, behind: state === "diverged" ? 1 : 0 } });

    it.each(["ahead", "diverged"] as const)(
      "toggleAutoMerge keeps a %s branch on the managed loop",
      async (state) => {
        const p = makePoller(unsynced(state));
        const enableAutoMerge = vi.fn(async () => ({ success: true }));
        const githubAuth = { authenticated: true, enableAutoMerge } as unknown as GitHubAuthManager;

        const result = await toggleAutoMerge(githubAuth, p.poller, "s1", true);

        expect(enableAutoMerge).not.toHaveBeenCalled();
        expect(result).toEqual({
          enabled: true,
          mergeMethod: "squash",
          managed: true,
          managedReason: "branch-unsynced",
        });
        expect(p.setAutoMergeManaged.mock.calls.at(-1)?.[2]).toEqual({ prNumber: 42, managedReason: "branch-unsynced" });
      },
    );

    it("arms GitHub native once the branch is in sync", async () => {
      const p = makePoller(summary({ branchSync: { state: "in-sync", ahead: 0, behind: 0 } }));
      const enableAutoMerge = vi.fn(async () => ({ success: true }));
      const githubAuth = { authenticated: true, enableAutoMerge } as unknown as GitHubAuthManager;

      await toggleAutoMerge(githubAuth, p.poller, "s1", true);

      expect(enableAutoMerge).toHaveBeenCalledTimes(1);
    });

    it("activatePendingAutoMergeForPr keeps a pre-armed unsynced PR managed too", async () => {
      const p = makePoller(unsynced("ahead"), { enabled: true, mergeMethod: "squash" });
      const enableAutoMerge = vi.fn(async () => ({ success: true }));
      const githubAuth = { enableAutoMerge } as unknown as GitHubAuthManager;

      await activatePendingAutoMergeForPr(githubAuth, p.poller, "s1", PR_URL, 42);

      expect(enableAutoMerge).not.toHaveBeenCalled();
      expect(p.setAutoMergeManaged).toHaveBeenCalledWith("s1", true, { prNumber: 42, managedReason: "branch-unsynced" });
    });
  });

  it("activatePendingAutoMergeForPr arms managed for an agent-opened PR", async () => {
    const p = makePoller(summary(), { enabled: true, mergeMethod: "squash" }, { liveRunner: true });
    const enableAutoMerge = vi.fn(async () => ({ success: true }));
    const githubAuth = { enableAutoMerge } as unknown as GitHubAuthManager;

    await activatePendingAutoMergeForPr(githubAuth, p.poller, "s1", PR_URL, 42);

    expect(enableAutoMerge).not.toHaveBeenCalled();
    expect(p.setAutoMergeManaged).toHaveBeenCalledWith("s1", true, { prNumber: 42, managedReason: "session-live" });
  });

  it("arms GitHub native when the session has no live runner", async () => {
    const p = makePoller(summary(), { enabled: true, mergeMethod: "squash" });
    const enableAutoMerge = vi.fn(async () => ({ success: true }));
    const githubAuth = { enableAutoMerge } as unknown as GitHubAuthManager;

    await activatePendingAutoMergeForPr(githubAuth, p.poller, "s1", PR_URL, 42);

    expect(enableAutoMerge).toHaveBeenCalledTimes(1);
    expect(p.setAutoMergeManaged).toHaveBeenCalledWith("s1", false);
  });
});

describe("activatePendingAutoMergeForPr — PR merges during the GitHub round-trip", () => {
  it("does not re-create the arming for a PR that merged mid-activation", async () => {
    const p = makePoller(summary(), { enabled: true, mergeMethod: "squash" });
    const githubAuth = {
      enableAutoMerge: vi.fn(async () => {
        p.observeMerge();
        return { success: true };
      }),
    } as unknown as GitHubAuthManager;

    await activatePendingAutoMergeForPr(githubAuth, p.poller, "s1", PR_URL, 42);

    expect(p.setAutoMergeEnabled).not.toHaveBeenCalled();
    expect(p.setAutoMergeManaged).not.toHaveBeenCalled();
  });

  it("still arms the new PR while the poller holds a terminal OLDER one", async () => {
    const p = makePoller(
      summary({ prNumber: 41, prState: "merged" }),
      { enabled: true, mergeMethod: "squash" },
    );
    const githubAuth = {
      enableAutoMerge: vi.fn(async () => ({ success: true })),
    } as unknown as GitHubAuthManager;

    await activatePendingAutoMergeForPr(githubAuth, p.poller, "s1", PR_URL, 42);

    expect(p.setAutoMergeEnabled).toHaveBeenCalledWith("s1", true);
    expect(p.setAutoMergeManaged).toHaveBeenCalledWith("s1", false);
  });
});

function makeGitAndAuth(mergeResult = { success: false, message: "checks pending" }) {
  const git = {
    getCurrentBranch: vi.fn(async () => "shipit/feature"),
    getRemotes: vi.fn(async () => [{ name: "origin", url: "https://github.com/o/r.git" }]),
  } as unknown as GitManager;
  const enableAutoMerge = vi.fn(async () => ({ success: true, message: "armed" }));
  const githubAuth = {
    authenticated: true,
    findPullRequest: vi.fn(async () => ({ number: 42, url: PR_URL })),
    mergePullRequest: vi.fn(async () => mergeResult),
    getCheckStatus: vi.fn(async () => ({ state: "pending", total: 1, passed: 0, failed: 0, pending: 1 })),
    enableAutoMerge,
  } as unknown as GitHubAuthManager;
  return { git, githubAuth, enableAutoMerge };
}

describe("mergePullRequest — auto-merge fallback while checks are pending", () => {
  it("keeps the arming managed for a live session instead of arming GitHub", async () => {
    const { git, githubAuth, enableAutoMerge } = makeGitAndAuth();

    const result = await mergePullRequest(git, githubAuth, "squash", "https://github.com/o/r.git", {
      preferManaged: true,
      sessionId: "s1", mergeCheck: noCheckCommand,
    });

    expect(enableAutoMerge).not.toHaveBeenCalled();
    expect(result).toMatchObject({ autoMergeEnabled: true, managed: true });
    expect(result.message).toContain("this session finishes");
  });

  it("still arms GitHub native when no session runner is live", async () => {
    const { git, githubAuth, enableAutoMerge } = makeGitAndAuth();

    const result = await mergePullRequest(git, githubAuth, "squash", "https://github.com/o/r.git", {
      sessionId: "s1", mergeCheck: noCheckCommand,
    });

    expect(enableAutoMerge).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ autoMergeEnabled: true });
    expect(result.managed).toBeUndefined();
  });
});

describe("mergePullRequest — the merge record", () => {
  function mergeLines(log: { mock: { calls: unknown[][] } }): string[] {
    return log.mock.calls.map((c) => String(c[0])).filter((l) => l.includes("Merged PR #"));
  }

  it("names the session, the PR, the repo and the method", async () => {
    resetMergeAttribution();
    const log = vi.spyOn(console, "log").mockImplementation(() => { /* silence */ });
    try {
      const { git, githubAuth } = makeGitAndAuth({ success: true, message: "merged" });

      await mergePullRequest(git, githubAuth, "squash", "https://github.com/o/r.git", { sessionId: "s1", mergeCheck: noCheckCommand });

      expect(mergeLines(log)).toEqual([
        "[pr] Merged PR #42 (o/r) for s1 via the ShipIt merge button (squash)",
      ]);
    } finally {
      log.mockRestore();
    }
  });

  it("records nothing when the click only arms auto-merge", async () => {
    resetMergeAttribution();
    const log = vi.spyOn(console, "log").mockImplementation(() => { /* silence */ });
    try {
      const { git, githubAuth } = makeGitAndAuth({ success: false, message: "checks pending" });

      await mergePullRequest(git, githubAuth, "squash", "https://github.com/o/r.git", { sessionId: "s1", mergeCheck: noCheckCommand });
      await mergePullRequest(git, githubAuth, "squash", "https://github.com/o/r.git", {
        sessionId: "s1", mergeCheck: noCheckCommand, preferManaged: true,
      });

      expect(mergeLines(log)).toEqual([]);
    } finally {
      log.mockRestore();
    }
  });
});

describe("GitHub does not disarm its own auto-merge", () => {
  const refusing = (over: object = {}) => ({
    authenticated: true,
    disableAutoMerge: vi.fn(async () => ({ success: false, message: "Failed to disable auto-merge" })),
    enableAutoMerge: vi.fn(async () => ({ success: true, message: "" })),
    ...over,
  }) as unknown as GitHubAuthManager & { enableAutoMerge: ReturnType<typeof vi.fn> };

  it("turns off locally and warns when GitHub refuses to cancel its own merge", async () => {
    const p = makePoller(summary(), { enabled: true, mergeMethod: "squash" });

    const result = await toggleAutoMerge(refusing(), p.poller, "s1", false);
    expect(result).toMatchObject({ enabled: false, warning: expect.stringContaining("GitHub") });
    expect(p.setAutoMergeEnabled).toHaveBeenCalledWith("s1", false);
  });

  it("toggleAutoMerge has nothing to report when the PR merged meanwhile", async () => {
    const p = makePoller(summary(), { enabled: true, mergeMethod: "squash" });
    const githubAuth = refusing({
      disableAutoMerge: vi.fn(async () => {
        p.observeMerge();
        return { success: false, message: "closed" };
      }),
    });

    expect(await toggleAutoMerge(githubAuth, p.poller, "s1", false)).toEqual({ enabled: false, mergeMethod: "squash" });
    expect(p.poller.getAutoMergeState("s1")).toBeUndefined();
  });

  it.each([true, false])("updateMergeMethod arms no second merge and keeps the method (live session: %s)", async (liveRunner) => {
    const p = makePoller(summary(), { enabled: true, mergeMethod: "squash" }, { liveRunner });
    const githubAuth = refusing();

    await expect(updateMergeMethod(githubAuth, p.poller, "s1", "rebase")).rejects.toMatchObject({ statusCode: 502 });
    expect(p.setAutoMergeManaged).not.toHaveBeenCalled();
    expect(githubAuth.enableAutoMerge).not.toHaveBeenCalled();
    expect(p.poller.getAutoMergeState("s1")?.mergeMethod).toBe("squash");
  });

  it("updateMergeMethod leaves nothing armed when the user turns auto-merge off meanwhile", async () => {
    const p = makePoller(summary(), { enabled: true, mergeMethod: "squash" });
    const calls: string[] = [];
    const githubAuth = refusing({
      disableAutoMerge: vi.fn(async () => { calls.push("off"); return { success: true, message: "" }; }),
      enableAutoMerge: vi.fn(async () => { calls.push("on"); return { success: true, message: "" }; }),
    });

    await Promise.all([
      updateMergeMethod(githubAuth, p.poller, "s1", "rebase"),
      toggleAutoMerge(githubAuth, p.poller, "s1", false),
    ]);
    expect(calls).toEqual(["off", "on", "off"]);
    expect(p.poller.getAutoMergeState("s1")?.enabled).toBe(false);
  });

  it.each([
    ["refuses", async () => ({ success: false, message: "not allowed" })],
    ["does not answer", async () => { throw new Error("not allowed"); }],
  ])("updateMergeMethod lets ShipIt merge when GitHub %s to arm again", async (_what, enableAutoMerge) => {
    const p = makePoller(summary(), { enabled: true, mergeMethod: "squash" });
    const githubAuth = refusing({
      disableAutoMerge: vi.fn(async () => ({ success: true, message: "" })),
      enableAutoMerge: vi.fn(enableAutoMerge),
    });

    await updateMergeMethod(githubAuth, p.poller, "s1", "rebase");
    expect(p.setAutoMergeManaged).toHaveBeenCalledWith("s1", true, expect.objectContaining({ reason: "not allowed" }));
  });
});

describe("turning auto-merge off reaches a merge that GitHub holds", () => {
  function setup(over: { status?: PrStatusSummary; liveRunner?: boolean } = {}) {
    const box = { status: over.status, liveRunner: over.liveRunner ?? false };
    const mergePullRequest = vi.fn(async () => ({ success: true, message: "merged" }));
    const manager = new AutoMergeManager({ mergePullRequest } as unknown as GitHubAuthManager, vi.fn());
    manager.mergeCheck = noCheckCommand;
    const poller = {
      getStatus: () => box.status,
      getAutoMergeState: (id: string) => manager.get(id),
      setAutoMergeEnabled: (id: string, enabled: boolean) => manager.setEnabled(id, enabled),
      setAutoMergeManaged: (id: string, managed: boolean, opts?: object) => { manager.setManaged(id, managed, opts); },
      turnOffAutoMergeForOtherPr: (id: string, prNumber: number) => manager.turnOffForOther(id, prNumber),
      setMergeMethod: (id: string, method: "squash" | "merge" | "rebase") => { manager.setMergeMethod(id, method); },
      hasLiveRunner: () => box.liveRunner,
      mergeCheck: noCheckCommand,
    } as unknown as PrStatusPoller;
    const disableAutoMerge = vi.fn(async () => ({ success: true, message: "" }));
    const enableAutoMerge = vi.fn(
      async (): Promise<{ success: boolean; message: string; unanswered?: boolean }> => ({ success: true, message: "" }),
    );
    const githubAuth = { authenticated: true, disableAutoMerge, enableAutoMerge } as unknown as GitHubAuthManager;
    return { box, manager, poller, githubAuth, disableAutoMerge, enableAutoMerge, mergePullRequest };
  }

  it("after the session became live and auto-merge was turned on again", async () => {
    const s = setup({ status: summary() });
    await toggleAutoMerge(s.githubAuth, s.poller, "s1", true);
    s.box.liveRunner = true;
    await toggleAutoMerge(s.githubAuth, s.poller, "s1", true);
    expect(s.manager.get("s1")?.managed).toBe(true);

    await toggleAutoMerge(s.githubAuth, s.poller, "s1", false);
    expect(s.disableAutoMerge).toHaveBeenCalledWith("o", "r", 42);
    expect(s.manager.get("s1")?.enabled).toBe(false);
  });

  it.each([
    ["no status", undefined],
    ["the status of the merged pull request before it", summary({ prNumber: 41, prState: "merged" })],
  ])("while the new pull request still has %s", async (_what, status) => {
    const s = setup();
    await toggleAutoMerge(s.githubAuth, s.poller, "s1", true);
    s.box.status = status;
    await activatePendingAutoMergeForPr(s.githubAuth, s.poller, "s1", PR_URL, 42);
    expect(s.enableAutoMerge).toHaveBeenCalledTimes(1);

    await toggleAutoMerge(s.githubAuth, s.poller, "s1", false);
    expect(s.disableAutoMerge).toHaveBeenCalledWith("o", "r", 42);
    expect(s.manager.get("s1")?.enabled).toBe(false);
  });

  const lost = [
    ["did not answer", async () => { throw new Error("timeout"); }],
    ["answered with a gateway error", async () => ({ success: false, message: "504", unanswered: true })],
  ] as const;

  it.each(lost)("after GitHub %s when the method changed", async (_what, answer) => {
    const s = setup({ status: summary() });
    await toggleAutoMerge(s.githubAuth, s.poller, "s1", true);
    s.enableAutoMerge.mockImplementationOnce(answer);
    await updateMergeMethod(s.githubAuth, s.poller, "s1", "rebase");
    expect(s.manager.get("s1")?.managed).toBe(true);

    await toggleAutoMerge(s.githubAuth, s.poller, "s1", false);
    expect(s.disableAutoMerge).toHaveBeenCalledTimes(2);
  });

  it.each(lost)("after GitHub %s when a new pull request was armed", async (_what, answer) => {
    const s = setup();
    await toggleAutoMerge(s.githubAuth, s.poller, "s1", true);
    s.enableAutoMerge.mockImplementationOnce(answer);
    await activatePendingAutoMergeForPr(s.githubAuth, s.poller, "s1", PR_URL, 42);

    await toggleAutoMerge(s.githubAuth, s.poller, "s1", false);
    expect(s.disableAutoMerge).toHaveBeenCalledWith("o", "r", 42);
  });

  it("on the pull request that it was turned on for, when a poll never read GitHub and the card shows another one", async () => {
    const s = setup({ status: summary({ prNumber: 43 }) });
    s.manager.restore("s1", { prNumber: 42, mergeMethod: "squash" }, { evicted: false });
    await toggleAutoMerge(s.githubAuth, s.poller, "s1", false);
    expect(s.disableAutoMerge).toHaveBeenCalledWith("o", "r", 42);
  });

  it("but not the pull request before it, which GitHub can still show", async () => {
    const s = setup({ status: summary() });
    s.manager.restore("s1", { prNumber: 42, mergeMethod: "squash" }, { evicted: false });
    s.manager.syncNative("s1", { mergeMethod: "squash", pr: { owner: "o", repo: "r", number: 41 } });
    await toggleAutoMerge(s.githubAuth, s.poller, "s1", false);
    expect(s.disableAutoMerge).not.toHaveBeenCalled();
  });

  it("but not a pull request that refused it", async () => {
    const s = setup({ status: summary() });
    s.manager.syncNative("s1", undefined);
    s.enableAutoMerge.mockResolvedValueOnce({ success: false, message: "not allowed" });
    await toggleAutoMerge(s.githubAuth, s.poller, "s1", true);
    await toggleAutoMerge(s.githubAuth, s.poller, "s1", false);
    expect(s.disableAutoMerge).not.toHaveBeenCalled();
  });

  it("before the first poll after a restart, and records that it is off", async () => {
    const s = setup({ status: summary() });
    await toggleAutoMerge(s.githubAuth, s.poller, "s1", false);
    s.manager.syncNative("s1", { mergeMethod: "squash", pr: { owner: "o", repo: "r", number: 42 } });
    expect(s.manager.get("s1")?.enabled).toBe(false);
  });

  it("remembers a failed cancellation before the first poll through a later On and Off", async () => {
    const s = setup({ status: summary(), liveRunner: true });
    s.disableAutoMerge.mockRejectedValueOnce(new Error("timeout"));
    await toggleAutoMerge(s.githubAuth, s.poller, "s1", false);
    await toggleAutoMerge(s.githubAuth, s.poller, "s1", true);
    await toggleAutoMerge(s.githubAuth, s.poller, "s1", false);

    expect(s.disableAutoMerge).toHaveBeenCalledTimes(2);
    expect(s.disableAutoMerge).toHaveBeenLastCalledWith("o", "r", 42);
    expect(s.manager.get("s1")?.nativePr).toBeUndefined();
  });

  it("after the user turned it on in ShipIt before the first poll found it", async () => {
    const s = setup({ status: summary(), liveRunner: true });
    await toggleAutoMerge(s.githubAuth, s.poller, "s1", true);
    s.manager.syncNative("s1", { mergeMethod: "squash", pr: { owner: "o", repo: "r", number: 42 } });
    expect(s.manager.get("s1")?.managed).toBe(true);
    await toggleAutoMerge(s.githubAuth, s.poller, "s1", false);
    expect(s.disableAutoMerge).toHaveBeenCalledWith("o", "r", 42);
  });

  it.each([
    ["on and off", false],
    ["a merge method, on and off", true],
  ])("after %s in a live session, all before the first poll", async (_what, pickMethod) => {
    const s = setup({ status: summary(), liveRunner: true });
    if (pickMethod) await updateMergeMethod(s.githubAuth, s.poller, "s1", "rebase");
    await toggleAutoMerge(s.githubAuth, s.poller, "s1", true);
    await toggleAutoMerge(s.githubAuth, s.poller, "s1", false);
    expect(s.disableAutoMerge).toHaveBeenCalledWith("o", "r", 42);
  });

  it.each([true, false])("stays off during and after cancellation (GitHub agrees: %s)", async (success) => {
    const s = setup({ status: summary(), liveRunner: true });
    await toggleAutoMerge(s.githubAuth, s.poller, "s1", true);
    let during: AutoMergeState | undefined;
    s.disableAutoMerge.mockImplementationOnce(async () => {
      during = { ...s.manager.get("s1")! };
      return { success, message: "" };
    });
    const result = await toggleAutoMerge(s.githubAuth, s.poller, "s1", false);
    expect(during).toMatchObject({ enabled: false, managed: false });
    expect(result).toMatchObject({ enabled: false });
    expect("warning" in result).toBe(!success);
    expect(s.manager.get("s1")).toMatchObject({ enabled: false, managed: false });
  });

  it.each(lost)("never merges on green when GitHub %s during cancellation", async (_what, answer) => {
    const s = setup({ status: summary() });
    s.manager.syncNative("s1", undefined);
    s.enableAutoMerge.mockImplementationOnce(answer);
    await toggleAutoMerge(s.githubAuth, s.poller, "s1", true);
    expect(s.manager.get("s1")).toMatchObject({ enabled: true, managed: true });

    s.disableAutoMerge.mockImplementationOnce(answer);
    const result = await toggleAutoMerge(s.githubAuth, s.poller, "s1", false);
    expect(result).toMatchObject({ enabled: false, warning: expect.stringContaining("#42") });
    s.manager.syncNative("s1", { mergeMethod: "squash", pr: { owner: "o", repo: "r", number: 42 } });
    s.manager.syncNative("s1", undefined);
    await s.manager.handleManaged("s1", summary(), "o", "r");
    expect(s.manager.get("s1")).toMatchObject({ enabled: false, managed: false });
    expect(s.mergePullRequest).not.toHaveBeenCalled();
  });

  it("after GitHub failed while it was turned on before the first poll", async () => {
    const s = setup({ status: summary() });
    s.enableAutoMerge.mockResolvedValueOnce({ success: false, message: "Failed to fetch PR details" });
    await toggleAutoMerge(s.githubAuth, s.poller, "s1", true);
    await toggleAutoMerge(s.githubAuth, s.poller, "s1", false);
    expect(s.disableAutoMerge).toHaveBeenCalledWith("o", "r", 42);
  });

  it("also when the user picked a merge method before the first poll", async () => {
    const s = setup({ status: summary() });
    await updateMergeMethod(s.githubAuth, s.poller, "s1", "rebase");
    s.manager.syncNative("s1", { mergeMethod: "squash", pr: { owner: "o", repo: "r", number: 42 } });
    expect(s.manager.get("s1")).toMatchObject({ enabled: true, mergeMethod: "squash" });
  });

  it("but does not move auto-merge from one pull request to the next that ShipIt opens", async () => {
    const s = setup({ status: summary({ prNumber: 41 }), liveRunner: true });
    await toggleAutoMerge(s.githubAuth, s.poller, "s1", true);
    await activatePendingAutoMergeForPr(s.githubAuth, s.poller, "s1", PR_URL, 42);
    expect(s.manager.get("s1")?.enabled).toBe(false);
  });

  it("and keeps it on when ShipIt opens a pull request in another repository", async () => {
    const s = setup({ status: summary(), liveRunner: true });
    await toggleAutoMerge(s.githubAuth, s.poller, "s1", true);
    await activatePendingAutoMergeForPr(s.githubAuth, s.poller, "s1", "https://github.com/o/other/pull/17", 17);
    expect(s.manager.get("s1")).toMatchObject({ enabled: true, prNumber: 42 });
  });

  it("and ShipIt does not take over a merge that it only read from GitHub", async () => {
    const s = setup({ status: summary(), liveRunner: true });
    s.manager.syncNative("s1", { mergeMethod: "squash", pr: { owner: "o", repo: "r", number: 42 } });
    await activatePendingAutoMergeForPr(s.githubAuth, s.poller, "s1", PR_URL, 42);
    expect(s.manager.get("s1")?.managed).toBeFalsy();
  });

  it.each([false, true])("but leaves GitHub alone for a merge that only ShipIt holds (method picked first: %s)", async (pickMethod) => {
    const s = setup({ status: summary(), liveRunner: true });
    if (pickMethod) await updateMergeMethod(s.githubAuth, s.poller, "s1", "rebase");
    s.manager.syncNative("s1", undefined);
    await toggleAutoMerge(s.githubAuth, s.poller, "s1", true);
    await toggleAutoMerge(s.githubAuth, s.poller, "s1", false);
    expect(s.disableAutoMerge).not.toHaveBeenCalled();
  });
});

describe("updateMergeMethod — does not hand a managed PR to GitHub", () => {
  function authStub() {
    return {
      disableAutoMerge: vi.fn(async () => ({ success: true })),
      enableAutoMerge: vi.fn(async () => ({ success: true })),
    } as unknown as GitHubAuthManager & {
      disableAutoMerge: ReturnType<typeof vi.fn>;
      enableAutoMerge: ReturnType<typeof vi.fn>;
    };
  }

  it("touches GitHub not at all for a ShipIt-managed arming", async () => {
    const p = makePoller(summary(), { enabled: true, mergeMethod: "squash", managed: true, managedReason: "session-live" }, { liveRunner: true });
    const githubAuth = authStub();

    const result = await updateMergeMethod(githubAuth, p.poller, "s1", "rebase");

    expect(githubAuth.enableAutoMerge).not.toHaveBeenCalled();
    expect(githubAuth.disableAutoMerge).not.toHaveBeenCalled();
    expect(result).toEqual({ mergeMethod: "rebase" });
  });

  it("takes ownership instead of re-arming native when the session is now live", async () => {
    const p = makePoller(summary(), { enabled: true, mergeMethod: "squash" }, { liveRunner: true });
    const githubAuth = authStub();

    await updateMergeMethod(githubAuth, p.poller, "s1", "rebase");

    expect(githubAuth.disableAutoMerge).toHaveBeenCalledTimes(1);
    expect(githubAuth.enableAutoMerge).not.toHaveBeenCalled();
    expect(p.setAutoMergeManaged).toHaveBeenCalledWith("s1", true, { prNumber: 42, managedReason: "session-live" });
  });

  it("still re-points GitHub native for a quiet session", async () => {
    const p = makePoller(summary(), { enabled: true, mergeMethod: "squash" });
    const githubAuth = authStub();

    await updateMergeMethod(githubAuth, p.poller, "s1", "rebase");

    expect(githubAuth.disableAutoMerge).toHaveBeenCalledTimes(1);
    expect(githubAuth.enableAutoMerge).toHaveBeenCalledTimes(1);
  });
});

describe("a click on a card that the browser or the server does not have yet", () => {
  function click(status: PrStatusSummary, shownPr: number | undefined) {
    const manager = new AutoMergeManager({} as unknown as GitHubAuthManager, vi.fn());
    const poller = {
      getStatus: () => status,
      getAutoMergeState: (id: string) => manager.get(id),
      setAutoMergeEnabled: (id: string, enabled: boolean) => manager.setEnabled(id, enabled),
      hasLiveRunner: () => true,
    } as unknown as PrStatusPoller;
    return { manager, result: toggleAutoMerge({ authenticated: true } as GitHubAuthManager, poller, "s1", true, shownPr) };
  }

  it.each([
    ["a finished pull request that the browser shows as open", summary({ prState: "merged" }), 42],
    ["a pull request that another one replaced", summary({ prNumber: 43 }), 42],
  ])("is refused for %s", async (_what, status, shownPr) => {
    const { manager, result } = click(status, shownPr);
    await expect(result).rejects.toThrow("#42 is no longer this session's open pull request");
    expect(manager.get("s1")).toBeUndefined();
  });

  it.each([
    ["the card of a finished pull request", undefined],
    ["a new pull request that no poll has read", 43],
  ])("is for the next pull request on %s", async (_what, shownPr) => {
    const { manager, result } = click(summary({ prState: "merged" }), shownPr);
    await expect(result).resolves.toMatchObject({ enabled: true });
    expect(manager.isPending("s1")).toBe(true);
  });
});

describe("a repository that names a check command (docs/362-merge-check-command)", () => {
  const withCommand = (p: ReturnType<typeof makePoller>) => {
    p.poller.mergeCheck = { lookup: async () => ({ kind: "command", command: "npm run check" }) } as never;
    return p;
  };
  const github = () => ({
    authenticated: true,
    enableAutoMerge: vi.fn(async () => ({ success: true })),
    findPullRequest: vi.fn(async () => ({ number: 42 })),
    mergePullRequest: vi.fn(async () => ({ success: true, message: "merged" })),
    graphqlQuery: vi.fn(async () => ({ data: { repository: { pullRequest: {
      state: "OPEN", headRefOid: "a", reviewDecision: checked.review,
      commits: { nodes: [{ commit: { oid: checked.commit, statusCheckRollup: { state: checked.state } } }] },
    } } } })),
  });
  const checked = { commit: "a", state: "SUCCESS", review: null as string | null };
  const git = {
    dir: "/s1", getCurrentBranch: async () => "h", getRemotes: async () => [],
  } as unknown as GitManager;

  it("is never armed on GitHub, which cannot run the command", async () => {
    const p = withCommand(makePoller(summary()));
    const gh = github();
    expect(await toggleAutoMerge(gh as unknown as GitHubAuthManager, p.poller, "s1", true))
      .toMatchObject({ enabled: true, managed: true, managedReason: "merge-check" });
    expect(gh.enableAutoMerge).not.toHaveBeenCalled();
    expect(p.setAutoMergeManaged).toHaveBeenCalledWith("s1", true, { prNumber: 42, managedReason: "merge-check" });
  });

  it("makes the merge button wait for the command", async () => {
    const gh = github();
    const mergeCheck = { lookup: vi.fn(), guard: vi.fn(async () => ({ gate: "running", command: "npm run check" })) } as never;
    expect(await mergePullRequest(git, gh as unknown as GitHubAuthManager, "squash", "https://github.com/o/r", { sessionId: "s1", mergeCheck }))
      .toMatchObject({ success: true, autoMergeEnabled: true, managed: true, managedReason: "merge-check", checkCommand: "npm run check" });
    expect(gh.mergePullRequest).not.toHaveBeenCalled();
  });

  it("merges the commit of a failed check when the user says so, without running it again", async () => {
    const gh = github();
    const guard = vi.fn();
    const res = await mergePullRequest(git, gh as unknown as GitHubAuthManager, "squash", "https://github.com/o/r", {
      sessionId: "s1", mergeCheck: { lookup: vi.fn(), guard } as never, despiteCheckOf: { prNumber: 42, headSha: "a" },
    });
    expect(res.success).toBe(true);
    expect(guard).not.toHaveBeenCalled();
    expect(gh.mergePullRequest).toHaveBeenCalledWith("o", "r", 42, "squash", "a", expect.any(Function));
  });

  it("neither merges nor arms auto-merge for a session that became busy just before the merge went out", async () => {
    const gh = {
      ...github(),
      mergePullRequest: vi.fn(async (...args: unknown[]) => ({ success: false, message: (args[5] as () => string | null)() })),
      getCheckStatus: vi.fn(async () => ({ state: "pending" })),
    };
    const res = await mergePullRequest(git, gh as unknown as GitHubAuthManager, "squash", "https://github.com/o/r", {
      sessionId: "s1", mergeCheck: noCheckCommand, blockedBy: () => "busy",
    });
    expect(res).toEqual({ success: false, message: "busy" });
    expect(gh.enableAutoMerge).not.toHaveBeenCalled();
  });

  it.each([
    ["GitHub's checks failed", { commit: "a", state: "FAILURE" }],
    ["GitHub's checks are those of an earlier commit", { commit: "older", state: "SUCCESS" }],
    ["a reviewer asked for changes", { review: "CHANGES_REQUESTED" }],
  ])("does not pass over anything else: %s", async (_name, ci) => {
    Object.assign(checked, ci);
    const gh = github();
    const res = await mergePullRequest(git, gh as unknown as GitHubAuthManager, "squash", "https://github.com/o/r", {
      sessionId: "s1", mergeCheck: { lookup: vi.fn(), guard: vi.fn() } as never, despiteCheckOf: { prNumber: 42, headSha: "a" },
    });
    Object.assign(checked, { commit: "a", state: "SUCCESS", review: null });
    expect(res.success).toBe(false);
    expect(gh.mergePullRequest).not.toHaveBeenCalled();
  });

  it("does not take the failure of one pull request for a later one with the same commit", async () => {
    const gh = github();
    const res = await mergePullRequest(git, gh as unknown as GitHubAuthManager, "squash", "https://github.com/o/r", {
      sessionId: "s1", mergeCheck: { lookup: vi.fn(), guard: vi.fn() } as never, despiteCheckOf: { prNumber: 41, headSha: "a" },
    });
    expect(res.success).toBe(false);
    expect(gh.mergePullRequest).not.toHaveBeenCalled();
  });
});
