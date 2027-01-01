import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

vi.mock("../session-worker-uid.js", async (importOriginal) => ({
  ...await importOriginal<Record<string, unknown>>(),
  handWorkspaceBackToWorker: vi.fn(),
}));
import { DatabaseManager } from "../../shared/database.js";
import { SessionManager } from "../sessions.js";
import { ChatHistoryManager } from "../chat-history.js";
import { AgentMergeClaimStore } from "../agent-merge-claims.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runOneRequest, runAgentMergeRequests, type AgentMergeExecutorDeps } from "./agent-merge-executor.js";
import { noCheckCommand } from "../pr-poller-test-helpers.js";
import { reconcileAgentMergeClaims, settleAgentMerge } from "./agent-merge-settlement.js";
import type { MergeObservation } from "./merge-gate.js";
import type { GitHubAuthManager } from "../github-auth.js";
import type { PrStatusPoller } from "../pr-status-poller.js";
import { SessionRunner, resetRunnerTurnState, type SessionRunnerRegistry } from "../session-runner.js";
import { finalizeTurnRows, persistTurnInProgress } from "../chat-card-persistence.js";
import { unprobedAfterRestart } from "../restart-turn-reattach.js";
import type { MergeAttempt } from "../github-auth-prs.js";
import type { TerminalPrFacts } from "../github-auth-prs.js";
import type { GitManager } from "../../shared/git.js";
import { applyPreTurnReset, type PreTurnResetRunner } from "../pre-turn-reset-hook.js";

const SESSION = "s1";
const REMOTE = "https://github.com/acme/shipit.git";
const REPO_ID = "github:acme/shipit";
const HEAD = "sha-head";

let dbManager: DatabaseManager;
let sessions: SessionManager;
let chatHistoryManager: ChatHistoryManager;
let claims: AgentMergeClaimStore;

function observation(over: Partial<Extract<MergeObservation, { kind: "read" }>> = {}): MergeObservation {
  return {
    kind: "read",
    prState: "OPEN",
    isDraft: false,
    reviewDecision: null,
    headRefOid: HEAD,
    rollupCommitOid: HEAD,
    rollupState: "SUCCESS",
    ...over,
  };
}

function github(opts: {
  read?: Extract<MergeObservation, { kind: "read" }> | null;
  attempt?: MergeAttempt;
  onRead?: () => void;
  onMerge?: () => void;
} = {}) {
  const read = opts.read === undefined ? observation() : opts.read;
  const merges: { method: string; sha: string | undefined }[] = [];
  return {
    merges,
    graphqlQuery: vi.fn(async () => {
      opts.onRead?.();
      if (read?.kind !== "read") return null;
      return {
        data: {
          repository: {
            pullRequest: {
              state: read.prState,
              isDraft: read.isDraft,
              reviewDecision: read.reviewDecision,
              headRefOid: read.headRefOid,
              commits: {
                nodes: [{
                  commit: {
                    oid: read.rollupCommitOid,
                    statusCheckRollup: read.rollupState === null ? null : { state: read.rollupState },
                  },
                }],
              },
            },
          },
        },
      };
    }),
    mergePullRequestAttempt: vi.fn(
      async (
        _o: string, _r: string, _n: number, method: string, sha?: string,
        beforeSend?: () => string | null,
      ) => {
        // Simulate the wrapper's GET before its final permission check and PUT.
        opts.onMerge?.();
        const refusal = beforeSend?.();
        if (refusal) return { outcome: "refused", message: refusal } as MergeAttempt;
        merges.push({ method, sha });
        return opts.attempt ?? { outcome: "merged", message: "Merged" } as MergeAttempt;
      },
    ),
  } as unknown as GitHubAuthManager & { merges: { method: string; sha: string | undefined }[] };
}

function facts(over: Partial<TerminalPrFacts> = {}): TerminalPrFacts {
  return {
    url: "https://github.com/acme/shipit/pull/7",
    number: 7,
    base: "main",
    title: "A pull request",
    body: "",
    state: "closed",
    merged_at: "2026-09-04T12:00:00Z",
    merge_commit_sha: "merge-sha",
    head_sha: HEAD,
    head_ref: "shipit/feature",
    additions: 1,
    deletions: 0,
    ...over,
  };
}

function poller(opts: { grace?: boolean } = {}) {
  return {
    promoteMergedPrByNumber: vi.fn(async (args: { guard?: (pr: TerminalPrFacts) => boolean }) => {
      const pr = facts();
      if (args.guard && !args.guard(pr)) return { pr, promoted: false };
      return { pr, promoted: true };
    }),
    readPrByNumber: vi.fn(async () => facts()),
    awaitCiGraceDecision: vi.fn(async () => opts.grace === true),
    awaitMergeHandling: vi.fn(async () => {}),
  } as unknown as PrStatusPoller;
}

const BRANCH = "shipit/feature";
const BASE_TIP = "sha-base-tip";

// Records the merge on the session the way the real poller's promotion does.
function recordingPoller() {
  const p = poller();
  (p.promoteMergedPrByNumber as unknown as { mockImplementation: (f: () => Promise<unknown>) => void })
    .mockImplementation(async () => {
      sessions.setBranch(SESSION, BRANCH);
      sessions.markMerged(SESSION);
      sessions.setMergedHeadSha(SESSION, HEAD);
      sessions.setPrStatus(SESSION, {
        sessionId: SESSION, prNumber: 7, prUrl: "https://github.com/acme/shipit/pull/7",
        prTitle: "A pull request", prBody: "", prState: "merged", baseBranch: "main", headBranch: BRANCH,
        insertions: 1, deletions: 0, checks: { state: "none", total: 0, passed: 0, failed: 0, pending: 0 },
        mergeable: "unknown", reviewDecision: "none", autoMergeEnabled: false,
      });
      return { pr: facts(), promoted: true };
    });
  return p;
}

function fakeRunner(over: Partial<{ running: boolean; agentBusy: boolean; queueLength: number }> = {}) {
  const busy = over.agentBusy ?? false;
  const runner = {
    running: false,
    // Match production: a lease makes the runner busy.
    get agentBusy(): boolean { return busy || runner.leaseDepth > 0; },
    sessionHold: null as { release(): void } | null,
    queueLength: 0,
    mergeHold: false,
    canRunDispatchedTurn: true,
    leaseDepth: 0,
    dispatched: [] as unknown[],
    dequeue: () => {
      runner.queueLength -= 1;
      return { text: "queued while merging", execution: "dispatched" as const };
    },
    // The release reads the head before claiming it, and the gate reads the resident agent.
    get messageQueue(): { text: string; execution: "dispatched" }[] {
      return Array.from(
        { length: runner.queueLength as number },
        () => ({ text: "queued while merging", execution: "dispatched" as const }),
      );
    },
    getAgent: () => null,
    backgroundWorkDescriptions: [] as string[],
    getQueueSnapshot: () => [],
    emitted: [] as { type?: string; message?: string }[],
    emitMessage: (m: unknown) => { runner.emitted.push(m as { type?: string; message?: string }); },
    dispatch: (o: unknown) => { runner.dispatched.push(o); },
    mergeLease: undefined as number | undefined,
    beginPostTurnWork: () => { runner.leaseDepth += 1; return runner.leaseDepth; },
    endPostTurnWork: () => { runner.leaseDepth -= 1; },
    // Preserve the agentBusy getter.
    ...(({ agentBusy: _drop, ...rest }) => rest)({ agentBusy: false, ...over }),
  };
  return runner;
}

const realRunner = () =>
  new SessionRunner({ sessionId: SESSION, sessionDir: "/tmp/s1", defaultAgentId: "claude" });

function registry(runner: object | null) {
  return { get: () => runner ?? undefined } as unknown as SessionRunnerRegistry;
}

function deps(over: Partial<AgentMergeExecutorDeps> = {}): AgentMergeExecutorDeps {
  return {
    claims,
    sessionManager: sessions,
    chatHistoryManager,
    repoStore: { allowsAgentMerge: () => true },
    githubAuthManager: over.githubAuthManager ?? github(),
    prStatusPoller: poller(),
    mergeCheck: noCheckCommand,
    ...over,
  } as AgentMergeExecutorDeps;
}

function armed(over: { expectedSha?: string; method?: "merge" | "squash" | "rebase" } = {}) {
  claims.arm({
    sessionId: SESSION,
    repoId: REPO_ID,
    prNumber: 7,
    expectedSha: over.expectedSha ?? HEAD,
    method: over.method ?? "squash",
  });
  return claims.get(SESSION)!;
}

function notices(): string[] {
  return chatHistoryManager.load(SESSION)
    .map((m) => (m as { text?: string }).text ?? "")
    .filter((t) => t.length > 0);
}

beforeEach(() => {
  dbManager = new DatabaseManager(":memory:");
  sessions = new SessionManager(dbManager);
  chatHistoryManager = new ChatHistoryManager(dbManager);
  claims = new AgentMergeClaimStore(dbManager);
  sessions.track(SESSION, "A session");
  sessions.setRemoteUrl(SESSION, REMOTE);
  sessions.recordPrProvenance(SESSION, 7, REPO_ID);
});

afterEach(() => {
  dbManager.close();
});

describe("runOneRequest — merging", () => {
  it("merges the armed commit, with the method the request recorded", async () => {
    const gh = github();
    const out = await runOneRequest(deps({ githubAuthManager: gh }), armed({ method: "rebase" }));

    expect(out).toEqual({ result: "merged" });
    expect(gh.merges).toEqual([{ method: "rebase", sha: HEAD }]);
    expect(claims.get(SESSION)).toBeNull();
    expect(notices().join(" ")).toContain("Merged pull request #7");
  });

  it("waits while the checks are running, and writes nothing", async () => {
    const gh = github({ read: { ...observation({ rollupState: "PENDING" }), kind: "read" } as never });
    const out = await runOneRequest(deps({ githubAuthManager: gh }), armed());

    expect(out).toMatchObject({ result: "waiting" });
    expect(gh.merges).toEqual([]);
    expect(claims.get(SESSION)).toMatchObject({ state: "pending" });
    expect(notices()).toEqual([]);
  });

  it("waits out the zero-check grace, then merges when it expires", async () => {
    const none = { ...observation({ rollupState: null }) } as Extract<MergeObservation, { kind: "read" }>;
    const waiting = await runOneRequest(
      deps({ githubAuthManager: github({ read: none }), prStatusPoller: poller({ grace: true }) }),
      armed(),
    );
    expect(waiting).toMatchObject({ result: "waiting" });

    const gh = github({ read: none });
    const out = await runOneRequest(
      deps({ githubAuthManager: gh, prStatusPoller: poller({ grace: false }) }),
      armed(),
    );
    expect(out).toEqual({ result: "merged" });
    expect(gh.merges).toHaveLength(1);
  });

  it("waits, rather than acting, when GitHub cannot be read", async () => {
    const gh = github({ read: null });
    const out = await runOneRequest(deps({ githubAuthManager: gh }), armed());

    expect(out).toMatchObject({ result: "waiting" });
    expect(claims.get(SESSION)).toMatchObject({ state: "pending" });
    expect(notices()).toEqual([]);
  });
});

describe("runOneRequest — ending the request", () => {
  it("cancels when the branch has moved past the armed commit (req 3)", async () => {
    const gh = github({ read: observation({ headRefOid: "sha-newer", rollupCommitOid: "sha-newer" }) as never });
    const out = await runOneRequest(deps({ githubAuthManager: gh }), armed());

    expect(out.result).toBe("ended");
    expect(gh.merges).toEqual([]);
    expect(claims.get(SESSION)).toBeNull();
    expect(notices().join(" ")).toContain("the branch has moved past");
  });

  it("shows the cancellation to whoever is watching, not only to history", async () => {
    const runner = fakeRunner();
    const gh = github({ read: observation({ headRefOid: "sha-newer", rollupCommitOid: "sha-newer" }) as never });
    await runOneRequest(
      deps({ githubAuthManager: gh, runnerRegistry: registry(runner) }),
      armed(),
    );

    const notice = runner.emitted.find((m) => m.type === "system_notice");
    expect(notice?.message).toContain("the branch has moved past");
    expect(notices()).toHaveLength(1);
  });

  it.each([
    ["a draft", observation({ isDraft: true }), "draft"],
    ["failing checks", observation({ rollupState: "FAILURE" }), "checks failed"],
    ["a required review", observation({ reviewDecision: "REVIEW_REQUIRED" }), "needs review"],
    ["a closed pull request", observation({ prState: "CLOSED" }), "closed"],
    ["a rollup ShipIt does not know", observation({ rollupState: "WEIRD" }), "does not read as passing"],
  ])("ends the request for %s, saying why", async (_name, read, expected) => {
    const gh = github({ read: read as never });
    const out = await runOneRequest(deps({ githubAuthManager: gh }), armed());

    expect(out.result).toBe("ended");
    expect(gh.merges).toEqual([]);
    expect(claims.get(SESSION)).toBeNull();
    expect(notices().join(" ")).toContain(expected);
  });

  it("does not write session state when a turn starts during the recovery read", async () => {
    const runner = fakeRunner();
    const p = poller();
    (p.promoteMergedPrByNumber as unknown as { mockImplementation: (f: (a: { guard?: (pr: TerminalPrFacts) => boolean }) => Promise<unknown>) => void })
      .mockImplementation(async (args) => {
        runner.running = true;
        const pr = facts();
        if (args.guard && !args.guard(pr)) return { pr, promoted: false };
        return { pr, promoted: true };
      });

    const out = await runOneRequest(
      deps({
        githubAuthManager: github({ read: observation({ prState: "MERGED" }) as never }),
        prStatusPoller: p,
        runnerRegistry: registry(runner),
      }),
      armed(),
    );

    expect(out).toMatchObject({ result: "waiting" });
    expect(claims.get(SESSION)).not.toBeNull();
  });

  it("settles a pull request somebody else merged at the armed commit", async () => {
    const gh = github({ read: observation({ prState: "MERGED" }) as never });
    const out = await runOneRequest(deps({ githubAuthManager: gh }), armed());

    expect(out).toEqual({ result: "merged" });
    expect(gh.merges).toEqual([]);
    expect(claims.get(SESSION)).toBeNull();
    expect(notices().join(" ")).toContain("is now merged");
  });

  it("leaves an already-merged request pending while another settler holds the session", async () => {
    const p = poller();
    const gh = github({ read: observation({ prState: "MERGED" }) as never });
    claims.beginSettlement(SESSION);
    const out = await runOneRequest(deps({ githubAuthManager: gh, prStatusPoller: p }), armed());

    expect(out).toMatchObject({ result: "waiting" });
    expect(claims.get(SESSION)).toMatchObject({ state: "pending" });
    expect(p.promoteMergedPrByNumber).not.toHaveBeenCalled();

    claims.endSettlement(SESSION);
    expect(await runOneRequest(deps({ githubAuthManager: gh, prStatusPoller: p }), armed()))
      .toEqual({ result: "merged" });
  });

  it("keeps a witnessed merge as settling when another settler holds the session", async () => {
    const gh = github({ onMerge: () => { claims.beginSettlement(SESSION); } });
    const out = await runOneRequest(deps({ githubAuthManager: gh }), armed());

    expect(out).toMatchObject({ result: "waiting" });
    expect(claims.get(SESSION)).toMatchObject({ state: "settling" });
  });

  it("does not retry an attempt whose outcome was never learned", async () => {
    const gh = github({ attempt: { outcome: "indeterminate", message: "socket hang up" } as MergeAttempt });
    const out = await runOneRequest(deps({ githubAuthManager: gh }), armed());

    expect(out.result).toBe("ended");
    expect(claims.get(SESSION)).toMatchObject({ state: "merging" });
    expect(notices().join(" ")).toContain("could not tell whether");
  });

  it("ends the request when GitHub refuses the merge, and says what it said", async () => {
    const gh = github({ attempt: { outcome: "refused", message: "Pull Request is not mergeable" } as MergeAttempt });
    const out = await runOneRequest(deps({ githubAuthManager: gh }), armed());

    expect(out.result).toBe("ended");
    expect(claims.get(SESSION)).toBeNull();
    expect(notices().join(" ")).toContain("Pull Request is not mergeable");
  });
});

describe("runOneRequest — a required check GitHub still expects (req 1)", () => {
  const EXPECTED = 'Required status check "ci" is expected.';
  const notYet = () => github({ attempt: { outcome: "refused", message: EXPECTED } as MergeAttempt });

  it("goes back to waiting, and merges on a later pass", async () => {
    const runner = fakeRunner();
    const out = await runOneRequest(
      deps({ githubAuthManager: notYet(), runnerRegistry: registry(runner) }),
      armed(),
    );

    expect(out).toMatchObject({ result: "waiting" });
    expect(claims.get(SESSION)).toMatchObject({ state: "pending", expectedSha: HEAD });
    expect(notices()).toEqual([]);
    expect(runner.mergeHold).toBe(false);
    expect(runner.leaseDepth).toBe(0);
    expect(claims.isMergeInFlight(SESSION)).toBe(false);

    const gh = github();
    const later = await runOneRequest(
      deps({ githubAuthManager: gh, runnerRegistry: registry(runner) }),
      claims.get(SESSION)!,
    );
    expect(later).toEqual({ result: "merged" });
    expect(gh.merges).toEqual([{ method: "squash", sha: HEAD }]);
  });

  it("still ends the request when GitHub says the required check failed", async () => {
    const gh = github({
      attempt: { outcome: "refused", message: 'Required status check "ci" is failing.' } as MergeAttempt,
    });
    const out = await runOneRequest(deps({ githubAuthManager: gh }), armed());

    expect(out.result).toBe("ended");
    expect(claims.get(SESSION)).toBeNull();
    expect(notices().join(" ")).toContain("is failing");
  });

  it("does not wait on when the permission was withdrawn while GitHub was answering", async () => {
    const gh = notYet();
    (gh.mergePullRequestAttempt as unknown as { mockImplementation: (f: () => Promise<MergeAttempt>) => void })
      .mockImplementation(async () => {
        claims.cancelPending((c) => c.repoId === REPO_ID);
        return { outcome: "refused", message: EXPECTED };
      });

    const out = await runOneRequest(deps({ githubAuthManager: gh }), armed());

    expect(out.result).toBe("ended");
    expect(claims.get(SESSION)).toBeNull();
  });

  it("says once that GitHub keeps refusing, and keeps waiting", async () => {
    const d = deps({ githubAuthManager: notYet() });
    armed();
    for (let i = 0; i < 20; i++) {
      expect(await runOneRequest(d, claims.get(SESSION)!)).toMatchObject({ result: "waiting" });
    }

    const said = notices().filter((t) => t.includes("still refuses"));
    expect(said).toHaveLength(1);
    expect(said[0]).toContain(EXPECTED);
    expect(claims.get(SESSION)).toMatchObject({ state: "pending" });
  });

  it("counts again for a request armed again at the same commit", async () => {
    // Both rows get the same creation time.
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const d = deps({ githubAuthManager: notYet() });
      armed();
      for (let i = 0; i < 20; i++) await runOneRequest(d, claims.get(SESSION)!);
      claims.cancelPending((c) => c.repoId === REPO_ID);
      armed();
      for (let i = 0; i < 20; i++) await runOneRequest(d, claims.get(SESSION)!);

      expect(notices().filter((t) => t.includes("still refuses"))).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("an attempt that can never resolve says so", () => {
  it("reports a stuck attempt once, and keeps the row", async () => {
    armed();
    claims.beginMerging(claims.get(SESSION)!);
    const dead = {
      promoteMergedPrByNumber: vi.fn(async () => null),
      readPrByNumber: vi.fn(async () => null),
      awaitCiGraceDecision: vi.fn(async () => false),
    } as unknown as PrStatusPoller;

    const d = deps({ prStatusPoller: dead });
    for (let i = 0; i < 20; i++) await runAgentMergeRequests(d);

    const said = notices().filter((t) => t.includes("still cannot tell"));
    expect(said).toHaveLength(1);
    expect(claims.get(SESSION)).toMatchObject({ state: "merging" });
  });
});

describe("the repository's check command (docs/362-merge-check-command)", () => {
  const gate = (answer: object, untold: object | null = null) =>
    ({ guard: vi.fn(async () => answer), takeFailure: () => untold, leaveEndedRequests: vi.fn() }) as never;

  it("keeps the request, and sends no merge, while the command runs", async () => {
    const gh = github();
    const mergeCheck = gate({ gate: "running", command: "npm run check", done: Promise.resolve() });
    expect(await runOneRequest(deps({ githubAuthManager: gh, mergeCheck }), armed()))
      .toEqual({ result: "waiting", reason: "the check command is running" });
    expect(gh.merges).toEqual([]);
    expect(claims.get(SESSION)).toMatchObject({ state: "pending" });
  });

  it("ends the request with the end of the output when the command fails", async () => {
    const gh = github();
    const mergeCheck = gate({ gate: "failed", prNumber: 7, headSha: HEAD, summary: "The command failed (exit code 1).", agentNote: "", output: "2 tests failed" });
    expect((await runOneRequest(deps({ githubAuthManager: gh, mergeCheck }), armed())).result).toBe("ended");
    expect(gh.merges).toEqual([]);
    expect(claims.get(SESSION)).toBeNull();
    expect(notices().join(" ")).toContain("2 tests failed");
  });

  it("ends the request with the failure also while the session is busy", async () => {
    const mergeCheck = gate({}, { prNumber: 7, headSha: HEAD, summary: "It failed.", agentNote: "", output: "2 tests failed" });
    const runner = fakeRunner({ agentBusy: true });
    expect((await runOneRequest(deps({ mergeCheck, runnerRegistry: registry(runner) }), armed())).result).toBe("ended");
    expect(notices().join(" ")).toContain("2 tests failed");
  });

  it("ends a request whose check command cannot be read, and not at the first failure", async () => {
    const mergeCheck = gate({ gate: "unreadable", message: "no answer" });
    const claim = armed();
    const results: string[] = [];
    for (let i = 0; i < 15; i++) results.push((await runOneRequest(deps({ mergeCheck }), claim)).result);
    expect(results).toEqual([...Array<string>(14).fill("waiting"), "ended"]);
  });

  it("does not run the command before the checks on GitHub have passed, and lets go of ended requests", async () => {
    const mergeCheck = gate({ gate: "running" }) as unknown as { guard: ReturnType<typeof vi.fn>; leaveEndedRequests: ReturnType<typeof vi.fn> };
    const gh = github({ read: observation({ rollupState: "PENDING" }) as never });
    armed();
    await runAgentMergeRequests(deps({ githubAuthManager: gh, mergeCheck: mergeCheck as never }));
    expect(mergeCheck.guard).not.toHaveBeenCalled();
    expect(mergeCheck.leaveEndedRequests).toHaveBeenCalledWith(new Set([SESSION]));
  });
});

describe("a request survives a restart (req 5)", () => {
  it("is carried out from the database alone, with no viewer and no runner", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-merge-restart-"));
    const file = path.join(dir, "shipit.db");
    try {
      const first = new DatabaseManager(file);
      const firstSessions = new SessionManager(first);
      firstSessions.track(SESSION, "A session");
      firstSessions.setRemoteUrl(SESSION, REMOTE);
      firstSessions.recordPrProvenance(SESSION, 7, REPO_ID);
      new AgentMergeClaimStore(first).arm({
        sessionId: SESSION, repoId: REPO_ID, prNumber: 7, expectedSha: HEAD, method: "squash",
      });
      first.close();

      const second = new DatabaseManager(file);
      try {
        const store = new AgentMergeClaimStore(second);
        const gh = github();
        await runAgentMergeRequests({
          claims: store,
          sessionManager: new SessionManager(second),
          chatHistoryManager: new ChatHistoryManager(second),
          repoStore: { allowsAgentMerge: () => true },
          githubAuthManager: gh,
          prStatusPoller: poller(),
          mergeCheck: noCheckCommand,
        });
        expect(gh.merges).toEqual([{ method: "squash", sha: HEAD }]);
        expect(store.get(SESSION)).toBeNull();
      } finally {
        second.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("runOneRequest — the checks must be this commit's (req 1)", () => {
  it("waits when the rollup still describes an earlier commit, however green it is", async () => {
    const gh = github({
      read: observation({ rollupCommitOid: "sha-older", rollupState: "SUCCESS" }) as never,
    });
    const out = await runOneRequest(deps({ githubAuthManager: gh }), armed());

    expect(out).toMatchObject({ result: "waiting" });
    expect(gh.merges).toEqual([]);
    expect(claims.get(SESSION)).toMatchObject({ state: "pending" });
  });
});

describe("runOneRequest — the request names its own repository (req 2)", () => {
  it("does not merge the armed repository under a repointed session's grant", async () => {
    const gh = github();
    armed();
    sessions.setRemoteUrl(SESSION, "https://github.com/acme/other.git");

    const out = await runOneRequest(deps({ githubAuthManager: gh }), claims.get(SESSION)!);

    expect(out.result).toBe("ended");
    expect(gh.merges).toEqual([]);
    expect(gh.graphqlQuery).not.toHaveBeenCalled();
    expect(claims.get(SESSION)).toBeNull();
    expect(notices().join(" ")).toContain("no longer the pull request ShipIt opened");
  });
});

describe("runOneRequest — an unreadable pull request cannot wait for ever (req 1)", () => {
  it("ends the request after a long run of unreadable answers, and says so", async () => {
    const claim = armed();
    const gh = github({ read: null });
    let last = await runOneRequest(deps({ githubAuthManager: gh }), claim);
    for (let i = 0; i < 20 && last.result === "waiting"; i++) {
      last = await runOneRequest(deps({ githubAuthManager: gh }), claim);
    }
    expect(last.result).toBe("ended");
    expect(claims.get(SESSION)).toBeNull();
    expect(notices().join(" ")).toContain("could not read it");
  });

  it("counts CONSECUTIVE failures — one good answer clears the run", async () => {
    const claim = armed();
    for (let i = 0; i < 20; i++) {
      await runOneRequest(deps({ githubAuthManager: github({ read: null }) }), claim);
      await runOneRequest(
        deps({ githubAuthManager: github({ read: observation({ rollupState: "PENDING" }) as never }) }),
        claim,
      );
    }
    expect(claims.get(SESSION)).toMatchObject({ state: "pending" });
  });
});

describe("runOneRequest — the permission (req 4)", () => {
  it("does not merge a request the user cancelled mid-flight, even if re-granted", async () => {
    const gh = github({
      onMerge: () => {
        claims.cancelPending((c) => c.repoId === REPO_ID);
      },
    });

    const out = await runOneRequest(deps({ githubAuthManager: gh }), armed());

    expect(out.result).toBe("ended");
    expect(gh.merges).toEqual([]);
    expect(notices().join(" ")).toContain("was withdrawn");
  });


  it("re-reads the grant in the instant before the merge call", async () => {
    let granted = true;
    const gh = github({ onRead: () => { granted = false; } });

    const out = await runOneRequest(
      deps({ githubAuthManager: gh, repoStore: { allowsAgentMerge: () => granted } }),
      armed(),
    );

    expect(out.result).toBe("ended");
    expect(gh.merges).toEqual([]);
    expect(claims.get(SESSION)).toBeNull();
    expect(notices().join(" ")).toContain("was withdrawn");
  });

  it("does not send the merge when the session loses the pull request during the checks read", async () => {
    const gh = github({ onRead: () => {
      dbManager.db.prepare("UPDATE sessions SET pr_number = NULL, pr_repo_id = NULL WHERE id = ?").run(SESSION);
    } });
    const out = await runOneRequest(deps({ githubAuthManager: gh }), armed());
    expect(out.result).toBe("ended");
    expect(gh.merges).toEqual([]);
  });

  it("does not send the merge when the grant goes during the wrapper's own read", async () => {
    let granted = true;
    const gh = github({ onMerge: () => { granted = false; } });

    const out = await runOneRequest(
      deps({ githubAuthManager: gh, repoStore: { allowsAgentMerge: () => granted } }),
      armed(),
    );

    expect(out.result).toBe("ended");
    expect(gh.mergePullRequestAttempt).toHaveBeenCalled();
    expect(gh.merges).toEqual([]);
  });

  it("does not merge under a permission that was withdrawn after arming", async () => {
    const gh = github();
    const out = await runOneRequest(
      deps({ githubAuthManager: gh, repoStore: { allowsAgentMerge: () => false } }),
      armed(),
    );

    expect(out.result).toBe("ended");
    expect(gh.merges).toEqual([]);
    expect(claims.get(SESSION)).toBeNull();
    expect(notices().join(" ")).toContain("was withdrawn");
  });
});

describe("runOneRequest — a request held by a session that is not idle says so (req 8)", () => {
  const clock = Date.UTC(2026, 9, 10, 9, 41);

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"], now: clock });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const after = (minutes: number) => { vi.setSystemTime(clock + minutes * 60_000); };

  it("names the background command that holds the merge, once, and merges when it ends", async () => {
    const real = realRunner();
    try {
      real.isStreamingActive = true;
      real.setBackgroundTasks([{ id: "bash-1", description: "sleep 1200; gh pr view 7" }]);
      const gh = github();
      const d = deps({ githubAuthManager: gh, runnerRegistry: registry(real) });
      const claim = armed();

      expect(await runOneRequest(d, claim)).toMatchObject({ result: "waiting" });
      expect(notices()).toEqual([]);

      after(3);
      expect(await runOneRequest(d, claim)).toMatchObject({ result: "waiting" });
      after(19);
      expect(await runOneRequest(d, claim)).toMatchObject({ result: "waiting" });

      const said = notices();
      expect(said).toHaveLength(1);
      expect(said[0]).toContain("only while this session is idle");
      expect(said[0]).toContain("sleep 1200; gh pr view 7");
      expect(gh.merges).toEqual([]);
      expect(claims.get(SESSION)).toMatchObject({ state: "pending" });

      real.clearBackgroundTasks();
      expect(await runOneRequest(d, claim)).toEqual({ result: "merged" });
    } finally {
      real.dispose({ force: true });
    }
  });

  it("does not announce the commit and push that follow every turn", async () => {
    const runner = fakeRunner({ agentBusy: true });
    const d = deps({ runnerRegistry: registry(runner) });
    const claim = armed();

    await runOneRequest(d, claim);
    after(1);
    await runOneRequest(d, claim);

    expect(notices()).toEqual([]);
  });

  it("counts from the end of the turn, and shows the notice to whoever is watching", async () => {
    const runner = fakeRunner({ running: true });
    const d = deps({ runnerRegistry: registry(runner) });
    const claim = armed();

    await runOneRequest(d, claim);
    after(9);
    await runOneRequest(d, claim);
    expect(notices()).toEqual([]);

    runner.running = false;
    runner.beginPostTurnWork();
    await runOneRequest(d, claim);
    expect(notices()).toEqual([]);

    after(12);
    await runOneRequest(d, claim);
    expect(notices()).toHaveLength(1);
    expect(notices()[0]).toContain("ShipIt still has work in progress on this session");
    expect(runner.emitted.filter((m) => m.type === "system_notice")).toHaveLength(1);
  });

  describe("while a turn runs", () => {
    let real: SessionRunner;
    let emitted: { type?: string; id?: string }[];

    beforeEach(() => {
      real = realRunner();
      resetRunnerTurnState(real);
      real.running = true;
      real.chatMessageGroups = [{ text: "Asked ShipIt to merge.", toolUse: [] }];
      emitted = [];
      real.on("message", (m: { type?: string; id?: string }) => { emitted.push(m); });
    });

    afterEach(() => {
      real.dispose({ force: true });
    });

    const noticeRows = () => chatHistoryManager.load(SESSION).filter((m) => m.notice);

    it("says once that the turn holds the merge, at its place in the turn", async () => {
      const d = deps({ runnerRegistry: registry(real) });
      const claim = armed();

      await runOneRequest(d, claim);
      after(9);
      await runOneRequest(d, claim);
      expect(noticeRows()).toEqual([]);

      after(11);
      await runOneRequest(d, claim);
      after(40);
      await runOneRequest(d, claim);

      const rows = chatHistoryManager.load(SESSION);
      expect(rows.map((m) => m.notice === true)).toEqual([false, true]);
      expect(rows[1]).toMatchObject({ inProgress: true });
      expect(rows[1].text).toContain("only while this session is idle, and a turn is running");
      const shown = emitted.filter((m) => m.type === "system_notice");
      expect(shown.map((m) => m.id)).toEqual([rows[1].noticeId]);
    });

    it("is in history once after the turn ends, and the hold that follows adds no second notice", async () => {
      const d = deps({ runnerRegistry: registry(real) });
      const claim = armed();
      await runOneRequest(d, claim);
      after(11);
      await runOneRequest(d, claim);
      expect(noticeRows()).toHaveLength(1);

      real.chatMessageGroups = [...real.chatMessageGroups, { text: "Still here.", toolUse: [] }];
      persistTurnInProgress(chatHistoryManager, real, SESSION);
      finalizeTurnRows(chatHistoryManager, real, SESSION);
      real.running = false;
      real.isStreamingActive = true;
      real.setBackgroundTasks([{ id: "bash-1", description: "sleep 1200" }]);
      await runOneRequest(d, claim);
      after(20);
      await runOneRequest(d, claim);

      const rows = chatHistoryManager.load(SESSION);
      expect(rows.map((m) => m.notice === true)).toEqual([false, true, false]);
      expect(rows.some((m) => m.inProgress)).toBe(false);
    });

    it("does not count an earlier turn's time for the turn that follows it", async () => {
      const d = deps({ runnerRegistry: registry(real) });
      const claim = armed();
      await runOneRequest(d, claim);
      after(9.9);
      await runOneRequest(d, claim);

      // The first turn ends and the next one starts between two passes.
      resetRunnerTurnState(real);
      after(10.1);
      await runOneRequest(d, claim);
      after(19);
      await runOneRequest(d, claim);
      expect(noticeRows()).toEqual([]);

      after(20.2);
      await runOneRequest(d, claim);
      expect(noticeRows()).toHaveLength(1);
    });

    it("does not count the turn of an earlier runner for the turn of the runner that replaced it", async () => {
      const claim = armed();
      await runOneRequest(deps({ runnerRegistry: registry(real) }), claim);
      after(9.9);
      await runOneRequest(deps({ runnerRegistry: registry(real) }), claim);

      const replacement = realRunner();
      try {
        resetRunnerTurnState(replacement);
        replacement.running = true;
        expect(replacement.turnEpoch).toBe(real.turnEpoch);
        after(10.1);
        await runOneRequest(deps({ runnerRegistry: registry(replacement) }), claim);
        expect(noticeRows()).toEqual([]);
      } finally {
        replacement.dispose({ force: true });
      }
    });

    it("writes a final row, once, for a turn that has not started its rows yet", async () => {
      const d = deps({ runnerRegistry: registry(real) });
      const claim = armed();
      await runOneRequest(d, claim);
      after(11);
      // The rows of the turn before are final, and the next turn has not reset them yet.
      finalizeTurnRows(chatHistoryManager, real, SESSION);

      const append = vi.spyOn(chatHistoryManager, "append").mockImplementationOnce(() => {
        throw new Error("database is locked");
      });
      try {
        await expect(runOneRequest(d, claim)).rejects.toThrow("database is locked");
        expect(emitted.filter((m) => m.type === "system_notice")).toEqual([]);
        await runOneRequest(d, claim);
        await runOneRequest(d, claim);
      } finally {
        append.mockRestore();
      }

      expect(noticeRows()).toHaveLength(1);
      expect(noticeRows()[0].inProgress).toBeFalsy();
      expect(emitted.filter((m) => m.type === "system_notice")).toHaveLength(1);
    });

    it("does not say it twice when the write of the notice fails", async () => {
      const d = deps({ runnerRegistry: registry(real) });
      const claim = armed();
      await runOneRequest(d, claim);
      after(11);

      const write = vi.spyOn(chatHistoryManager, "replaceInProgress").mockImplementationOnce(() => {
        throw new Error("database is locked");
      });
      try {
        await expect(runOneRequest(d, claim)).rejects.toThrow("database is locked");
        expect(noticeRows()).toEqual([]);

        after(12);
        await runOneRequest(d, claim);
        after(30);
        await runOneRequest(d, claim);
      } finally {
        write.mockRestore();
      }

      persistTurnInProgress(chatHistoryManager, real, SESSION);
      finalizeTurnRows(chatHistoryManager, real, SESSION);
      expect(noticeRows()).toHaveLength(1);
      expect(emitted.filter((m) => m.type === "system_notice")).toHaveLength(1);
    });

    it("does not count a turn that starts while other work holds the session", async () => {
      const d = deps({ runnerRegistry: registry(real) });
      const claim = armed();
      real.running = false;
      const lease = real.beginPostTurnWork();
      await runOneRequest(d, claim);
      after(1);
      real.endPostTurnWork(lease);
      real.running = true;
      await runOneRequest(d, claim);
      after(10);
      await runOneRequest(d, claim);
      expect(noticeRows()).toEqual([]);

      after(12);
      await runOneRequest(d, claim);
      expect(noticeRows()).toHaveLength(1);
    });
  });

  it("says so again for a request armed again", async () => {
    const runner = fakeRunner({ agentBusy: true });
    const d = deps({ runnerRegistry: registry(runner) });

    await runOneRequest(d, armed());
    after(3);
    await runOneRequest(d, claims.get(SESSION)!);
    await runOneRequest(d, armed());
    after(6);
    await runOneRequest(d, claims.get(SESSION)!);

    expect(notices()).toHaveLength(2);
  });

  it("tries the notice again when its write fails, and shows nothing that history lacks", async () => {
    const runner = fakeRunner({ agentBusy: true });
    const d = deps({ runnerRegistry: registry(runner) });
    const claim = armed();
    await runOneRequest(d, claim);
    after(3);

    const append = vi.spyOn(chatHistoryManager, "append").mockImplementationOnce(() => {
      throw new Error("database is locked");
    });
    try {
      await expect(runOneRequest(d, claim)).rejects.toThrow("database is locked");
      expect(runner.emitted).toEqual([]);

      await runOneRequest(d, claim);
      await runOneRequest(d, claim);
    } finally {
      append.mockRestore();
    }

    expect(notices()).toHaveLength(1);
    expect(runner.emitted.filter((m) => m.type === "system_notice")).toHaveLength(1);
  });

  it("keeps what the agent wrote out of the server log", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => { /* silence */ });
    const real = realRunner();
    try {
      real.isStreamingActive = true;
      real.setBackgroundTasks([{ id: "bash-1", description: "curl -H 'Authorization: token'" }]);
      armed();

      await runAgentMergeRequests(deps({ runnerRegistry: registry(real) }));

      const lines = log.mock.calls.map((c) => String(c[0]));
      expect(lines.filter((line) => line.includes("background work is still running (1)"))).toHaveLength(1);
      expect(lines.join("\n")).not.toContain("Authorization");
    } finally {
      log.mockRestore();
      real.dispose({ force: true });
    }
  });

  it("logs what a request waits for, once per reason", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => { /* silence */ });
    try {
      const runner = fakeRunner({ agentBusy: true });
      const d = deps({ runnerRegistry: registry(runner) });
      armed();

      await runAgentMergeRequests(d);
      await runAgentMergeRequests(d);

      const waiting = log.mock.calls.map((c) => String(c[0])).filter((line) => line.includes("waiting"));
      expect(waiting).toEqual([
        `[agent-merge] request ${SESSION} PR #7: waiting — the session is not idle: `
        + "ShipIt still has work in progress on this session (a commit, a push or an install)",
      ]);
    } finally {
      log.mockRestore();
    }
  });
});

describe("runOneRequest — a merge and a turn are mutually exclusive (req 6)", () => {
  it.each([
    ["a running turn", { running: true }],
    ["an agent still busy", { agentBusy: true }],
    ["a flow holding the session", { sessionHold: { release: () => {} } }],
    ["a queued message", { queueLength: 1 }],
  ])("does not merge while the session has %s", async (_name, state) => {
    const gh = github();
    const runner = fakeRunner(state as never);
    const out = await runOneRequest(
      deps({ githubAuthManager: gh, runnerRegistry: registry(runner) }),
      armed(),
    );

    expect(out).toMatchObject({ result: "waiting" });
    expect(gh.merges).toEqual([]);
    expect(claims.get(SESSION)).toMatchObject({ state: "pending" });
    expect(gh.graphqlQuery).not.toHaveBeenCalled();
  });

  it("holds the session for the whole call and STARTS the message that waited", async () => {
    const runner = fakeRunner();
    let heldDuringCall = false;
    let leasedDuringCall = 0;
    const gh = github({
      onMerge: () => {
        heldDuringCall = runner.mergeHold;
        leasedDuringCall = runner.leaseDepth;
        runner.queueLength = 1;
      },
    });

    const out = await runOneRequest(
      deps({ githubAuthManager: gh, runnerRegistry: registry(runner) }),
      armed(),
    );

    expect(out).toEqual({ result: "merged" });
    expect(heldDuringCall).toBe(true);
    expect(leasedDuringCall).toBe(1);
    expect(runner.mergeHold).toBe(false);
    expect(runner.leaseDepth).toBe(0);
    expect(runner.dispatched).toHaveLength(1);
    expect(runner.queueLength).toBe(0);
  });

  it("leaves the branch and mergedAt alone, and says the next turn moves it (docs/288 req 9)", async () => {
    const runner = fakeRunner();
    const gh = github({ onMerge: () => { runner.queueLength = 1; } });

    const out = await runOneRequest(
      deps({ githubAuthManager: gh, runnerRegistry: registry(runner), prStatusPoller: recordingPoller() }),
      armed(),
    );

    expect(out).toEqual({ result: "merged" });
    // The sidebar reads mergedAt; the next turn's reset reads mergedHeadSha.
    expect(sessions.get(SESSION)).toMatchObject({ mergedHeadSha: HEAD });
    expect(sessions.get(SESSION)?.mergedAt).toBeTruthy();
    expect(sessions.get(SESSION)?.pendingAgentNotice).toBeUndefined();
    expect(notices().find((text) => text.startsWith(`Merged pull request #7 at ${HEAD.slice(0, 8)}.`)))
      .toContain("the next turn moves it");
    // The message that waited under the hold is released to the turn path, which runs the pre-turn reset.
    expect(runner.dispatched).toHaveLength(1);
  });

  it("holds the waiting message until the merge cleanup has finished (docs/288 req 9)", async () => {
    const runner = fakeRunner();
    const p = recordingPoller();
    let finish!: () => void;
    let dispatchedDuringCleanup = -1;
    (p.awaitMergeHandling as unknown as { mockImplementation: (f: () => Promise<void>) => void })
      .mockImplementation(() => new Promise<void>((resolve) => {
        dispatchedDuringCleanup = runner.dispatched.length;
        finish = resolve;
      }));
    const gh = github({ onMerge: () => { runner.queueLength = 1; } });

    const pending = runOneRequest(
      deps({ githubAuthManager: gh, runnerRegistry: registry(runner), prStatusPoller: p }),
      armed(),
    );
    await vi.waitFor(() => { expect(dispatchedDuringCleanup).toBe(0); });
    expect(runner.mergeHold).toBe(true);
    finish();

    expect(await pending).toEqual({ result: "merged" });
    expect(runner.mergeHold).toBe(false);
    expect(runner.dispatched).toHaveLength(1);
  });

  it("the next turn moves the branch and re-arms the session (docs/288 req 9)", async () => {
    const poll = recordingPoller();
    await runOneRequest(deps({ runnerRegistry: registry(fakeRunner()), prStatusPoller: poll }), armed());
    expect(sessions.get(SESSION)?.mergedAt).toBeTruthy();

    let head = HEAD;
    const resetHardToRemoteBase = vi.fn(async () => { head = BASE_TIP; return { from: HEAD, to: BASE_TIP }; });
    const git = {
      isClean: vi.fn(async () => true),
      currentBranchOrNull: vi.fn(async () => BRANCH),
      isRebaseInProgress: vi.fn(async () => false),
      isMergeOrSequencerInProgress: vi.fn(async () => false),
      getHeadHash: vi.fn(async () => head),
      getRefHash: vi.fn(async () => BASE_TIP),
      isAncestor: vi.fn(async () => false),
      fetch: vi.fn(async () => {}),
      resetHardToRemoteBase,
      forcePush: vi.fn(async () => "ok"),
      headIsAtBase: vi.fn(async () => head === BASE_TIP),
    } as unknown as GitManager;
    const reArm = vi.fn();
    const turnRunner = {
      emitMessage: vi.fn(),
      running: false,
      chatMessageGroups: [],
      recordedCards: [],
      steeredMessages: [],
      getTurnEventBuffer: () => [],
      lastPersistedBufferIndex: 0,
      reevaluateWorkspaceConfig: vi.fn(),
      notifyWorkspaceRewritten: vi.fn(),
    } as unknown as PreTurnResetRunner;

    const result = await applyPreTurnReset({
      deps: {
        sessionManager: sessions,
        prStatusPoller: {
          getStatus: (id: string) => sessions.getPrStatus(id),
          reArm,
          forceVerifySessionPrState: vi.fn(async () => {}),
          awaitMergeHandling: vi.fn(async () => {}),
        } as unknown as PrStatusPoller,
        createGitManager: () => git,
        sseBroadcast: vi.fn(),
        chatHistoryManager,
        getAutoResetMergedBranch: () => true,
      },
      runner: turnRunner,
      sessionId: SESSION,
      sessionDir: "/ws",
    });

    expect(resetHardToRemoteBase).toHaveBeenCalledWith("main");
    expect(result.agentPrefix).toContain("was merged into main");
    expect(sessions.get(SESSION)?.mergedAt).toBeFalsy();
    expect(reArm).toHaveBeenCalledWith(SESSION, 7);
  });

  it("releases the hold when something after the merge throws", async () => {
    const runner = fakeRunner();
    const p = poller();
    (p.promoteMergedPrByNumber as unknown as { mockImplementation: (f: () => never) => void })
      .mockImplementation(() => { throw new Error("boom"); });

    await expect(runOneRequest(
      deps({ prStatusPoller: p, runnerRegistry: registry(runner) }),
      armed(),
    )).rejects.toThrow("boom");
    expect(runner.mergeHold).toBe(false);
    expect(claims.isMergeInFlight(SESSION)).toBe(false);
  });

  it("keeps the in-flight mark up for the whole call, and releases a runner born under it", async () => {
    // Factory tests cover inheriting the hold; this test covers releasing it.
    let created: ReturnType<typeof fakeRunner> | null = null;
    let markedDuringCall = false;
    const gh = github({
      onMerge: () => {
        markedDuringCall = claims.isMergeInFlight(SESSION);
        created = fakeRunner();
        created.mergeHold = true;
        created.mergeLease = created.beginPostTurnWork();
      },
    });

    const out = await runOneRequest(
      deps({
        githubAuthManager: gh,
        runnerRegistry: { get: () => created ?? undefined } as unknown as SessionRunnerRegistry,
      }),
      armed(),
    );

    expect(out).toEqual({ result: "merged" });
    expect(markedDuringCall).toBe(true);
    expect(created!.mergeHold).toBe(false);
    expect(created!.leaseDepth).toBe(0);
    expect(claims.isMergeInFlight(SESSION)).toBe(false);
  });

  it("treats a throw from the merge call as indeterminate, not as a failure", async () => {
    const gh = github();
    (gh.mergePullRequestAttempt as unknown as { mockImplementation: (f: () => never) => void })
      .mockImplementation(() => { throw new Error("socket hang up"); });

    const out = await runOneRequest(deps({ githubAuthManager: gh }), armed());

    expect(out.result).toBe("ended");
    expect(claims.get(SESSION)).toMatchObject({ state: "merging" });
    expect(notices().join(" ")).toContain("could not tell whether");
  });

  it("stands down when a turn starts while GitHub is answering the read", async () => {
    const runner = fakeRunner();
    const gh = github({ onRead: () => { runner.running = true; } });

    const out = await runOneRequest(
      deps({ githubAuthManager: gh, runnerRegistry: registry(runner) }),
      armed(),
    );

    expect(out).toMatchObject({ result: "waiting" });
    expect(gh.merges).toEqual([]);
    expect(claims.get(SESSION)).toMatchObject({ state: "pending" });
    expect(runner.mergeHold).toBe(false);
  });

  it("stands down when a turn started AND ended during the read, and left work running", async () => {
    const real = realRunner();
    try {
      const gh = github({
        onRead: () => {
          real.isStreamingActive = true;
          real.setBackgroundTasks([{ id: "bash-1", description: "npm run build" }]);
        },
      });

      const out = await runOneRequest(
        deps({ githubAuthManager: gh, runnerRegistry: registry(real) }),
        armed(),
      );

      expect(real.running).toBe(false);
      expect(out).toMatchObject({ result: "waiting" });
      expect(gh.merges).toEqual([]);
      expect(claims.get(SESSION)).toMatchObject({ state: "pending" });
      expect(real.mergeHold).toBe(false);
      expect(claims.isMergeInFlight(SESSION)).toBe(false);
    } finally {
      real.dispose({ force: true });
    }
  });

  it("is not resolved by reconciliation while its REST call is in flight", async () => {
    armed();
    const reconciled: string[] = [];
    const gh = github({
      onMerge: async () => {
        await reconcileAgentMergeClaims(
          {
            claims,
            sessionManager: sessions,
            chatHistoryManager,
            prStatusPoller: poller(),
          },
          { sessionId: SESSION },
        );
        reconciled.push(claims.get(SESSION)?.state ?? "gone");
      },
    });

    const out = await runOneRequest(deps({ githubAuthManager: gh }), claims.get(SESSION)!);

    expect(reconciled).toEqual(["merging"]);
    expect(out).toEqual({ result: "merged" });
    expect(notices().join(" ")).toContain("Merged pull request #7");
  });

  it("is invisible to reconciliation, which would delete it as not merged", async () => {
    armed();
    await reconcileAgentMergeClaims(
      { claims, sessionManager: sessions, chatHistoryManager, prStatusPoller: poller() },
      { sessionId: SESSION },
    );
    expect(claims.get(SESSION)).toMatchObject({ state: "pending" });

    const out = await settleAgentMerge(
      { claims, sessionManager: sessions, chatHistoryManager, prStatusPoller: poller() },
      claims.get(SESSION)!,
      { witnessed: false },
    );
    expect(out).toMatchObject({ result: "deferred" });
    expect(claims.get(SESSION)).not.toBeNull();
  });

  it("merges on a REAL runner, not only on the fake", async () => {
    const real = realRunner();
    try {
      const gh = github();
      const out = await runOneRequest(
        deps({ githubAuthManager: gh, runnerRegistry: registry(real) }),
        armed(),
      );

      expect(out).toEqual({ result: "merged" });
      expect(gh.merges).toHaveLength(1);
      expect(real.mergeHold).toBe(false);
      expect(real.postTurnWorkInFlight).toBe(false);
      expect(real.agentBusy).toBe(false);
    } finally {
      real.dispose({ force: true });
    }
  });

  it("does not merge a session whose startup probe never established it", async () => {
    unprobedAfterRestart.add(SESSION);
    try {
      const gh = github();
      const out = await runOneRequest(
        deps({ githubAuthManager: gh, runnerRegistry: registry(null) }),
        armed(),
      );

      expect(out).toMatchObject({ result: "waiting" });
      expect(gh.merges).toEqual([]);
      expect(claims.get(SESSION)).toMatchObject({ state: "pending" });
    } finally {
      unprobedAfterRestart.delete(SESSION);
    }
  });

  it("merges once a runner exists, whatever the startup probe did", async () => {
    unprobedAfterRestart.add(SESSION);
    const real = realRunner();
    try {
      const gh = github();
      const out = await runOneRequest(
        deps({ githubAuthManager: gh, runnerRegistry: registry(real) }),
        armed(),
      );
      expect(out).toEqual({ result: "merged" });
      expect(unprobedAfterRestart.has(SESSION)).toBe(false);
    } finally {
      unprobedAfterRestart.delete(SESSION);
      real.dispose({ force: true });
    }
  });
});
