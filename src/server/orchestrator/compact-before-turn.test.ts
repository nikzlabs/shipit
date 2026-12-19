import { describe, it, expect, vi, beforeEach } from "vitest";
import type { SessionInfo } from "../shared/types.js";
import type { PrStatusSummary } from "../shared/types/github-types.js";
import type { GitManager } from "../shared/git.js";
import type { SessionRunnerInterface } from "./session-runner.js";

const supportsCompaction = vi.fn<() => boolean>(() => true);
vi.mock("../shared/agent-registry.js", () => ({
  getAgentCapabilities: () => ({ supportsCompaction: supportsCompaction() }),
}));

const { shouldCompactBeforeTurn } = await import("./compact-before-turn.js");

const MERGED_SHA = "a1f3c9d0000000000000000000000000000000aa";
const BASE_TIP = "7e02b480000000000000000000000000000000bb";

beforeEach(() => {
  supportsCompaction.mockReset();
  supportsCompaction.mockReturnValue(true);
});

function makeSession(over: Partial<SessionInfo> = {}): SessionInfo {
  return {
    id: "s1",
    title: "Fix login redirect",
    createdAt: "2026-06-01T00:00:00.000Z",
    lastUsedAt: "2026-06-01T00:00:00.000Z",
    remoteUrl: "https://github.com/o/r.git",
    branch: "shipit/fix-login",
    mergedAt: "2026-06-02 12:00:00",
    mergedHeadSha: MERGED_SHA,
    ...over,
  } as SessionInfo;
}

function makePrStatus(over: Partial<PrStatusSummary> = {}): PrStatusSummary {
  return {
    sessionId: "s1",
    prNumber: 482,
    prUrl: "https://github.com/o/r/pull/482",
    prState: "merged",
    baseBranch: "main",
    headBranch: "shipit/fix-login",
    checks: { state: "none", total: 0, passed: 0, failed: 0, pending: 0 },
    ...over,
  } as unknown as PrStatusSummary;
}

function makeGit(over: Partial<Record<keyof GitManager, unknown>> = {}): GitManager {
  return {
    isClean: vi.fn().mockResolvedValue(true),
    currentBranchOrNull: vi.fn().mockResolvedValue("shipit/fix-login"),
    isRebaseInProgress: vi.fn().mockResolvedValue(false),
    isMergeOrSequencerInProgress: vi.fn().mockResolvedValue(false),
    getHeadHash: vi.fn().mockResolvedValue(MERGED_SHA),
    getRefHash: vi.fn().mockResolvedValue(BASE_TIP),
    isAncestor: vi.fn().mockResolvedValue(false),
    ...over,
  } as unknown as GitManager;
}

function ask(over: {
  session?: SessionInfo | undefined;
  git?: GitManager;
  setting?: boolean;
  intent?: boolean;
  resident?: boolean;
  backgroundWork?: string[];
  conversationReplay?: string;
  unsettled?: boolean;
  marked?: string[];
  context?: number;
  minimum?: number;
} = {}): Promise<boolean> {
  const unsettled = over.unsettled === true;
  const sessionRef = {
    value: "session" in over
      ? over.session
      : unsettled
        ? makeSession({ mergedAt: undefined })
        : makeSession(),
  };
  const runner = {
    getAgent: () => (over.resident ? {} : null),
    backgroundWorkDescriptions: over.backgroundWork ?? [],
  } as unknown as SessionRunnerInterface;

  return shouldCompactBeforeTurn({
    deps: {
      getSession: () => (over.conversationReplay
        ? { ...sessionRef.value, conversationReplay: over.conversationReplay } as SessionInfo
        : sessionRef.value),
      getPrStatus: () => (unsettled ? makePrStatus({ prState: "open" }) : makePrStatus()),
      createGitManager: () => over.git ?? (unsettled
        ? makeGit({
            getRefHash: vi.fn((ref: string) =>
              Promise.resolve(ref === "origin/shipit/fix-login" ? MERGED_SHA : BASE_TIP)),
          })
        : makeGit()),
      getAutoResetMergedBranch: () => over.setting ?? true,
      markCompacted: (_id: string, anchor: string) => { over.marked?.push(anchor); },
      getContextTokens: () => over.context,
      getCompactionMinimum: () => over.minimum ?? 200_000,
      mergeRecheckDeps: {
        verifyPrState: () => {
          if (unsettled) sessionRef.value = makeSession();
          return Promise.resolve();
        },
        awaitMergeHandling: () => (unsettled
          ? new Promise<void>(() => { /* never settles */ })
          : Promise.resolve()),
      },
    } as unknown as Parameters<typeof shouldCompactBeforeTurn>[0]["deps"],
    runner,
    agentId: "claude",
    sessionId: "s1",
    sessionDir: "/w/s1",
    ...(over.intent !== undefined ? { intent: over.intent } : {}),
  });
}

describe("shouldCompactBeforeTurn", () => {
  it("says yes for a merged, eligible session", async () => {
    expect(await ask()).toBe(true);
  });

  it("says yes with no per-send intent at all — the programmatic path (req 13)", async () => {
    expect(await ask({ intent: undefined })).toBe(true);
  });

  it("says no when the user unticked the control for this message (req 5)", async () => {
    const marked: string[] = [];
    expect(await ask({ intent: false, marked })).toBe(false);
    // The untick answers this merge's compaction offer, so a later message must not compact.
    expect(marked).toHaveLength(1);
  });

  it("says no on every path when the user turned it off for the session (reqs 5, 17)", async () => {
    const off = makeSession({ compactAfterMergeOff: true });
    const marked: string[] = [];
    expect(await ask({ session: off, marked })).toBe(false);
    expect(await ask({ session: off, intent: undefined, context: 200_000 })).toBe(false);
    expect(marked).toHaveLength(1);
  });

  it("follows a re-tick the send carried before its write reached the session", async () => {
    expect(await ask({ session: makeSession({ compactAfterMergeOff: true }), intent: true })).toBe(true);
  });

  it("records nothing for an untick on a session with no offer", async () => {
    const marked: string[] = [];
    const notMerged = makeSession({ mergedAt: undefined });
    expect(await ask({ session: notMerged, intent: false, marked })).toBe(false);
    expect(marked).toEqual([]);
  });

  it("records the merge when it says yes, and says no for that merge from then on (docs/218 req 6)", async () => {
    const session = makeSession();
    const marked: string[] = [];
    expect(await ask({ session, marked })).toBe(true);
    expect(marked).toHaveLength(1);

    // Same merge, still merged, clean and on the merged head: the reset did not happen.
    expect(await ask({ session: { ...session, mergeContinueCompactedAnchor: marked[0] }, marked })).toBe(false);
    expect(marked).toHaveLength(1);

    // An anchor from an earlier merge does not stop this one.
    expect(await ask({ session: { ...session, mergeContinueCompactedAnchor: "an-earlier-merge" } })).toBe(true);
  });

  it("says no under 200K tokens, also with the box ticked, and spends nothing (req 15)", async () => {
    const marked: string[] = [];
    expect(await ask({ intent: true, context: 199_999, marked })).toBe(false);
    expect(await ask({ intent: undefined, context: 199_999, marked })).toBe(false);
    // Nothing was compacted, so a later message of the same merge can still compact.
    expect(marked).toEqual([]);
  });

  it("follows the user's minimum (docs/345-compaction-settings req 1)", async () => {
    expect(await ask({ intent: true, context: 150_000, minimum: 100_000 })).toBe(true);
    expect(await ask({ intent: true, context: 300_000, minimum: 500_000 })).toBe(false);
  });

  it("says yes at 200K tokens, or when the size is not known", async () => {
    expect(await ask({ intent: true, context: 200_000 })).toBe(true);
    expect(await ask({ intent: true })).toBe(true);
  });

  it("says no when the shared setting is off (req 11)", async () => {
    expect(await ask({ setting: false, intent: true })).toBe(false);
  });

  it("says no when the backend cannot compact (req 10)", async () => {
    supportsCompaction.mockReturnValue(false);
    expect(await ask()).toBe(false);
  });

  it("says no on a session that is not merged (reqs 1 and 3)", async () => {
    expect(await ask({ session: makeSession({ mergedAt: undefined }) })).toBe(false);
  });

  it("says no when the branch has moved past the merge, so a reset would be refused", async () => {
    expect(await ask({
      git: makeGit({ getHeadHash: vi.fn().mockResolvedValue("cafe0000000000000000000000000000000000ff") }),
    })).toBe(false);
  });

  it("says no rather than displacing a resident that holds background work", async () => {
    expect(await ask({ resident: true, backgroundWork: ["reviewing the diff"] })).toBe(false);
  });

  it("says no when a conversation replay is armed", async () => {
    expect(await ask({ conversationReplay: "…the transcript so far…" })).toBe(false);
  });

  it("says no when the merge recheck is unsettled, exactly as the reset does", async () => {
    vi.useFakeTimers();
    try {
      const pending = ask({ unsettled: true });
      await vi.advanceTimersByTimeAsync(8_001);
      expect(await pending).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("says no rather than throwing when the eligibility check blows up", async () => {
    expect(await ask({
      git: makeGit({ isClean: vi.fn().mockRejectedValue(new Error("git exploded")) }),
    })).toBe(false);
  });
});
