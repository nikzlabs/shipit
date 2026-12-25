import { describe, it, expect, vi } from "vitest";
import { postTurnCommit } from "./post-turn.js";
import { chownWorkspaceGitToSessionWorker } from "../session-worker-uid.js";
import type { SessionInfo, WorkspaceBlockKind } from "../../shared/types.js";

// Mock ownership changes: /workspace is the actual checkout.
vi.mock("../session-worker-uid.js", () => ({
  chownWorkspaceGitToSessionWorker: vi.fn(),
}));

function makeCtx(kind?: SessionInfo["kind"]) {
  const autoCommit = vi.fn(async () => ({ commitHash: null, conflictedFiles: [], rebaseInProgress: false, secretFindings: [] }));
  const getHeadHash = vi.fn(async () => null);
  const scheduleAutoPush = vi.fn();
  const createGitManager = vi.fn(() => ({ autoCommit, getHeadHash }));
  const ctx = {
    createGitManager,
    chatHistoryManager: { updateLastMessage: vi.fn(), indexOfMessageId: vi.fn() },
    sessionManager: {
      get: vi.fn(() => (kind ? ({ id: "s1", kind } as SessionInfo) : undefined)),
      setWorkspaceBlock: vi.fn(() => false),
      getSecretBlock: vi.fn(() => undefined),
      setSecretBlock: vi.fn(),
    },
    scheduleAutoPush,
  } as unknown as Parameters<typeof postTurnCommit>[0];
  return { ctx, autoCommit, scheduleAutoPush, createGitManager };
}

describe("postTurnCommit — auto-commit gate", () => {
  for (const kind of ["sandbox", "ops"] as const) {
    it(`skips auto-commit/push entirely for a kind=${kind} session`, async () => {
      const { ctx, autoCommit, scheduleAutoPush, createGitManager } = makeCtx(kind);
      const result = await postTurnCommit(ctx, {
        sessionDir: "/workspace",
        sessionId: "s1",
        emit: vi.fn(),
        turnSummary: "did stuff",
      });
      expect(result).toBeNull();
      expect(createGitManager).not.toHaveBeenCalled();
      expect(autoCommit).not.toHaveBeenCalled();
      expect(scheduleAutoPush).not.toHaveBeenCalled();
    });
  }

  it("runs the normal commit flow for an ordinary session", async () => {
    const { ctx, autoCommit } = makeCtx(undefined);
    await postTurnCommit(ctx, {
      sessionDir: "/workspace",
      sessionId: "s1",
      emit: vi.fn(),
      turnSummary: "did stuff",
    });
    expect(autoCommit).toHaveBeenCalledTimes(1);
  });
});

describe("postTurnCommit — gate does not widen, and covers the moved-HEAD push", () => {
  function makeCommittingCtx(kind?: SessionInfo["kind"]) {
    const autoCommit = vi.fn(async () => ({
      commitHash: "abc1234", conflictedFiles: [], rebaseInProgress: false, secretFindings: [],
    }));
    const getHeadHash = vi.fn(async () => "oldhead");
    const scheduleAutoPush = vi.fn();
    const createGitManager = vi.fn(() => ({ autoCommit, getHeadHash }));
    const ctx = {
      createGitManager,
      chatHistoryManager: { updateLastMessage: vi.fn(() => null), indexOfMessageId: vi.fn(() => -1) },
      sessionManager: {
      get: vi.fn(() => (kind ? ({ id: "s1", kind } as SessionInfo) : undefined)),
      setWorkspaceBlock: vi.fn(() => false),
      getSecretBlock: vi.fn(() => undefined),
      setSecretBlock: vi.fn(),
    },
      scheduleAutoPush,
    } as unknown as Parameters<typeof postTurnCommit>[0];
    return { ctx, autoCommit, scheduleAutoPush };
  }

  it("makes no commit and emits no git_committed for an ops session", async () => {
    const emit = vi.fn();
    const { ctx, autoCommit, scheduleAutoPush } = makeCommittingCtx("ops");
    const hash = await postTurnCommit(ctx, {
      sessionDir: "/workspace", sessionId: "s1", emit, turnSummary: "investigated",
    });
    expect(hash).toBeNull();
    expect(autoCommit).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalledWith(expect.objectContaining({ type: "git_committed" }));
    expect(scheduleAutoPush).not.toHaveBeenCalled();
  });

  it("commits and pushes an ordinary session's turn as before", async () => {
    const { ctx, scheduleAutoPush, autoCommit } = makeCommittingCtx(undefined);
    await postTurnCommit(ctx, {
      sessionDir: "/workspace", sessionId: "s1", emit: vi.fn(), turnSummary: "did stuff",
    });
    expect(autoCommit).toHaveBeenCalledTimes(1);
    expect(scheduleAutoPush).toHaveBeenCalledTimes(1);
  });

  describe("deferPushArm", () => {
    it("hands the arm over instead of firing it, and the arm pushes exactly what the inline one would", async () => {
      const { ctx, scheduleAutoPush } = makeCommittingCtx(undefined);
      let handed: (() => void) | null = null;

      await postTurnCommit(ctx, {
        sessionDir: "/workspace",
        sessionId: "s1",
        emit: vi.fn(),
        turnSummary: "did stuff",
        deferPushArm: (arm) => { handed = arm; },
      });

      expect(scheduleAutoPush).not.toHaveBeenCalled();
      expect(handed).toBeTypeOf("function");

      handed!();
      expect(scheduleAutoPush).toHaveBeenCalledTimes(1);
      expect(scheduleAutoPush).toHaveBeenCalledWith(expect.anything(), "s1");
    });

    it("hands over nothing when the merged-branch guard refuses the push", async () => {
      const { ctx, scheduleAutoPush } = makeCommittingCtx(undefined);
      const sm = (ctx as unknown as {
        sessionManager: { get: ReturnType<typeof vi.fn>; getPrStatus?: ReturnType<typeof vi.fn> };
      }).sessionManager;
      sm.get = vi.fn(() => ({ id: "s1", mergedAt: new Date().toISOString() } as unknown as SessionInfo));
      sm.getPrStatus = vi.fn(() => null);
      let handed: (() => void) | null = null;

      await postTurnCommit(ctx, {
        sessionDir: "/workspace",
        sessionId: "s1",
        emit: vi.fn(),
        turnSummary: "did stuff",
        deferPushArm: (arm) => { handed = arm; },
      });

      expect(handed).toBeNull();
      expect(scheduleAutoPush).not.toHaveBeenCalled();
    });
  });

  it("skips the moved-HEAD push for an ops session too", async () => {
    const autoCommit = vi.fn(async () => ({
      commitHash: null, conflictedFiles: [], rebaseInProgress: false, secretFindings: [],
    }));
    const scheduleAutoPush = vi.fn();
    const ctx = {
      createGitManager: vi.fn(() => ({
        autoCommit,
        getHeadHash: vi.fn(async () => "newhead"),
        isAncestor: vi.fn(async () => true),
        currentBranchOrNull: vi.fn(async () => "shipit/abc"),
        scanUnpublishedCommits: vi.fn(async () => []),
      })),
      chatHistoryManager: { updateLastMessage: vi.fn(), indexOfMessageId: vi.fn(), append: vi.fn() },
      sessionManager: {
        get: vi.fn(() => ({ id: "s1", kind: "ops" } as SessionInfo)),
        setWorkspaceBlock: vi.fn(() => false),
        getSecretBlock: vi.fn(() => undefined),
        setSecretBlock: vi.fn(),
      },
      scheduleAutoPush,
    } as unknown as Parameters<typeof postTurnCommit>[0];

    await postTurnCommit(ctx, {
      sessionDir: "/workspace", sessionId: "s1", emit: vi.fn(), turnSummary: "x", turnStartHeadHash: "oldhead",
    });
    expect(autoCommit).not.toHaveBeenCalled();
    expect(scheduleAutoPush).not.toHaveBeenCalled();
  });
});

describe("postTurnCommit — agent self-commit (moved HEAD) secret guard", () => {
  const FINDING = { rule: "github-pat", description: "GitHub token", file: "leak.ts", line: 1, redacted: "ghp_…" };

  function makeMovedHeadCtx(scan: () => Promise<unknown[]>) {
    const autoCommit = vi.fn(async () => ({ commitHash: null, conflictedFiles: [], rebaseInProgress: false, secretFindings: [] }));
    const getHeadHash = vi.fn(async () => "newhead");
    const currentBranchOrNull = vi.fn(async () => "shipit/abc");
    const scanUnpublishedCommits = vi.fn(scan);
    const scheduleAutoPush = vi.fn();
    const append = vi.fn();
    const createGitManager = vi.fn(() => ({ autoCommit, getHeadHash, currentBranchOrNull, scanUnpublishedCommits }));
    const ctx = {
      createGitManager,
      chatHistoryManager: { updateLastMessage: vi.fn(), indexOfMessageId: vi.fn(), append },
      sessionManager: {
        get: vi.fn(() => undefined),
        setWorkspaceBlock: vi.fn(() => false),
        getSecretBlock: vi.fn(() => undefined),
        setSecretBlock: vi.fn(),
      },
      scheduleAutoPush,
    } as unknown as Parameters<typeof postTurnCommit>[0];
    return { ctx, scheduleAutoPush, append };
  }

  it("refuses to push an agent-added commit that introduces a secret", async () => {
    const emit = vi.fn();
    const { ctx, scheduleAutoPush, append } = makeMovedHeadCtx(async () => [FINDING]);
    const result = await postTurnCommit(ctx, {
      sessionDir: "/workspace", sessionId: "s1", emit, turnSummary: "x", turnStartHeadHash: "oldhead",
    });
    expect(result).toBeNull();
    expect(scheduleAutoPush).not.toHaveBeenCalled();
    expect(append).toHaveBeenCalled();
    expect(emit).toHaveBeenCalledWith(expect.objectContaining({ type: "system_notice", level: "warn" }));
  });

  it("still pushes a clean agent-added commit", async () => {
    const { ctx, scheduleAutoPush } = makeMovedHeadCtx(async () => []);
    await postTurnCommit(ctx, {
      sessionDir: "/workspace", sessionId: "s1", emit: vi.fn(), turnSummary: "x", turnStartHeadHash: "oldhead",
    });
    expect(scheduleAutoPush).toHaveBeenCalledTimes(1);
  });

  it("arms the push when the scan cannot run, and keeps a standing block: the push itself refuses", async () => {
    const { ctx, scheduleAutoPush } = makeMovedHeadCtx(() => Promise.reject(new Error("git log failed")));
    ctx.sessionManager.getSecretBlock = vi.fn(() => ({ findings: [FINDING], at: "x", notifyCount: 2 }));
    await postTurnCommit(ctx, {
      sessionDir: "/workspace", sessionId: "s1", emit: vi.fn(), turnSummary: "x", turnStartHeadHash: "oldhead",
    });
    expect(scheduleAutoPush).toHaveBeenCalledTimes(1);
    expect(ctx.sessionManager.setSecretBlock).not.toHaveBeenCalled();
  });
});

describe("postTurnCommit — merged sessions never silently auto-push", () => {
  const MERGED_SHA = "025e9609";

  function makeMergedCtx(opts: {
    session?: Partial<SessionInfo>;
    prStatus?: unknown;
    commitHash?: string | null;
    stackedOnMergedTip?: boolean;
    head?: string;
  }) {
    const autoCommit = vi.fn(async () => ({
      commitHash: opts.commitHash === undefined ? "0d9a31d1" : opts.commitHash,
      conflictedFiles: [], rebaseInProgress: false, secretFindings: [],
    }));
    const scheduleAutoPush = vi.fn();
    const append = vi.fn();
    const emit = vi.fn();
    const appendPendingAgentNotice = vi.fn();
    const ctx = {
      createGitManager: vi.fn(() => ({
        autoCommit,
        getHeadHash: vi.fn(async () => opts.head ?? "0d9a31d1"),
        isAncestor: vi.fn(async () => opts.stackedOnMergedTip ?? true),
        currentBranchOrNull: vi.fn(async () => "shipit/abc"),
        scanUnpublishedCommits: vi.fn(async () => []),
      })),
      chatHistoryManager: { updateLastMessage: vi.fn(() => null), indexOfMessageId: vi.fn(() => -1), append },
      sessionManager: {
        get: vi.fn(() => ({
          id: "s1", branch: "shipit/codex-poll",
          mergedAt: "2026-08-04 16:33:40", mergedHeadSha: MERGED_SHA,
          ...opts.session,
        } as SessionInfo)),
        getPrStatus: vi.fn(() => opts.prStatus ?? { prNumber: 1963, baseBranch: "main", prState: "merged" }),
        setWorkspaceBlock: vi.fn(() => false),
        getSecretBlock: vi.fn(() => undefined),
        setSecretBlock: vi.fn(),
        appendPendingAgentNotice,
      },
      scheduleAutoPush,
    } as unknown as Parameters<typeof postTurnCommit>[0];
    return { ctx, scheduleAutoPush, append, emit, appendPendingAgentNotice };
  }

  it("commits but refuses the push, and persists a notice naming the merged PR", async () => {
    const { ctx, scheduleAutoPush, append, emit } = makeMergedCtx({});
    const hash = await postTurnCommit(ctx, {
      sessionDir: "/workspace", sessionId: "s1", emit, turnSummary: "Added, in both places",
    });
    expect(hash).toBe("0d9a31d1");
    expect(emit).toHaveBeenCalledWith(expect.objectContaining({ type: "git_committed" }));
    expect(scheduleAutoPush).not.toHaveBeenCalled();
    expect(append).toHaveBeenCalled();
    expect(emit).toHaveBeenCalledWith(
      expect.objectContaining({ type: "system_notice", level: "warn", message: expect.stringContaining("#1963") }),
    );
  });

  // The transcript notice reaches only the user; without this the agent reports the work as shipped.
  it("parks an agent notice for the next turn naming the refused commit", async () => {
    const { ctx, appendPendingAgentNotice } = makeMergedCtx({});
    await postTurnCommit(ctx, {
      sessionDir: "/workspace", sessionId: "s1", emit: vi.fn(), turnSummary: "Added, in both places",
    });
    expect(appendPendingAgentNotice).toHaveBeenCalledOnce();
    const [sessionId, notice] = appendPendingAgentNotice.mock.calls[0] as [string, string];
    expect(sessionId).toBe("s1");
    expect(notice).toContain("NOT push");
    expect(notice).toContain("0d9a31d");
    expect(notice).toContain("#1963");
    expect(notice).toContain("git merge origin/main");
  });

  it("still refuses the push when the agent moved HEAD itself (no auto-commit)", async () => {
    const { ctx, scheduleAutoPush, append, appendPendingAgentNotice } = makeMergedCtx({ commitHash: null });
    await postTurnCommit(ctx, {
      sessionDir: "/workspace", sessionId: "s1", emit: vi.fn(), turnSummary: "x", turnStartHeadHash: "oldhead",
    });
    expect(scheduleAutoPush).not.toHaveBeenCalled();
    expect(append).toHaveBeenCalled();
    expect(appendPendingAgentNotice).toHaveBeenCalledOnce();
  });

  // `gh pr create` flushed this turn's edits as the PR head, then `gh pr merge`
  // merged exactly that commit: HEAD moved during the turn, and it IS the merged head.
  it("says nothing and pushes nothing when the turn opened and merged its own PR", async () => {
    const { ctx, scheduleAutoPush, append, emit, appendPendingAgentNotice } =
      makeMergedCtx({ commitHash: null, head: MERGED_SHA });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const hash = await postTurnCommit(ctx, {
      sessionDir: "/workspace", sessionId: "s1", emit, turnSummary: "x", turnStartHeadHash: "eeddce9",
    });
    expect(hash).toBeNull();
    expect(scheduleAutoPush).not.toHaveBeenCalled();
    expect(append).not.toHaveBeenCalled();
    expect(appendPendingAgentNotice).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalledWith(expect.objectContaining({ type: "system_notice" }));
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining("[merged-push-guard]"));
    warn.mockRestore();
  });

  it("pushes normally once the branch has been rebased off the merged tip", async () => {
    const { ctx, scheduleAutoPush, append, appendPendingAgentNotice } = makeMergedCtx({ stackedOnMergedTip: false });
    await postTurnCommit(ctx, {
      sessionDir: "/workspace", sessionId: "s1", emit: vi.fn(), turnSummary: "next slice",
    });
    expect(scheduleAutoPush).toHaveBeenCalledTimes(1);
    expect(append).not.toHaveBeenCalled();
    expect(appendPendingAgentNotice).not.toHaveBeenCalled();
  });

  it("pushes normally for a session that is not merged", async () => {
    const { ctx, scheduleAutoPush, append } = makeMergedCtx({ session: { mergedAt: undefined } });
    await postTurnCommit(ctx, {
      sessionDir: "/workspace", sessionId: "s1", emit: vi.fn(), turnSummary: "ordinary turn",
    });
    expect(scheduleAutoPush).toHaveBeenCalledTimes(1);
    expect(append).not.toHaveBeenCalled();
  });

  it("does not let a failing notice write take the turn down", async () => {
    const { ctx, scheduleAutoPush, appendPendingAgentNotice } = makeMergedCtx({});
    (ctx.chatHistoryManager as unknown as { append: () => void }).append = () => {
      throw new Error("database is locked");
    };
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const hash = await postTurnCommit(ctx, {
      sessionDir: "/workspace", sessionId: "s1", emit: vi.fn(), turnSummary: "x",
    });
    expect(hash).toBe("0d9a31d1");
    expect(scheduleAutoPush).not.toHaveBeenCalled();
    expect(err).toHaveBeenCalled();
    // A failed transcript write must not also cost the agent its copy.
    expect(appendPendingAgentNotice).toHaveBeenCalledOnce();
    err.mockRestore();
  });

  it("does not let a failing agent-notice write take the turn down", async () => {
    const { ctx, scheduleAutoPush, append, appendPendingAgentNotice } = makeMergedCtx({});
    appendPendingAgentNotice.mockImplementation(() => {
      throw new Error("database is locked");
    });
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const hash = await postTurnCommit(ctx, {
      sessionDir: "/workspace", sessionId: "s1", emit: vi.fn(), turnSummary: "x",
    });
    expect(hash).toBe("0d9a31d1");
    expect(scheduleAutoPush).not.toHaveBeenCalled();
    expect(append).toHaveBeenCalled();
    expect(err).toHaveBeenCalledWith(expect.stringContaining("agent notice failed"), expect.any(Error));
    err.mockRestore();
  });
});

describe("postTurnCommit — a secret-blocked commit is sticky and announced", () => {
  const FINDING = {
    rule: "github-pat",
    description: "GitHub personal access token",
    file: "src/config.ts",
    line: 11,
    redacted: "ghp_…[redacted, 40 chars]",
  };

  function makeSecretCtx(opts: { findings?: unknown[]; commitHash?: string | null } = {}) {
    const setSecretBlock = vi.fn();
    let stored: unknown;
    const autoCommit = vi.fn(async () => ({
      commitHash: opts.commitHash ?? null,
      conflictedFiles: [],
      rebaseInProgress: false,
      secretFindings: opts.findings ?? [FINDING],
    }));
    const append = vi.fn();
    const emit = vi.fn();
    const dispatch = vi.fn();
    const ctx = {
      createGitManager: vi.fn(() => ({
        autoCommit,
        getHeadHash: vi.fn(async () => null),
        currentBranchOrNull: vi.fn(async () => "shipit/abc"),
        scanUnpublishedCommits: vi.fn(async () => []),
      })),
      chatHistoryManager: { updateLastMessage: vi.fn(() => null), indexOfMessageId: vi.fn(() => -1), append },
      sessionManager: {
        get: vi.fn(() => ({ id: "s1" } as SessionInfo)),
        setWorkspaceBlock: vi.fn(() => false),
        getSecretBlock: vi.fn(() => stored),
        setSecretBlock: vi.fn((_id: string, b: unknown) => {
          stored = b ?? undefined;
          setSecretBlock(_id, b);
        }),
      },
      scheduleAutoPush: vi.fn(),
    } as unknown as Parameters<typeof postTurnCommit>[0];
    return { ctx, emit, append, dispatch, setSecretBlock };
  }

  it("persists the block, broadcasts the banner, and dispatches a remediation turn", async () => {
    const { ctx, emit, append, dispatch, setSecretBlock } = makeSecretCtx();
    const hash = await postTurnCommit(ctx, {
      sessionDir: "/workspace",
      sessionId: "s1",
      emit,
      turnSummary: "pasted a token",
      runner: { dispatch, running: false } as never,
    });

    expect(hash).toBeNull();
    expect(setSecretBlock).toHaveBeenCalledWith("s1", expect.objectContaining({ notifyCount: 1 }));
    expect(emit).toHaveBeenCalledWith(
      expect.objectContaining({ type: "secret_block_status", sessionId: "s1" }),
    );
    expect(append).toHaveBeenCalled();
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it("clears the block once a commit lands", async () => {
    const { ctx, emit } = makeSecretCtx({ findings: [], commitHash: "abc1234" });
    ctx.sessionManager.setSecretBlock("s1", { findings: [FINDING], at: "x", notifyCount: 2 } as never);
    emit.mockClear();

    await postTurnCommit(ctx, {
      sessionDir: "/workspace", sessionId: "s1", emit, turnSummary: "scrubbed it",
    });

    expect(emit).toHaveBeenCalledWith({ type: "secret_block_status", sessionId: "s1", block: null });
  });

  it("does NOT clear the block on a conflict refusal — that path never scanned", async () => {
    const setSecretBlock = vi.fn();
    const ctx = {
      createGitManager: vi.fn(() => ({
        autoCommit: vi.fn(async () => ({
          commitHash: null, conflictedFiles: ["a.ts"], rebaseInProgress: false, secretFindings: [],
        })),
        getHeadHash: vi.fn(async () => null),
      })),
      chatHistoryManager: { updateLastMessage: vi.fn(() => null), indexOfMessageId: vi.fn(() => -1), append: vi.fn() },
      sessionManager: {
        get: vi.fn(() => ({ id: "s1" } as SessionInfo)),
        setWorkspaceBlock: vi.fn(() => false),
        getSecretBlock: vi.fn(() => ({ findings: [FINDING], at: "x", notifyCount: 2 })),
        setSecretBlock,
      },
      scheduleAutoPush: vi.fn(),
    } as unknown as Parameters<typeof postTurnCommit>[0];

    await postTurnCommit(ctx, {
      sessionDir: "/workspace", sessionId: "s1", emit: vi.fn(), turnSummary: "conflicted",
    });

    expect(setSecretBlock).not.toHaveBeenCalled();
  });
});

describe("docs/298: postTurnCommit clears the broken-workspace marker", () => {
  // The fake holds real state: a setter that always reports a change would make
  // "no marker to clear" pass without the production gate existing.
  function makeCtx(opts: {
    commitResult?: Record<string, unknown>;
    block?: WorkspaceBlockKind | undefined;
    rebasing?: boolean;
    sequencing?: boolean;
  } = {}) {
    let block = "block" in opts ? opts.block : ("conflict" as WorkspaceBlockKind | undefined);
    const sseBroadcast = vi.fn();
    const ctx = {
      createGitManager: vi.fn(() => ({
        autoCommit: vi.fn(async () => ({
          commitHash: "abc1234", conflictedFiles: [], rebaseInProgress: false,
          secretFindings: [], ...opts.commitResult,
        })),
        getHeadHash: vi.fn(async () => "head"),
        isRebaseInProgress: vi.fn(async () => opts.rebasing ?? false),
        isMergeOrSequencerInProgress: vi.fn(async () => opts.sequencing ?? false),
      })),
      chatHistoryManager: { updateLastMessage: vi.fn(() => null), indexOfMessageId: vi.fn(() => -1), append: vi.fn() },
      sessionManager: {
        get: vi.fn(() => ({ id: "s1", ...(block ? { workspaceBlock: block } : {}) } as SessionInfo)),
        list: vi.fn(() => [{ id: "s1" } as SessionInfo]),
        setWorkspaceBlock: vi.fn((_id: string, kind: WorkspaceBlockKind | null) => {
          if (block === (kind ?? undefined)) return false;
          block = kind ?? undefined;
          return true;
        }),
        getSecretBlock: vi.fn(() => undefined),
        setSecretBlock: vi.fn(),
      },
      sseBroadcast,
      scheduleAutoPush: vi.fn(),
    } as unknown as Parameters<typeof postTurnCommit>[0];
    return { ctx, sseBroadcast, blockNow: () => block };
  }

  async function run(ctx: Parameters<typeof postTurnCommit>[0]) {
    await postTurnCommit(ctx, {
      sessionDir: "/workspace", sessionId: "s1", emit: vi.fn(), turnSummary: "fixed it",
    });
  }

  it("clears it and announces the new list when the commit held nothing back", async () => {
    const { ctx, sseBroadcast, blockNow } = makeCtx();
    await run(ctx);
    expect(blockNow()).toBeUndefined();
    expect(sseBroadcast).toHaveBeenCalledWith("session_list", { sessions: [{ id: "s1" }] });
  });

  it("leaves it alone while the auto-commit reports the rebase", async () => {
    const { ctx, blockNow } = makeCtx({
      commitResult: { commitHash: null, rebaseInProgress: true },
    });
    await run(ctx);
    expect(blockNow()).toBe("conflict");
  });

  // The incident's exact shape: autoCommit reports nothing wrong, and the tree IS
  // clean — the unfinished rebase lives in .git, where only these calls see it.
  it("leaves it alone when the clean tree still holds rebase state", async () => {
    const { ctx, blockNow } = makeCtx({ rebasing: true });
    await run(ctx);
    expect(blockNow()).toBe("conflict");
  });

  it("leaves it alone when the clean tree still holds merge/cherry-pick state", async () => {
    const { ctx, blockNow } = makeCtx({ sequencing: true });
    await run(ctx);
    expect(blockNow()).toBe("conflict");
  });

  it("leaves it alone while a path is still unreadable, `omitted` included", async () => {
    const { ctx, blockNow } = makeCtx({
      commitResult: { unreadable: { kind: "omitted", detail: "data/db" } },
    });
    await run(ctx);
    expect(blockNow()).toBe("conflict");
  });

  it("asks git nothing, and announces nothing, when there is no marker", async () => {
    const { ctx, sseBroadcast } = makeCtx({ block: undefined });
    await run(ctx);
    const git = (ctx.createGitManager as unknown as { mock: { results: { value: {
      isRebaseInProgress: { mock: { calls: unknown[] } };
    } }[] } }).mock.results[0]!.value;
    expect(git.isRebaseInProgress.mock.calls).toHaveLength(0);
    expect(sseBroadcast).not.toHaveBeenCalled();
  });
});

describe("postTurnCommit — unreadable workspace content", () => {
  function makeCtx(unreadable: { kind: "omitted" | "blocked"; detail: string } | null, commitHash: string | null) {
    const autoCommit = vi.fn(async () => ({
      commitHash, conflictedFiles: [], rebaseInProgress: false, secretFindings: [], unreadable,
    }));
    const getHeadHash = vi.fn(async () => "head");
    const setSecretBlock = vi.fn();
    const ctx = {
      createGitManager: vi.fn(() => ({
        autoCommit, getHeadHash,
        currentBranchOrNull: vi.fn(async () => "shipit/abc"),
        scanUnpublishedCommits: vi.fn(async () => []),
      })),
      chatHistoryManager: { updateLastMessage: vi.fn(() => null), indexOfMessageId: vi.fn(() => -1), append: vi.fn() },
      sessionManager: {
        get: vi.fn(() => ({ id: "s1" } as SessionInfo)),
        setWorkspaceBlock: vi.fn(() => false),
        getSecretBlock: vi.fn(() => ({ findings: [], at: 1 })),
        setSecretBlock,
      },
      scheduleAutoPush: vi.fn(),
    } as unknown as Parameters<typeof postTurnCommit>[0];
    return { ctx, setSecretBlock };
  }

  it("tells the user a commit is SHORT when a directory was unreadable", async () => {
    const emit = vi.fn();
    const { ctx } = makeCtx({ kind: "omitted", detail: "pgdata/" }, "abc1234");
    await postTurnCommit(ctx, {
      sessionDir: "/workspace", sessionId: "s1", emit, turnSummary: "a turn",
    });
    const notices = emit.mock.calls.map(([m]) => JSON.stringify(m)).join("\n");
    expect(notices).toContain("pgdata/");
    expect(notices).toContain("short");
  });

  it("does not call a commit short when the turn produced no commit at all", async () => {
    const emit = vi.fn();
    const { ctx } = makeCtx({ kind: "omitted", detail: "pgdata/" }, null);
    await postTurnCommit(ctx, {
      sessionDir: "/workspace", sessionId: "s1", emit, turnSummary: "a turn",
    });
    const notices = emit.mock.calls.map(([m]) => JSON.stringify(m)).join("\n");
    expect(notices).toContain("pgdata/");
    expect(notices).toContain("NO commit");
    expect(notices).not.toContain("everything else was committed normally");
  });

  it("tells the user NOTHING was committed when a file was unreadable", async () => {
    const emit = vi.fn();
    const { ctx } = makeCtx({ kind: "blocked", detail: "d/server.key" }, null);
    await postTurnCommit(ctx, {
      sessionDir: "/workspace", sessionId: "s1", emit, turnSummary: "a turn",
    });
    const notices = emit.mock.calls.map(([m]) => JSON.stringify(m)).join("\n");
    expect(notices).toContain("server.key");
    expect(notices).toContain("NOT committed");
  });

  it("does not retire a standing secret block when nothing was staged", async () => {
    const { ctx, setSecretBlock } = makeCtx({ kind: "blocked", detail: "d/server.key" }, null);
    await postTurnCommit(ctx, {
      sessionDir: "/workspace", sessionId: "s1", emit: vi.fn(), turnSummary: "a turn",
    });
    expect(setSecretBlock).not.toHaveBeenCalledWith("s1", null);
  });

  it("still retires the block on an `omitted` commit, which DID stage and scan", async () => {
    const { ctx, setSecretBlock } = makeCtx({ kind: "omitted", detail: "pgdata/" }, "abc1234");
    await postTurnCommit(ctx, {
      sessionDir: "/workspace", sessionId: "s1", emit: vi.fn(), turnSummary: "a turn",
    });
    expect(setSecretBlock).toHaveBeenCalledWith("s1", null);
  });
});

describe("postTurnCommit — an auto-commit that threw", () => {
  function makeThrowingCtx(err: Error) {
    const append = vi.fn();
    const ctx = {
      createGitManager: vi.fn(() => ({
        autoCommit: vi.fn(() => Promise.reject(err)),
        getHeadHash: vi.fn(async () => "head"),
      })),
      chatHistoryManager: { updateLastMessage: vi.fn(() => null), indexOfMessageId: vi.fn(() => -1), append },
      sessionManager: {
        get: vi.fn(() => ({ id: "s1" } as SessionInfo)),
        setWorkspaceBlock: vi.fn(() => false),
        getSecretBlock: vi.fn(() => undefined),
        setSecretBlock: vi.fn(),
      },
      scheduleAutoPush: vi.fn(),
    } as unknown as Parameters<typeof postTurnCommit>[0];
    return { ctx, append };
  }

  it("reports the failure to the user and still rethrows", async () => {
    const emit = vi.fn();
    const { ctx, append } = makeThrowingCtx(new Error("fatal: Unable to create '/w/.git/index.lock': File exists."));

    await expect(postTurnCommit(ctx, {
      sessionDir: "/workspace", sessionId: "s1", emit, turnSummary: "a turn",
    })).rejects.toThrow("index.lock");

    expect(append).toHaveBeenCalled();
    const notices = emit.mock.calls.map(([m]) => JSON.stringify(m)).join("\n");
    expect(notices).toContain("NOT committed");
    expect(notices).toContain("index.lock");
  });

  it("rethrows unchanged when there is no session to report into", async () => {
    const { ctx, append } = makeThrowingCtx(new Error("boom"));
    await expect(postTurnCommit(ctx, {
      sessionDir: "/workspace", sessionId: undefined, emit: vi.fn(), turnSummary: "a turn",
    })).rejects.toThrow("boom");
    expect(append).not.toHaveBeenCalled();
  });
});

describe("postTurnCommit — .git is reconciled before the commit, not only after", () => {
  const chown = vi.mocked(chownWorkspaceGitToSessionWorker);

  function makeCtxWithCommit(autoCommit: ReturnType<typeof vi.fn>) {
    return {
      createGitManager: vi.fn(() => ({ autoCommit, getHeadHash: vi.fn(async () => "head") })),
      chatHistoryManager: { updateLastMessage: vi.fn(() => null), indexOfMessageId: vi.fn(() => -1), append: vi.fn() },
      sessionManager: {
        get: vi.fn(() => ({ id: "s1" } as SessionInfo)),
        setWorkspaceBlock: vi.fn(() => false),
        getSecretBlock: vi.fn(() => undefined),
        setSecretBlock: vi.fn(),
      },
      scheduleAutoPush: vi.fn(),
    } as unknown as Parameters<typeof postTurnCommit>[0];
  }

  it("chowns before autoCommit AND after it", async () => {
    chown.mockClear();
    const autoCommit = vi.fn(async () => ({
      commitHash: "abc123", conflictedFiles: [], rebaseInProgress: false, secretFindings: [],
    }));

    await postTurnCommit(makeCtxWithCommit(autoCommit), {
      sessionDir: "/workspace", sessionId: "s1", emit: vi.fn(), turnSummary: "a turn",
    });

    expect(chown).toHaveBeenCalledTimes(2);
    expect(chown.mock.invocationCallOrder[0]).toBeLessThan(autoCommit.mock.invocationCallOrder[0]);
    expect(chown.mock.invocationCallOrder[1]).toBeGreaterThan(autoCommit.mock.invocationCallOrder[0]);
  });

  it("still chowns first when the commit throws — the reported production path", async () => {
    chown.mockClear();
    const err = new Error("fatal: could not open '.git/COMMIT_EDITMSG': Permission denied");
    const autoCommit = vi.fn(() => Promise.reject(err));

    await expect(postTurnCommit(makeCtxWithCommit(autoCommit), {
      sessionDir: "/workspace", sessionId: "s1", emit: vi.fn(), turnSummary: "a turn",
    })).rejects.toThrow("COMMIT_EDITMSG");

    expect(chown).toHaveBeenCalledTimes(2);
    expect(chown.mock.invocationCallOrder[0]).toBeLessThan(autoCommit.mock.invocationCallOrder[0]);
  });

  it("does not touch .git at all for a kind that never commits", async () => {
    chown.mockClear();
    const ctx = {
      createGitManager: vi.fn(),
      chatHistoryManager: { updateLastMessage: vi.fn(), indexOfMessageId: vi.fn() },
      sessionManager: {
        get: vi.fn(() => ({ id: "s1", kind: "ops" } as SessionInfo)),
        setWorkspaceBlock: vi.fn(() => false),
        getSecretBlock: vi.fn(() => undefined),
        setSecretBlock: vi.fn(),
      },
      scheduleAutoPush: vi.fn(),
    } as unknown as Parameters<typeof postTurnCommit>[0];

    await postTurnCommit(ctx, {
      sessionDir: "/workspace", sessionId: "s1", emit: vi.fn(), turnSummary: "a turn",
    });

    expect(chown).not.toHaveBeenCalled();
  });
});

describe("postTurnCommit — a branch already ahead of its remote", () => {
  function makeIdleTurnCtx(opts: {
    ahead: number;
    behind?: number;
    branch?: string | null;
    session?: Partial<SessionInfo>;
    secretBlocked?: boolean;
  }) {
    const autoCommit = vi.fn(async () => ({
      commitHash: null, conflictedFiles: [], rebaseInProgress: false, secretFindings: [],
    }));
    // HEAD never moves: the shape of every recovery turn on a clean tree.
    const getHeadHash = vi.fn(async () => "head1");
    const currentBranchOrNull = vi.fn(async () => opts.branch === undefined ? "shipit/abc" : opts.branch);
    const aheadBehind = vi.fn(async () => ({ ahead: opts.ahead, behind: opts.behind ?? 0 }));
    const isAncestor = vi.fn(async () => true);
    const scheduleAutoPush = vi.fn();
    const ctx = {
      createGitManager: vi.fn(() => ({ autoCommit, getHeadHash, currentBranchOrNull, aheadBehind, isAncestor })),
      chatHistoryManager: { updateLastMessage: vi.fn(), indexOfMessageId: vi.fn(), append: vi.fn() },
      sessionManager: {
        get: vi.fn(() => (opts.session ? ({ id: "s1", ...opts.session } as SessionInfo) : undefined)),
        getPrStatus: vi.fn(() => null),
        setWorkspaceBlock: vi.fn(() => false),
        getSecretBlock: vi.fn(() => (opts.secretBlocked ? { findings: [], at: "", notifyCount: 0 } : undefined)),
        setSecretBlock: vi.fn(),
      },
      scheduleAutoPush,
    } as unknown as Parameters<typeof postTurnCommit>[0];
    return { ctx, scheduleAutoPush, aheadBehind };
  }

  const runTurn = (ctx: Parameters<typeof postTurnCommit>[0]) =>
    postTurnCommit(ctx, {
      sessionDir: "/workspace", sessionId: "s1", emit: vi.fn(), turnSummary: "a recovery turn",
      turnStartHeadHash: "head1",
    });

  it("arms no push when nothing moved and the branch matches its remote", async () => {
    const { ctx, scheduleAutoPush } = makeIdleTurnCtx({ ahead: 0 });
    expect(await runTurn(ctx)).toBeNull();
    expect(scheduleAutoPush).not.toHaveBeenCalled();
  });

  it("arms the push when the branch is ahead, though this turn moved nothing", async () => {
    const { ctx, scheduleAutoPush } = makeIdleTurnCtx({ ahead: 2 });
    expect(await runTurn(ctx)).toBeNull();
    expect(scheduleAutoPush).toHaveBeenCalledTimes(1);
    expect(scheduleAutoPush).toHaveBeenCalledWith(expect.anything(), "s1");
  });

  it("leaves a diverged branch alone — a plain push is rejected and a force push discards the remote", async () => {
    const { ctx, scheduleAutoPush } = makeIdleTurnCtx({ ahead: 2, behind: 3 });
    await runTurn(ctx);
    expect(scheduleAutoPush).not.toHaveBeenCalled();
  });

  it("leaves a branch that is only behind alone", async () => {
    const { ctx, scheduleAutoPush } = makeIdleTurnCtx({ ahead: 0, behind: 4 });
    await runTurn(ctx);
    expect(scheduleAutoPush).not.toHaveBeenCalled();
  });

  it("still refuses an ahead branch stacked on a merged pull request", async () => {
    const { ctx, scheduleAutoPush } = makeIdleTurnCtx({
      ahead: 2,
      session: { mergedAt: new Date().toISOString(), mergedHeadSha: "merged1" },
    });
    await runTurn(ctx);
    expect(scheduleAutoPush).not.toHaveBeenCalled();
  });

  it("reads local refs only — the clean turn must not grow a network fetch", async () => {
    const { ctx, aheadBehind } = makeIdleTurnCtx({ ahead: 1 });
    await runTurn(ctx);
    expect(aheadBehind).toHaveBeenCalledWith("refs/remotes/origin/shipit/abc");
  });

  // The block is cleared earlier in this same call once the working tree is
  // clean, so the reading has to be taken before that — otherwise the repair
  // becomes the thing that publishes the commit the scan just refused.
  it("does not repair a session that was secret-blocked when the turn ended", async () => {
    const { ctx, scheduleAutoPush } = makeIdleTurnCtx({ ahead: 2, secretBlocked: true });
    await runTurn(ctx);
    expect(scheduleAutoPush).not.toHaveBeenCalled();
  });

  it("stays quiet on a detached HEAD, where there is no branch to push", async () => {
    const { ctx, scheduleAutoPush } = makeIdleTurnCtx({ ahead: 2, branch: null });
    await runTurn(ctx);
    expect(scheduleAutoPush).not.toHaveBeenCalled();
  });
});

// docs/266-orchestrator-git-trust-boundary E4 (req 10). A notice that is only
// emitted survives a reconnect and then vanishes on reload, so assert BOTH
// halves: the live message and the persisted history row.
describe("postTurnCommit — a failed project hook is reported and persisted", () => {
  function makeHookCtx(hookFailure: { kind: "failed" | "timeout"; output: string } | null) {
    const append = vi.fn();
    const autoCommit = vi.fn(async () => ({
      commitHash: "abc1234",
      conflictedFiles: [],
      rebaseInProgress: false,
      secretFindings: [],
      unreadable: null,
      hookFailure,
    }));
    const ctx = {
      createGitManager: vi.fn(() => ({
        autoCommit,
        getHeadHash: vi.fn(async () => "oldhead"),
        currentBranchOrNull: vi.fn(async () => null),
        isRebaseInProgress: vi.fn(async () => false),
        isMergeOrSequencerInProgress: vi.fn(async () => false),
      })),
      chatHistoryManager: {
        updateLastMessage: vi.fn(() => null),
        indexOfMessageId: vi.fn(() => -1),
        append,
      },
      sessionManager: {
        get: vi.fn(() => undefined),
        setWorkspaceBlock: vi.fn(() => false),
        getSecretBlock: vi.fn(() => undefined),
        setSecretBlock: vi.fn(),
      },
      scheduleAutoPush: vi.fn(),
    } as unknown as Parameters<typeof postTurnCommit>[0];
    return { ctx, append };
  }

  it("emits and persists a notice naming what the hook printed", async () => {
    const emit = vi.fn();
    const { ctx, append } = makeHookCtx({ kind: "failed", output: "lint found 3 problems" });

    const hash = await postTurnCommit(ctx, {
      sessionDir: "/workspace", sessionId: "s1", emit, turnSummary: "a turn",
    });

    expect(hash).toBe("abc1234");
    const notice = emit.mock.calls
      .map(([m]) => m as { type: string; message?: string })
      .find((m) => m.type === "system_notice");
    expect(notice?.message).toContain("lint found 3 problems");
    expect(notice?.message).toContain("committed");
    expect(append).toHaveBeenCalledWith(
      "s1",
      expect.objectContaining({ notice: true, text: expect.stringContaining("lint found 3 problems") }),
    );
  });

  it("says nothing when every hook passed", async () => {
    const emit = vi.fn();
    const { ctx, append } = makeHookCtx(null);

    await postTurnCommit(ctx, {
      sessionDir: "/workspace", sessionId: "s1", emit, turnSummary: "a turn",
    });

    expect(append).not.toHaveBeenCalled();
    expect(emit.mock.calls.map(([m]) => (m as { type: string }).type))
      .not.toContain("system_notice");
  });
});
