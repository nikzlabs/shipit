import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { GitManager } from "../../shared/git.js";
import type { ChatHistoryManager } from "../chat-history.js";
import type { GitHubAuthManager } from "../github-auth.js";
import type { SessionRunnerRegistry } from "../session-runner.js";
import { agentCreatePr, quickCreatePr } from "./github.js";

const REMOTE = "https://github.com/o/r.git";

describe("the description of a new pull request covers the commits of the branch only", () => {
  let dir: string;
  let git: GitManager;
  let createPullRequest: ReturnType<typeof vi.fn<(args: { body: string }) => Promise<unknown>>>;
  let github: GitHubAuthManager;
  const run = (...args: string[]): string => execFileSync("git", args, { cwd: dir }).toString();
  const commit = (name: string, message: string): void => {
    fs.writeFileSync(path.join(dir, name), "line\n");
    run("add", "-A");
    run("commit", "-q", "--no-gpg-sign", "-m", message);
  };

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "vibe-pr-description-"));
    run("init", "-q", "-b", "main");
    run("config", "user.name", "T");
    run("config", "user.email", "t@t");
    commit("base-1.txt", "Base work one");
    commit("base-2.txt", "Base work two");
    run("remote", "add", "origin", REMOTE);
    run("update-ref", "refs/remotes/origin/main", "HEAD");
    run("checkout", "-q", "-b", "shipit/work");
    commit("server.ts", "Change the server");
    commit("client.ts", "Change the client");
    git = new GitManager(dir);
    vi.spyOn(git, "push").mockResolvedValue("");
    vi.spyOn(git, "remoteBranchMadeElsewhere").mockResolvedValue(false);
    vi.spyOn(git, "listRemoteBranches").mockResolvedValue(["main"]);
    vi.spyOn(git, "fetchBranch").mockResolvedValue();
    createPullRequest = vi.fn(async () => ({ success: true, url: "https://github.com/o/r/pull/1", number: 1 }));
    github = {
      authenticated: true,
      findPullRequest: vi.fn(async () => null),
      findPullRequestAnyState: vi.fn(async () => null),
      createPullRequest,
    } as unknown as GitHubAuthManager;
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  const quickCreate = (generateText: (prompt: string) => Promise<string>): Promise<unknown> => quickCreatePr(
    git, github, { load: () => [] } as unknown as ChatHistoryManager, generateText, "s1", "Title", dir, REMOTE,
  );
  const fill = (): Promise<unknown> => agentCreatePr(git, github, {
    title: "T", fill: true, sessionId: "s1",
    runnerRegistry: { get: () => ({ sessionId: "s1", emitMessage: vi.fn() }) } as unknown as SessionRunnerRegistry,
  });
  const body = (): string => createPullRequest.mock.calls[0][0].body;

  it("gives the text model every changed file and only the branch's commits", async () => {
    const generateText = vi.fn(async (_prompt: string) => "generated");
    await quickCreate(generateText);
    const prompt = generateText.mock.calls[0][0];
    expect(prompt).toContain("- server.ts (+1 -0)");
    expect(prompt).toContain("- client.ts (+1 -0)");
    expect(prompt).toContain("- Change the client\n- Change the server\n");
    expect(prompt).not.toContain("Base work");
    expect(prompt).not.toContain("base-2.txt");
  });

  it.each([
    ["the fallback description", () => quickCreate(async () => "")],
    ["gh pr create --fill", fill],
  ])("lists only the branch's commits in %s", async (_name, create) => {
    await create();
    expect(body()).toContain("## Changes\n- Change the client\n- Change the server");
    expect(body()).not.toContain("Base work");
  });

  it.each([
    ["the fallback description", () => quickCreate(async () => "")],
    ["gh pr create --fill", fill],
  ])("leaves out in %s what the base branch got in the meantime", async (_name, create) => {
    vi.mocked(git.fetchBranch).mockImplementation(async () => { run("update-ref", "refs/remotes/origin/main", "HEAD~1"); });
    await create();
    expect(body()).toContain("- Change the client");
    expect(body()).not.toContain("Change the server");
  });

  it.each([
    ["the fallback description", () => quickCreate(async () => "")],
    ["gh pr create --fill", fill],
  ])("names no commits in %s when the base cannot be found", async (_name, create) => {
    run("update-ref", "-d", "refs/remotes/origin/main");
    run("branch", "master", "HEAD~3");
    await create();
    expect(body()).toBe("Changes from ShipIt session.");
  });
});
