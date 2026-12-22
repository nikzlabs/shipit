import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { GitManager } from "../shared/git.js";
import { runGit } from "../shared/run-git.js";
import { RepoGit, type GitRemoteCredential } from "./repo-git.js";
import { confineGitDiscovery } from "./git-config.js";
import { buildApp } from "./index.js";
import type { AuthManager } from "./agents/claude/auth-manager.js";
import type { GitHubAuthManager } from "./github-auth.js";
import {
  FakeClaudeProcess,
  StubAuthManager,
  StubGitHubAuthManager,
  createTestCredentialStore,
  createTestDatabaseManager,
} from "./integration_tests/test-helpers.js";

const OUTER_URL = "https://example.com/outer/project.git";
const INNER_URL = "https://example.com/inner/project.git";
const CREDENTIAL: GitRemoteCredential = {
  origin: "https://example.com",
  token: { username: "x-access-token", password: "test-token" },
};

let outer: string;
let stateDir: string;
let sessionsRoot: string;
let emptyCache: string;
let savedCeiling: string | undefined;

function outerGit(...args: string[]): string {
  return execFileSync("git", args, { cwd: outer, encoding: "utf8" }).trim();
}

function outerState(): Record<string, string> {
  return {
    config: fs.readFileSync(path.join(outer, ".git", "config"), "utf8"),
    refs: outerGit("for-each-ref"),
    status: outerGit("status", "--porcelain", "--untracked-files=no"),
  };
}

beforeEach(() => {
  savedCeiling = process.env.GIT_CEILING_DIRECTORIES;
  Reflect.deleteProperty(process.env, "GIT_CEILING_DIRECTORIES");
  outer = fs.mkdtempSync(path.join(os.tmpdir(), "shipit-enclosing-"));
  outerGit("init", "-q", "-b", "main");
  outerGit("config", "user.email", "test@example.com");
  outerGit("config", "user.name", "Test");
  outerGit("commit", "-q", "--allow-empty", "--no-gpg-sign", "-m", "outer");
  outerGit("remote", "add", "origin", OUTER_URL);
  // The dogfood layout: ShipIt's state directory sits inside a checkout.
  stateDir = path.join(outer, ".inner-shipit");
  sessionsRoot = path.join(outer, "sessions");
  emptyCache = path.join(stateDir, "repo-cache", "abc123");
  fs.mkdirSync(emptyCache, { recursive: true });
});

afterEach(() => {
  if (savedCeiling === undefined) Reflect.deleteProperty(process.env, "GIT_CEILING_DIRECTORIES");
  else process.env.GIT_CEILING_DIRECTORIES = savedCeiling;
  fs.rmSync(outer, { recursive: true, force: true });
});

it("control: unconfined git in an empty cache rewrites the enclosing checkout", async () => {
  await new RepoGit(emptyCache).setRemoteUrl(INNER_URL);
  expect(outerGit("remote", "get-url", "origin")).toBe(INNER_URL);
});

it("buildApp confines git to the state directory and the sessions root", async () => {
  const databaseManager = createTestDatabaseManager();
  const app = await buildApp({
    databaseManager,
    credentialStore: createTestCredentialStore(stateDir),
    authManager: new StubAuthManager() as unknown as AuthManager,
    githubAuthManager: new StubGitHubAuthManager() as unknown as GitHubAuthManager,
    agentFactory: () => new FakeClaudeProcess() as never,
    workspaceDir: outer,
    stateDir,
    serveStatic: false,
  });
  try {
    expect(process.env.GIT_CEILING_DIRECTORIES?.split(path.delimiter)).toEqual([stateDir, outer, sessionsRoot]);
  } finally {
    await app.close();
    databaseManager.close();
  }
});

describe("confineGitDiscovery", () => {
  beforeEach(() => confineGitDiscovery([stateDir, sessionsRoot]));

  it("RepoGit on an empty cache fails and leaves the enclosing checkout alone", async () => {
    const before = outerState();
    const head = outerGit("rev-parse", "HEAD");
    const cache = new RepoGit(emptyCache);

    await expect(cache.setRemoteUrl(INNER_URL)).rejects.toThrow(/not a git repository/);
    await expect(cache.fetchCache(0)).rejects.toThrow(/not in a git directory|not a git repository/);
    await expect(cache.createInitialCommit()).rejects.toThrow(/not a git repository/);
    expect(await cache.readHead()).toBe("unknown");
    expect(await cache.resolveDefaultBranchCommit()).toBeNull();
    expect(await cache.isEmpty()).toBe(true);
    expect(await cache.isAncestor(head, head)).toBe(false);

    expect(outerState()).toEqual(before);
  });

  it("covers the credentialed instances, whose environment is rebuilt", async () => {
    const before = outerState();
    const cache = new RepoGit(emptyCache, CREDENTIAL);

    await expect(cache.deleteBranch("main")).rejects.toThrow(/not a git repository/);
    await expect(cache.fetch("origin", "main")).rejects.toThrow(/not a git repository/);

    expect(outerState()).toEqual(before);
  });

  it("covers a session workspace that lost its repository", async () => {
    const workspace = path.join(sessionsRoot, "s1", "workspace");
    fs.mkdirSync(workspace, { recursive: true });
    fs.writeFileSync(path.join(workspace, "file.txt"), "work\n");
    const before = outerState();

    await expect(new GitManager(workspace).autoCommit("a turn")).rejects.toThrow(/not a git repository/);

    expect(outerState()).toEqual(before);
  });

  it.each([
    ["an empty cache", () => emptyCache],
    ["the state directory itself", () => stateDir],
  ])("covers a raw git spawn in %s", async (_name, dir) => {
    const result = await runGit(["rev-parse", "HEAD"], dir(), 10_000);
    expect(result.code).not.toBe(0);
    expect(result.stderr).toMatch(/not a git repository/);
  });

  it("still finds a repository from its own subdirectory", async () => {
    const workspace = path.join(sessionsRoot, "s1", "workspace");
    fs.mkdirSync(workspace, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: workspace });
    const sub = path.join(workspace, "a", "b");
    fs.mkdirSync(sub, { recursive: true });

    const result = await runGit(["rev-parse", "--show-toplevel"], sub, 10_000);
    expect(result.stdout.trim()).toBe(fs.realpathSync(workspace));
  });

  it("keeps an inherited list as it was, after its own entries, and does not repeat them", () => {
    process.env.GIT_CEILING_DIRECTORIES = ":/already/set";
    confineGitDiscovery([stateDir]);
    confineGitDiscovery([stateDir]);
    expect(process.env.GIT_CEILING_DIRECTORIES).toBe(`${stateDir}:${outer}::/already/set`);
  });
});
