import { afterEach, describe, expect, it, vi } from "vitest";
import type { GitManager } from "../../shared/git.js";
import type { CredentialStore } from "../credential-store.js";
import { GitHubAuthManager } from "../github-auth.js";
import { mockGitHubPulls } from "../github-pulls-test-helpers.js";
import { noCheckCommand } from "../pr-poller-test-helpers.js";
import { addIssueComment, agentCreatePr, commentOnPullRequest, findBranchPullRequest, getPrStatus, mergePullRequest, viewPullRequest } from "./github.js";
import { submitReviewComments } from "./github-pr-comments.js";

afterEach(() => vi.restoreAllMocks());

const REMOTE = "https://github.com/o/r.git";

const git = {
  getRemotes: async () => [{ name: "origin", url: REMOTE }],
  getCurrentBranch: async () => "shipit/work",
} as unknown as GitManager;

// Not `checkCredentials`, which writes the global git config.
function setToken(manager: GitHubAuthManager, token: string | null): GitHubAuthManager {
  (manager as unknown as { _token: string | null })._token = token;
  return manager;
}

const connected = setToken(new GitHubAuthManager("/unused", {} as CredentialStore), "tok");

const disconnected = new GitHubAuthManager("/unused", {} as CredentialStore);

function mockAnswer(payload: unknown, status: number): void {
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(JSON.stringify(payload), { status }));
}

describe("getPrStatus — no pull request and a lookup that failed are different answers", () => {
  it("answers null when GitHub has no pull request for the branch", async () => {
    mockAnswer([], 200);
    expect(await getPrStatus(connected, git, REMOTE)).toBeNull();
  });

  it("gives GitHub's reason when it refuses the lookup", async () => {
    mockAnswer({ message: "API rate limit exceeded" }, 403);
    await expect(getPrStatus(connected, git, REMOTE)).rejects.toThrow("API rate limit exceeded");
  });

  it("does not answer null when a moved repository's new name cannot be read", async () => {
    mockGitHubPulls({ formerly: "o/r", now: "neworg/r", unreadableName: true, prs: [] });
    await expect(getPrStatus(connected, git, REMOTE)).rejects.toThrow("moved");
  });

  it("does not answer null when GitHub is disconnected during the lookup", async () => {
    const manager = setToken(new GitHubAuthManager("/unused", {} as CredentialStore), "tok");
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      setToken(manager, null);
      return new Response("[]", { status: 200 });
    });
    await expect(getPrStatus(manager, git, REMOTE)).rejects.toThrow("Not authenticated");
  });

  it("says that GitHub is not connected", async () => {
    await expect(getPrStatus(disconnected, git)).rejects.toMatchObject({ statusCode: 401 });
  });

  it("answers null in a sandbox without a repository when GitHub is not connected", async () => {
    const empty = { getRemotes: async () => { throw new Error("not a git repository"); } } as unknown as GitManager;
    expect(await getPrStatus(disconnected, empty)).toBeNull();
  });

  it("leaves origin alone when GitHub is not connected", async () => {
    const addRemote = vi.fn();
    const cached = { getRemotes: async () => [{ name: "origin", url: "/repo-cache/r" }], addRemote } as unknown as GitManager;
    await expect(getPrStatus(disconnected, cached, REMOTE)).rejects.toMatchObject({ statusCode: 401 });
    expect(addRemote).not.toHaveBeenCalled();
  });

  it("answers null without a GitHub remote, connected or not", async () => {
    const local = { getRemotes: async () => [] } as unknown as GitManager;
    expect(await getPrStatus(connected, local)).toBeNull();
    expect(await getPrStatus(disconnected, local)).toBeNull();
  });
});

describe("the other lookups of the branch's pull request", () => {
  const REFUSED = "Resource not accessible";

  it("viewPullRequest gives GitHub's reason, and answers null when there is none", async () => {
    mockAnswer({ message: REFUSED }, 403);
    await expect(viewPullRequest(git, connected, { remoteUrl: REMOTE })).rejects.toThrow(REFUSED);

    vi.restoreAllMocks();
    mockAnswer([], 200);
    expect(await viewPullRequest(git, connected, { remoteUrl: REMOTE })).toBeNull();
  });

  it("does not answer null when only the lookup of open pull requests is refused", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => (input as string).includes("state=open")
      ? new Response(JSON.stringify({ message: REFUSED }), { status: 403 })
      : new Response("[]", { status: 200 }));
    await expect(viewPullRequest(git, connected, { remoteUrl: REMOTE })).rejects.toThrow(REFUSED);
  });

  it("the merge button gives GitHub's reason, and still says when there is no pull request", async () => {
    const merge = () => mergePullRequest(git, connected, "squash", REMOTE, { sessionId: "s1", mergeCheck: noCheckCommand });
    mockAnswer({ message: REFUSED }, 403);
    expect(await merge()).toEqual({ success: false, message: REFUSED });

    vi.restoreAllMocks();
    mockAnswer([], 200);
    expect(await merge()).toEqual({ success: false, message: "No active PR for current branch" });
  });

  it("the release preflight does not pass on a refused lookup", async () => {
    mockAnswer({ message: REFUSED }, 403);
    await expect(findBranchPullRequest(git, connected, "release/1.0.0", REMOTE)).rejects.toThrow(REFUSED);

    vi.restoreAllMocks();
    mockAnswer([], 200);
    expect(await findBranchPullRequest(git, connected, "release/1.0.0", REMOTE)).toBeNull();
  });

  it("sending review comments gives GitHub's reason, and still says when there is no pull request", async () => {
    const send = () => submitReviewComments(connected, git, [{ path: "a.ts", line: 1, body: "x" }], REMOTE);
    mockAnswer({ message: REFUSED }, 403);
    await expect(send()).rejects.toThrow(REFUSED);

    vi.restoreAllMocks();
    mockAnswer([], 200);
    await expect(send()).rejects.toMatchObject({ statusCode: 404, message: "No active PR for current branch" });
  });

  it("the comment box gives GitHub's reason, and still says when there is no pull request", async () => {
    const send = () => addIssueComment(git, connected, "hello", { remoteUrl: REMOTE });
    mockAnswer({ message: REFUSED }, 403);
    await expect(send()).rejects.toThrow(REFUSED);

    vi.restoreAllMocks();
    mockAnswer([], 200);
    await expect(send()).rejects.toMatchObject({ statusCode: 404, message: "No open PR for the current branch" });
  });

  it("a comment on a given number does not depend on the lookup", async () => {
    const url = "https://github.com/o/r/pull/7#issuecomment-1";
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => init?.method === "POST"
      ? new Response(JSON.stringify({ html_url: url }), { status: 201 })
      : new Response(JSON.stringify({ message: REFUSED }), { status: 403 }));
    expect(await commentOnPullRequest(git, connected, "hello", { number: 7, remoteUrl: REMOTE }))
      .toEqual({ number: 7, commentUrl: url });
  });

  it("agentCreatePr pushes and creates nothing after a refused lookup", async () => {
    const push = vi.fn();
    const own = {
      getRemotes: async () => [{ name: "origin", url: REMOTE }],
      getCurrentBranch: async () => "shipit/work",
      push,
      autoCommit: async () => ({ commitHash: null, secretFindings: [], conflictedFiles: [], rebaseInProgress: false }),
      getHeadHash: async () => "h1",
      getDefaultBranch: async () => "main",
      remoteBranchMadeElsewhere: async () => false,
    } as unknown as GitManager;
    mockAnswer({ message: REFUSED }, 403);

    await expect(agentCreatePr(own, connected, { title: "T", base: "main", remoteUrl: REMOTE })).rejects.toThrow(REFUSED);

    expect(push).not.toHaveBeenCalled();
    expect(vi.mocked(fetch).mock.calls.every(([, init]) => (init?.method ?? "GET") === "GET")).toBe(true);
  });
});
