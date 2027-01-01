import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseManager } from "../shared/database.js";
import { GitManager } from "../shared/git.js";
import { doneSessionTest } from "../shared/session-resolution.js";
import type { PrStatusSummary, SessionListRow } from "../shared/types.js";
import { initGlobalGitConfig, setGitIdentity } from "./git-config.js";
import { createMergedSessionSettler, RECHECK_AFTER_MS, SETTLE_AFTER_MS } from "./merged-session-settler.js";
import { countLiveChildren } from "./services/child-sessions.js";
import type { SessionRunnerRegistry } from "./session-runner.js";
import { SessionManager } from "./sessions.js";

const ID = "child";
const PR = { number: 7, url: "u", title: "t", baseBranch: "main" };

describe("docs/316-done-sessions-return-memory req 13 — a merged session at rest is done again", () => {
  let root: string;
  let workDir: string;
  let db: DatabaseManager;
  let sessions: SessionManager;
  let runner: { agentBusy: boolean; queueLength: number } | undefined;
  let workerWorks: boolean;
  let broadcasts: { event: string; settledAt: string | undefined }[];
  let onGit: () => void;
  let onProbe: () => void;
  let gitReads: number;
  let settle: () => Promise<void>;
  let origGitConfigGlobal: string | undefined;

  const run = (cmd: string, cwd = workDir): string => execSync(cmd, { cwd, stdio: "pipe" }).toString().trim();
  const registry = { get: () => runner } as unknown as SessionRunnerRegistry;
  const wait = (ms: number): void => { vi.setSystemTime(Date.now() + ms); };
  const isDone = (): boolean => doneSessionTest(sessions.listAll(), () => false)(sessions.get(ID)!);
  /** What the start of any turn records. */
  const startTurn = (): void => { wait(1_000); sessions.track(ID); };
  const rest = async (): Promise<void> => {
    await settle();
    wait(SETTLE_AFTER_MS);
    await settle();
  };

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    root = fs.mkdtempSync(path.join(os.tmpdir(), "shipit-settle-"));
    origGitConfigGlobal = process.env.GIT_CONFIG_GLOBAL;
    initGlobalGitConfig(path.join(root, "credentials"));
    setGitIdentity("Test", "test@test.com");
    const bare = path.join(root, "bare.git");
    workDir = path.join(root, "work");
    fs.mkdirSync(bare);
    fs.mkdirSync(workDir);
    run("git init --bare -b main", bare);
    run(`git clone ${bare} .`);
    run("git checkout -b main && git commit --allow-empty -m base && git push origin main");
    run("git checkout -b feature");
    fs.writeFileSync(path.join(workDir, "feature.txt"), "work\n");
    run("git add -A && git commit -m work && git push origin feature");

    db = new DatabaseManager(path.join(root, "test.db"));
    sessions = new SessionManager(db);
    sessions.track(ID, "Child", workDir);
    db.db.prepare("UPDATE sessions SET branch = 'feature', merged_at = ? WHERE id = ?").run(new Date().toISOString(), ID);
    sessions.setMergedHeadSha(ID, run("git rev-parse HEAD"));
    sessions.setPrStatus(ID, { prState: "merged", prNumber: 7, baseBranch: "main" } as PrStatusSummary);

    runner = { agentBusy: false, queueLength: 0 };
    workerWorks = false;
    broadcasts = [];
    onGit = () => {};
    onProbe = () => {};
    gitReads = 0;
    settle = createMergedSessionSettler({
      sessionManager: sessions,
      runnerRegistry: registry,
      createGitManager: (dir) => { gitReads++; onGit(); return new GitManager(dir); },
      workAfterRestart: () => { onProbe(); return Promise.resolve(workerWorks ? "working" : "idle"); },
      sseBroadcast: (event, data) => {
        const row = (data as { sessions: SessionListRow[] }).sessions.find((s) => s.id === ID);
        broadcasts.push({ event, settledAt: row?.settledAt });
      },
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    db.close();
    if (origGitConfigGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = origGitConfigGlobal;
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("settles after 10 minutes, frees the parent's slot, and tells the browser", async () => {
    startTurn();
    expect(countLiveChildren(sessions, registry, [sessions.get(ID)!])).toBe(1);
    await settle();
    wait(SETTLE_AFTER_MS - 1_000);
    await settle();
    expect(isDone()).toBe(false);
    wait(1_000);
    await settle();
    expect(isDone()).toBe(true);
    expect(countLiveChildren(sessions, registry, [sessions.get(ID)!])).toBe(0);
    expect(broadcasts).toEqual([{ event: "session_list", settledAt: new Date().toISOString() }]);
  });

  it("settles after the turn's branch reset ended the merge record", async () => {
    startTurn();
    run("git reset --hard origin/main");
    sessions.clearMerged(ID, PR);
    sessions.setPrStatus(ID, null);
    expect(sessions.get(ID)!.mergedAt).toBeUndefined();
    await rest();
    expect(isDone()).toBe(true);
  });

  it("is reopened by the next turn, and settles again", async () => {
    startTurn();
    await rest();
    startTurn();
    expect(isDone()).toBe(false);
    await rest();
    expect(isDone()).toBe(true);
  });

  it("starts the 10 minutes again with each turn", async () => {
    startTurn();
    await settle();
    wait(SETTLE_AFTER_MS - 1_000);
    startTurn();
    await settle();
    expect(isDone()).toBe(false);
  });

  it("starts the 10 minutes when the agent stops", async () => {
    startTurn();
    runner!.agentBusy = true;
    await rest();
    runner!.agentBusy = false;
    await settle();
    expect(isDone()).toBe(false);
    wait(SETTLE_AFTER_MS);
    await settle();
    expect(isDone()).toBe(true);
  });

  it.each<[string, () => void]>([
    ["a new commit", () => { run("git commit --allow-empty -m more"); }],
    ["an uncommitted edit", () => { fs.writeFileSync(path.join(workDir, "feature.txt"), "edit\n"); }],
    ["new work after a branch reset", () => {
      run("git reset --hard origin/main && git commit --allow-empty -m more");
      sessions.clearMerged(ID, PR);
    }],
    ["an open pull request", () => { sessions.setPrStatus(ID, { prState: "open", prNumber: 8 } as PrStatusSummary); }],
  ])("stays active with %s, and does not read the branch on each pass", async (_name, change) => {
    startTurn();
    change();
    await rest();
    const reads = gitReads;
    wait(30_000);
    await settle();
    expect(isDone()).toBe(false);
    expect(gitReads).toBe(reads);
  });

  it("stays active with an edit in a directory that git cannot read", async () => {
    fs.mkdirSync(path.join(workDir, "data"));
    fs.writeFileSync(path.join(workDir, "data", "f"), "1\n");
    run("git add -A && git commit -m data");
    sessions.setMergedHeadSha(ID, run("git rev-parse HEAD"));
    fs.writeFileSync(path.join(workDir, "data", "f"), "22\n");
    fs.chmodSync(path.join(workDir, "data"), 0o000);
    try {
      startTurn();
      await rest();
      expect(gitReads).toBe(1);
      expect(isDone()).toBe(false);
    } finally {
      fs.chmodSync(path.join(workDir, "data"), 0o755);
    }
  });

  it("checks again later when the first read failed", async () => {
    startTurn();
    onGit = () => { throw new Error("busy"); };
    await rest();
    expect(isDone()).toBe(false);
    onGit = () => {};
    wait(RECHECK_AFTER_MS);
    await settle();
    expect(isDone()).toBe(true);
  });

  it.each<[string, () => void]>([
    ["an open question", () => { db.db.prepare("UPDATE sessions SET awaiting_answer = 1").run(); }],
    ["an armed timer", () => { db.db.prepare("UPDATE sessions SET timer_due_at = '2099-01-01T00:00:00.000Z'").run(); }],
    ["a queued message", () => { runner!.queueLength = 1; }],
    ["a failed turn", () => { db.db.prepare("UPDATE sessions SET last_turn_outcome = 'errored'").run(); }],
  ])("does not settle with %s", async (_name, open) => {
    startTurn();
    open();
    await rest();
    expect(sessions.get(ID)!.settledAt).toBeUndefined();
    expect(gitReads).toBe(0);
  });

  it("does not settle while the worker holds work that no runner shows, and does soon after", async () => {
    startTurn();
    workerWorks = true;
    await rest();
    expect(isDone()).toBe(false);
    workerWorks = false;
    wait(SETTLE_AFTER_MS);
    await settle();
    expect(isDone()).toBe(true);
  });

  it("sees the last edit of work that ends while the worker is asked", async () => {
    startTurn();
    onProbe = () => { fs.writeFileSync(path.join(workDir, "feature.txt"), "last edit\n"); };
    await rest();
    expect(isDone()).toBe(false);
  });

  it("is active again when a pull request opens with no turn", async () => {
    run("git reset --hard origin/main");
    sessions.clearMerged(ID, PR);
    await rest();
    expect(isDone()).toBe(true);
    sessions.setPrStatus(ID, { prState: "open", prNumber: 8 } as PrStatusSummary);
    expect(isDone()).toBe(false);
  });

  it("does not settle when a pull request opens while the branch is read", async () => {
    startTurn();
    onGit = () => { sessions.setPrStatus(ID, { prState: "open", prNumber: 8 } as PrStatusSummary); };
    await rest();
    expect(isDone()).toBe(false);
  });

  it("does not settle a session whose pull request never merged", async () => {
    sessions.clearMerged(ID, null);
    await rest();
    expect(sessions.get(ID)!.settledAt).toBeUndefined();
  });

  it("does not settle when a turn starts while the branch is read", async () => {
    startTurn();
    onGit = startTurn;
    await rest();
    expect(isDone()).toBe(false);
    expect(broadcasts).toEqual([]);
  });

  it("is active again when its branch moves to the base", async () => {
    startTurn();
    await rest();
    sessions.clearMerged(ID, PR);
    expect(isDone()).toBe(false);
  });
});
