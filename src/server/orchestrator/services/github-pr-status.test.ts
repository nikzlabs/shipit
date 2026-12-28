import { afterEach, describe, expect, it, vi } from "vitest";
import type { GitManager } from "../../shared/git.js";
import type { CredentialStore } from "../credential-store.js";
import { GitHubAuthManager } from "../github-auth.js";
import { mockGitHubPulls } from "../github-pulls-test-helpers.js";
import { getPrStatus } from "./github.js";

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
