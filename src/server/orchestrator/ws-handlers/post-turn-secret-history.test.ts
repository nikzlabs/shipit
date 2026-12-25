import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { postTurnCommit } from "./post-turn.js";
import { GitManager } from "../../shared/git.js";
import { SessionManager } from "../sessions.js";
import type { DatabaseManager } from "../../shared/database.js";
import type { WsServerMessage } from "../../shared/types.js";
import { createTestDatabaseManager } from "../integration_tests/test-helpers.js";

// Built at runtime so this (non-allowlisted) test file carries no literal token.
const FAKE_PAT = `ghp_${"A".repeat(36)}`;
const BRANCH = "shipit/work";

describe("postTurnCommit — a refused commit stays off the remote while the branch holds it", () => {
  let tmpDir: string;
  let workspace: string;
  let remote: string;
  let dbManager: DatabaseManager;
  let sessionManager: SessionManager;
  let armed: number;
  let emitted: WsServerMessage[];
  let prompts: string[];

  const run = (cwd: string, ...args: string[]): string =>
    execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const git = (...args: string[]): string => run(workspace, ...args);
  const put = (name: string, content: string): void => fs.writeFileSync(path.join(workspace, name), content);

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "shipit-secret-history-"));
    workspace = path.join(tmpDir, "workspace");
    remote = path.join(tmpDir, "remote.git");
    execFileSync("git", ["init", "-q", "--bare", "-b", "main", remote]);
    execFileSync("git", ["clone", "-q", remote, workspace], { stdio: "ignore" });
    git("config", "user.email", "test@example.com");
    git("config", "user.name", "Test");
    git("checkout", "-q", "-b", "main");
    put("README.md", "seed\n");
    git("add", "-A");
    git("commit", "-q", "-m", "init");
    git("push", "-q", "-u", "origin", "main");
    git("checkout", "-q", "-b", BRANCH);

    dbManager = createTestDatabaseManager();
    sessionManager = new SessionManager(dbManager);
    sessionManager.track("s1", "Test", workspace);
    armed = 0;
    emitted = [];
    prompts = [];
  });

  afterEach(() => {
    dbManager.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  async function turn(work: () => void): Promise<string | null> {
    const turnStartHeadHash = git("rev-parse", "HEAD");
    work();
    let pushes: Promise<unknown> = Promise.resolve();
    const hash = await postTurnCommit(
      {
        createGitManager: (dir: string) => new GitManager(dir),
        chatHistoryManager: { append: vi.fn(), updateLastMessage: vi.fn(() => null), indexOfMessageId: vi.fn(() => -1) },
        sessionManager,
        scheduleAutoPush: (manager: GitManager) => {
          armed += 1;
          pushes = manager.push("origin", BRANCH);
        },
      } as unknown as Parameters<typeof postTurnCommit>[0],
      {
        sessionDir: workspace,
        sessionId: "s1",
        emit: (m) => emitted.push(m),
        turnSummary: "a turn",
        turnStartHeadHash,
        runner: { running: false, dispatch: (d: { text: string }) => prompts.push(d.text) } as never,
      },
    );
    await pushes;
    return hash;
  }

  const agentCommitsToken = (): void => {
    put("config.ts", `export const token = "${FAKE_PAT}";\n`);
    git("add", "-A");
    git("commit", "-q", "-m", "add config");
  };
  const cleanConfig = (): void => put("config.ts", "export const token = process.env.TOKEN;\n");
  const remoteBranch = (): string => run(remote, "branch", "--list", BRANCH);

  it("stays refused after a later turn that only cleans the file", async () => {
    await turn(agentCommitsToken);
    expect(sessionManager.getSecretBlock("s1")).toBeDefined();

    const hash = await turn(cleanConfig);

    expect(hash).toBeTruthy();
    expect(armed).toBe(0);
    expect(remoteBranch()).toBe("");
    expect(sessionManager.getSecretBlock("s1")?.committed).toBe(true);
  });

  it("stays refused after later turns that change nothing", async () => {
    await turn(agentCommitsToken);
    await turn(() => undefined);
    await turn(() => undefined);

    expect(armed).toBe(0);
    expect(remoteBranch()).toBe("");
    expect(sessionManager.getSecretBlock("s1")).toBeDefined();
  });

  it("scans the agent's own commit when ShipIt adds one on top in the same turn", async () => {
    await turn(() => {
      agentCommitsToken();
      cleanConfig();
    });

    expect(armed).toBe(0);
    expect(sessionManager.getSecretBlock("s1")).toBeDefined();
  });

  it("scans each commit of the turn, not only the turn's net change", async () => {
    await turn(() => {
      agentCommitsToken();
      cleanConfig();
      git("commit", "-q", "-am", "read it from the environment");
    });

    expect(armed).toBe(0);
    expect(sessionManager.getSecretBlock("s1")).toBeDefined();
  });

  it("pushes and withdraws the block once the commit is rewritten without it", async () => {
    await turn(agentCommitsToken);
    await turn(() => {
      cleanConfig();
      git("commit", "-q", "-a", "--amend", "--no-edit");
    });

    expect(sessionManager.getSecretBlock("s1")).toBeUndefined();
    expect(armed).toBe(1);
    expect(run(remote, "rev-parse", BRANCH)).toBe(git("rev-parse", "HEAD"));
  });

  it("tells the agent that the commit itself must be rewritten", async () => {
    await turn(agentCommitsToken);

    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain("config.ts:1");
    expect(prompts[0]).toContain("--amend");
    expect(prompts[0]).toMatch(/Do NOT silence the scanner/);
    expect(prompts[0]).not.toContain("still in the working tree");
  });

  it("does not flag commits that came from the remote base branch", async () => {
    const other = path.join(tmpDir, "other");
    execFileSync("git", ["clone", "-q", remote, other], { stdio: "ignore" });
    fs.writeFileSync(path.join(other, "fixture.txt"), `${FAKE_PAT}\n`);
    run(other, "add", "-A");
    run(other, "-c", "user.email=o@example.com", "-c", "user.name=Other", "commit", "-q", "-m", "fixture");
    run(other, "push", "-q", "origin", "main");

    await turn(() => {
      git("fetch", "-q", "origin");
      git("merge", "-q", "--no-ff", "-m", "merge base", "origin/main");
    });

    expect(sessionManager.getSecretBlock("s1")).toBeUndefined();
    expect(armed).toBe(1);
  });
});
