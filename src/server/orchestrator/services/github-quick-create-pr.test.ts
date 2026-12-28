import { describe, it, expect, vi } from "vitest";
import { quickCreatePr } from "./github.js";
import type { GitManager } from "../../shared/git.js";
import type { GitHubAuthManager } from "../github-auth.js";
import type { ChatHistoryManager } from "../chat-history.js";

const REMOTE = "https://github.com/o/r.git";

function makeGit(over: Partial<Record<keyof GitManager, unknown>> = {}): GitManager {
  return {
    getRemotes: vi.fn(async () => [{ name: "origin", url: REMOTE }]),
    addRemote: vi.fn(async () => {}),
    getCurrentBranch: vi.fn(async () => "shipit/x"),
    push: vi.fn(async () => "pushed"),
    forcePush: vi.fn(async () => "force pushed"),
    remoteBranchMadeElsewhere: vi.fn(async () => false),
    isAncestor: vi.fn(async () => false),
    listRemoteBranches: vi.fn(async () => ["main", "release/v2"]),
    getDefaultBranch: vi.fn(async () => "main"),
    fetchBranch: vi.fn(async () => {}),
    commitSubjects: vi.fn(async () => [{ sha: "h", subject: "c1" }]),
    diffSummary: vi.fn(async () => []),
    diffStatVsBranch: vi.fn(async () => ({ insertions: 3, deletions: 1 })),
    ...over,
  } as unknown as GitManager;
}

function makeGitHub(): GitHubAuthManager {
  return {
    authenticated: true,
    findPullRequest: vi.fn(async () => null),
    createPullRequest: vi.fn(async () => ({
      success: true,
      url: "https://github.com/o/r/pull/99",
      number: 99,
    })),
  } as unknown as GitHubAuthManager;
}

const chatHistory = { load: () => [] } as unknown as ChatHistoryManager;
const generateText = async () => "## Summary\nbody";

describe("quickCreatePr (docs/202 re-arm overrides)", () => {
  it("targets the prior PR's base and force-pushes for a re-armed branch", async () => {
    const git = makeGit();
    const github = makeGitHub();

    const result = await quickCreatePr(
      git, github, chatHistory, generateText,
      "s1", "Title", "/ws/s1", REMOTE,
      { baseBranch: "release/v2", forceWithLease: true },
    );

    expect(git.forcePush).toHaveBeenCalledWith("origin", "shipit/x");
    expect(git.push).not.toHaveBeenCalled();
    expect(git.listRemoteBranches).not.toHaveBeenCalled();
    expect(github.createPullRequest).toHaveBeenCalledWith(
      expect.objectContaining({ base: "release/v2", head: "shipit/x" }),
    );
    expect(result.baseBranch).toBe("release/v2");
    expect(result.number).toBe(99);
  });

  it("does not push new commits to a branch that the remote had before the session", async () => {
    const git = makeGit({ remoteBranchMadeElsewhere: vi.fn(async () => true) });

    await expect(quickCreatePr(
      git, makeGitHub(), chatHistory, generateText,
      "s1", "Title", "/ws/s1", REMOTE,
      { baseBranch: "release/v2", forceWithLease: true, sessionBranch: "shipit/own" },
    )).rejects.toMatchObject({ statusCode: 409 });

    expect(git.push).not.toHaveBeenCalled();
    expect(git.forcePush).not.toHaveBeenCalled();
  });

  it("does not blame the token scope when only the repository URL contains 'workflow'", async () => {
    const git = makeGit({
      push: vi.fn(async () => { throw new Error("remote: Repository not found.\nfatal: repository 'https://github.com/acme/workflow-engine.git/' not found"); }),
    });

    await expect(quickCreatePr(git, makeGitHub(), chatHistory, generateText, "s1", "Title", "/ws/s1", REMOTE))
      .rejects.toMatchObject({ statusCode: 500, message: expect.stringContaining("Repository not found") });
  });

  it("uses a plain push + auto-detected base for a normal (non-re-armed) create", async () => {
    const git = makeGit();
    const github = makeGitHub();

    const result = await quickCreatePr(
      git, github, chatHistory, generateText,
      "s1", "Title", "/ws/s1", REMOTE,
    );

    expect(git.push).toHaveBeenCalledWith("origin", "shipit/x");
    expect(git.forcePush).not.toHaveBeenCalled();
    expect(github.createPullRequest).toHaveBeenCalledWith(
      expect.objectContaining({ base: "main" }),
    );
    expect(result.baseBranch).toBe("main");
  });
});

// The incident this guards: a workspace checked out on the base branch made
// `head` the base itself, and the re-arm path force-pushed it — publishing a
// session clone's copy of `main`, frozen at clone time.
describe("quickCreatePr refuses a shared branch as the PR head", () => {
  it("refuses, and pushes nothing, when the checkout is on the repository default", async () => {
    const git = makeGit({ getCurrentBranch: vi.fn(async () => "main") });
    const github = makeGitHub();

    await expect(
      quickCreatePr(
        git, github, chatHistory, generateText,
        "s1", "Title", "/ws/s1", REMOTE,
        { baseBranch: "release/v2", forceWithLease: true },
      ),
    ).rejects.toThrow(/not a branch of its own/);

    expect(git.forcePush).not.toHaveBeenCalled();
    expect(git.push).not.toHaveBeenCalled();
    expect(github.createPullRequest).not.toHaveBeenCalled();
  });

  it("refuses the base it would target even when that is not the default branch", async () => {
    const git = makeGit({ getCurrentBranch: vi.fn(async () => "release/v2") });

    await expect(
      quickCreatePr(
        git, makeGitHub(), chatHistory, generateText,
        "s1", "Title", "/ws/s1", REMOTE,
        { baseBranch: "release/v2", forceWithLease: true },
      ),
    ).rejects.toThrow(/not a branch of its own/);

    expect(git.forcePush).not.toHaveBeenCalled();
  });

  // An open PR already on that branch is reported, not re-pushed, so the
  // refusal must not fire before that lookup returns.
  it("still reports an existing PR discovered for the branch", async () => {
    const git = makeGit({ getCurrentBranch: vi.fn(async () => "main") });
    const github = makeGitHub();
    github.findPullRequest = vi.fn(async () => ({
      number: 7, url: "u", title: "t", body: "b", base: "release/v2",
    })) as unknown as GitHubAuthManager["findPullRequest"];

    const result = await quickCreatePr(
      git, github, chatHistory, generateText, "s1", "Title", "/ws/s1", REMOTE,
    );
    expect(result.alreadyExisted).toBe(true);
    expect(git.push).not.toHaveBeenCalled();
  });
});

describe("quickCreatePr when GitHub refuses the lookup of an existing pull request", () => {
  const REFUSED = "API rate limit exceeded";

  // Like the real manager: a refusal reads as null unless the caller asks for the reason.
  function makeRefusingGitHub(): GitHubAuthManager {
    const github = makeGitHub();
    github.findPullRequest = vi.fn<GitHubAuthManager["findPullRequest"]>(async (_owner, _repo, _head, opts) => {
      if (opts?.throwOnRefusal) throw new Error(REFUSED);
      return null;
    });
    return github;
  }

  it("gives GitHub's reason before anything is pushed", async () => {
    const git = makeGit();
    const github = makeRefusingGitHub();

    await expect(quickCreatePr(
      git, github, chatHistory, generateText, "s1", "Title", "/ws/s1", REMOTE,
    )).rejects.toThrow(REFUSED);

    expect(git.push).not.toHaveBeenCalled();
    expect(git.forcePush).not.toHaveBeenCalled();
    expect(github.createPullRequest).not.toHaveBeenCalled();
  });

  it("still pushes a re-armed branch, which the auto-push cannot do, and creates nothing", async () => {
    const git = makeGit();
    const github = makeRefusingGitHub();

    await expect(quickCreatePr(
      git, github, chatHistory, generateText, "s1", "Title", "/ws/s1", REMOTE,
      { baseBranch: "release/v2", forceWithLease: true },
    )).rejects.toThrow(REFUSED);

    expect(git.forcePush).toHaveBeenCalledWith("origin", "shipit/x");
    expect(github.createPullRequest).not.toHaveBeenCalled();
  });

  it("gives both reasons when the push of a re-armed branch fails too", async () => {
    const git = makeGit({ forcePush: vi.fn(async () => { throw new Error("stale info"); }) });

    const create = quickCreatePr(
      git, makeRefusingGitHub(), chatHistory, generateText, "s1", "Title", "/ws/s1", REMOTE,
      { baseBranch: "release/v2", forceWithLease: true },
    );

    await expect(create).rejects.toThrow("stale info");
    await expect(create).rejects.toThrow(REFUSED);
  });
});

describe("quickCreatePr — created vs discovered (docs/287)", () => {
  it("reports `alreadyExisted: false` and the repository when it creates the PR", async () => {
    const github = makeGitHub();

    const result = await quickCreatePr(
      makeGit(), github, chatHistory, generateText, "s1", "Title", "/ws/s1", REMOTE,
    );

    expect(github.createPullRequest).toHaveBeenCalled();
    expect(result.alreadyExisted).toBe(false);
    expect(result).toMatchObject({ owner: "o", repo: "r" });
  });

  it("reports `alreadyExisted: true` for a pull request it merely found", async () => {
    const github = makeGitHub();
    (github.findPullRequest as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({
      number: 41,
      url: "https://github.com/o/r/pull/41",
      title: "Opened by someone else",
      body: "",
      base: "main",
    });

    const result = await quickCreatePr(
      makeGit(), github, chatHistory, generateText, "s1", "Title", "/ws/s1", REMOTE,
    );

    expect(github.createPullRequest).not.toHaveBeenCalled();
    expect(result.number).toBe(41);
    expect(result.alreadyExisted).toBe(true);
  });
});

describe("quickCreatePr description fallback (docs/252 req 9)", () => {
  it("falls back to the generic description when generation returns nothing", async () => {
    const git = makeGit();
    const github = makeGitHub();

    await quickCreatePr(
      git, github, chatHistory, async () => "",
      "s1", "Title", "/ws/s1", REMOTE,
    );

    const body = (github.createPullRequest as unknown as ReturnType<typeof vi.fn>)
      .mock.calls[0][0].body as string;
    expect(body).toContain("## Summary");
    expect(body).toContain("c1");
  });

  it("falls back to the generic description when generation throws", async () => {
    const git = makeGit();
    const github = makeGitHub();

    await quickCreatePr(
      git, github, chatHistory, async () => { throw new Error("boom"); },
      "s1", "Title", "/ws/s1", REMOTE,
    );

    const body = (github.createPullRequest as unknown as ReturnType<typeof vi.fn>)
      .mock.calls[0][0].body as string;
    expect(body).toContain("## Summary");
  });

  it("passes the session id and purpose so the generation is routed and attributed", async () => {
    const git = makeGit();
    const github = makeGitHub();
    const generate = vi.fn(async () => "## Summary\nbody");

    await quickCreatePr(
      git, github, chatHistory, generate,
      "s1", "Title", "/ws/s1", REMOTE,
    );

    expect(generate).toHaveBeenCalledWith(
      expect.any(String),
      "/ws/s1",
      { sessionId: "s1", purpose: "pr-description" },
    );
  });
});
