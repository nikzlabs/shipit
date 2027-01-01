import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseManager } from "../../shared/database.js";
import { GitManager } from "../../shared/git.js";
import type { PrStatusSummary } from "../../shared/types.js";
import { initGlobalGitConfig, setGitIdentity } from "../git-config.js";
import { nextSendOrder } from "../queue-identity.js";
import type { SessionRunnerInterface, SteeredMessage } from "../session-runner.js";
import { SessionManager } from "../sessions.js";
import { noteRunnerTurnEnd } from "../turn-settlement.js";
import { countLiveChildren } from "./child-sessions.js";
import { SessionDoneMarks } from "./session-done-mark.js";

const ID = "child";

describe("docs/316-done-sessions-return-memory req 13 — the done mark", () => {
  let root: string;
  let workDir: string;
  let db: DatabaseManager;
  let sessions: SessionManager;
  let runner: {
    running: boolean; agentBusy: boolean; postTurnWorkInFlight: boolean; queueLength: number; turnEpoch: number;
    backgroundWorkDescriptions: string[]; steeredMessages: Partial<SteeredMessage>[]; lastTurnErrored: boolean;
    awaitingUserAnswer: boolean; awaitingPermissionIds: Set<string>;
  };
  let unreadInbox: boolean;
  let undecidedCard: boolean;
  let onProbe: () => void;
  let onGit: () => void;
  let work: "idle" | "working";
  let marks: SessionDoneMarks;
  let origGitConfigGlobal: string | undefined;

  const run = (cmd: string, cwd = workDir): string => execSync(cmd, { cwd, stdio: "pipe" }).toString().trim();
  const isMarked = (): boolean => sessions.get(ID)?.markedDoneAt !== undefined;
  const set = (sql: string): void => { db.db.prepare(`UPDATE sessions SET ${sql}`).run(); };
  const notice = (): string => sessions.get(ID)?.pendingAgentNotice ?? "";
  const startTurn = (): void => {
    sessions.track(ID);
    Object.assign(runner, { running: true, agentBusy: true, turnEpoch: runner.turnEpoch + 1, steeredMessages: [] });
  };
  const endTurn = async (outcome: "ok" | "errored" = "ok"): Promise<void> => {
    Object.assign(runner, { running: false, agentBusy: false });
    noteRunnerTurnEnd(runner, runner.turnEpoch, outcome);
    marks.onRunnerSettled(ID);
    await vi.waitFor(() => { expect(isMarked() || notice() !== "").toBe(true); });
  };

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "shipit-done-"));
    origGitConfigGlobal = process.env.GIT_CONFIG_GLOBAL;
    initGlobalGitConfig(path.join(root, "credentials"));
    setGitIdentity("Test", "test@test.com");
    const bare = path.join(root, "bare.git");
    workDir = path.join(root, "work");
    fs.mkdirSync(bare);
    fs.mkdirSync(workDir);
    run("git init --bare -b main", bare);
    run(`git clone ${bare} .`);
    run("git checkout -b main && git commit --allow-empty -m base && git push origin main && git checkout -b feature");

    db = new DatabaseManager(path.join(root, "test.db"));
    sessions = new SessionManager(db);
    sessions.track(ID, "Child", workDir);
    runner = {
      running: false, agentBusy: false, postTurnWorkInFlight: false, queueLength: 0, turnEpoch: 1,
      backgroundWorkDescriptions: [], steeredMessages: [], lastTurnErrored: false,
      awaitingUserAnswer: false, awaitingPermissionIds: new Set(),
    };
    unreadInbox = false;
    undecidedCard = false;
    onProbe = () => {};
    onGit = () => {};
    work = "idle";
    marks = new SessionDoneMarks({
      sessionManager: sessions,
      runnerRegistry: { get: () => runner as unknown as SessionRunnerInterface },
      createGitManager: (dir) => { onGit(); return new GitManager(dir); },
      workAfterRestart: () => { onProbe(); return Promise.resolve(work); },
      hasUnreadMessages: () => unreadInbox,
      hasUndecidedCard: () => undecidedCard,
      sseBroadcast: () => {},
    });
    sessions.setDoneMarkEndedListener((id) => { marks.cancelRequest(id); });
  });

  afterEach(() => {
    db.close();
    if (origGitConfigGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = origGitConfigGlobal;
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("marks a session at rest at once, frees its parent's slot, and is taken back", async () => {
    const registry = { get: () => undefined } as never;
    expect(countLiveChildren(sessions, registry, [sessions.get(ID)!])).toBe(1);
    await expect(marks.mark(ID)).resolves.toEqual({ sessionId: ID, done: true, effective: "now" });
    expect(countLiveChildren(sessions, registry, [sessions.get(ID)!])).toBe(0);
    marks.unmark(ID);
    expect(isMarked()).toBe(false);
  });

  it("accepts the merged commit of a squash merge", async () => {
    run("git commit --allow-empty -m work");
    sessions.markMerged(ID);
    sessions.setMergedHeadSha(ID, run("git rev-parse HEAD"));
    await marks.mark(ID);
    expect(isMarked()).toBe(true);
  });

  it.each<[string, RegExp, () => void]>([
    ["a commit that did not ship", /commits that are not in main/, () => { run("git commit --allow-empty -m more"); }],
    ["another branch checked out", /feature is not checked out/, () => {
      set("branch = 'feature'");
      run("git commit --allow-empty -m work && git checkout main");
    }],
    ["an uncommitted edit", /uncommitted/, () => { fs.writeFileSync(path.join(workDir, "f"), "x"); }],
    ["a workspace that is stored away", /stored away/, () => { fs.rmSync(workDir, { recursive: true }); }],
    ["an open pull request", /#8 is open/, () => { sessions.setPrStatus(ID, { prState: "open", prNumber: 8 } as PrStatusSummary); }],
    ["a question", /question/, () => { set("awaiting_answer = 1"); }],
    ["a question that only the runner knows", /question/, () => { runner.awaitingUserAnswer = true; }],
    ["a permission request", /question/, () => { runner.awaitingPermissionIds.add("p"); }],
    ["an active goal", /goal/, () => {
      sessions.setAgentGoal(ID, {
        objective: "o", status: "active", tokenBudget: null, tokensUsed: 0, timeUsedSeconds: 0, updatedAt: 1,
      });
    }],
    ["a pull request whose state is not read yet", /#9 yet/, () => { sessions.recordPrProvenance(ID, 9, "github.com/o/r"); }],
    ["a second pull request that is not read yet, after a merge", /#9 yet/, () => {
      sessions.markMerged(ID);
      sessions.setPrStatus(ID, { prState: "merged", prNumber: 8 } as PrStatusSummary);
      sessions.recordPrProvenance(ID, 9, "github.com/o/r");
    }],
    ["a card that the user has not decided", /card waits/, () => { undecidedCard = true; }],
    ["a repository whose clone lost its origin", /lost its origin/, () => {
      set("remote_url = 'https://github.com/o/r'");
      run("git remote remove origin");
    }],
    ["an unread message in its inbox", /inbox/, () => { unreadInbox = true; }],
    ["a timer", /timer/, () => { set("timer_due_at = '2099-01-01T00:00:00.000Z'"); }],
    ["a step for the user on its status card", /step for the user/, () => { set(`session_status = '{"status":"s","needsYou":["Pick a region"],"updatedAt":"2027-01-01T00:00:00.000Z"}'`); }],
    ["a continuation that ShipIt planned", /continue it/, () => {
      sessions.setQuotaResume(ID, { agentId: "claude", cause: "transient", lastUsedAt: sessions.get(ID)!.lastUsedAt, wakeAttempts: 0 });
    }],
    ["a message that the agent may not have read", /may not have reached/, () => { runner.steeredMessages = [{ recordOrder: 1 }]; }],
    ["a queued message", /queue/, () => { runner.queueLength = 1; }],
    ["background work", /background work still runs \(npm test\)/, () => { runner.backgroundWorkDescriptions = ["npm test"]; }],
    ["a running turn that is not the caller's", /agent is working/, () => { startTurn(); }],
    ["a session it started that is not done", /1 of the sessions/, () => {
      sessions.track("grandkid", "G");
      sessions.setParentSession("grandkid", ID);
    }],
    ["a repository without its git data", /no git data/, () => {
      set("remote_url = 'https://github.com/o/r'");
      fs.rmSync(path.join(workDir, ".git"), { recursive: true });
    }],
    ["work that only the worker knows", /container/, () => { work = "working"; }],
    ["a turn that starts during the check", /new turn/, () => { onProbe = () => { set("last_used_at = '2099-01-01T00:00:00.000Z'"); }; }],
  ])("is refused with %s", async (_name, reason, open) => {
    open();
    await expect(marks.mark(ID)).rejects.toThrow(reason);
    expect(isMarked()).toBe(false);
  });

  it("is refused when the parent that asks is not the parent any more", async () => {
    sessions.track("parent", "P");
    sessions.setParentSession(ID, "parent");
    onProbe = () => { sessions.moveToParent(ID, null); };
    await expect(marks.mark(ID, { parentId: "parent" })).rejects.toThrow(/another session/);
    expect(isMarked()).toBe(false);
  });

  it("does not overtake an undo that comes while it checks", async () => {
    onProbe = () => { marks.unmark(ID); };
    await expect(marks.mark(ID)).rejects.toThrow(/later request/);
    expect(isMarked()).toBe(false);
  });

  describe("by the session's own agent", () => {
    const markInTurn = async (): Promise<void> => {
      startTurn();
      await expect(marks.mark(ID, { self: true })).resolves.toMatchObject({ effective: "turn-end" });
      expect(isMarked()).toBe(false);
    };

    it("takes effect after the turn and its last step", async () => {
      await markInTurn();
      marks.onRunnerSettled(ID);
      Object.assign(runner, { running: false, postTurnWorkInFlight: true });
      marks.onRunnerSettled(ID);
      await new Promise((r) => { setTimeout(r, 50); });
      expect(isMarked()).toBe(false);
      runner.postTurnWorkInFlight = false;
      await endTurn();
      expect(isMarked()).toBe(true);
    });

    it("is refused at once while something is open", async () => {
      startTurn();
      runner.backgroundWorkDescriptions = ["npm test"];
      await expect(marks.mark(ID, { self: true })).rejects.toThrow(/background work/);
    });

    it.each<[string, RegExp, () => void]>([
      ["a commit after the call", /commits/, () => { run("git commit --allow-empty -m more"); }],
      ["a question after the call", /question/, () => { set("awaiting_answer = 1"); }],
      ["an error", /error/, () => { runner.lastTurnErrored = true; }],
      ["a message after the call", /message arrived/, () => { runner.steeredMessages.push({ recordOrder: nextSendOrder(), delivered: true }); }],
    ])("does not take effect with %s, and tells the agent", async (_name, reason, act) => {
      await markInTurn();
      act();
      await endTurn();
      expect(isMarked()).toBe(false);
      expect(notice()).toMatch(reason);
    });

    it("does not take effect with an exit without a result", async () => {
      await markInTurn();
      await endTurn("errored");
      expect(notice()).toMatch(/error/);
    });

    it("waits for the end of its own turn while an earlier one releases its work", async () => {
      await markInTurn();
      Object.assign(runner, { running: false, agentBusy: false });
      noteRunnerTurnEnd(runner, runner.turnEpoch - 1, "ok");
      marks.onRunnerSettled(ID);
      await new Promise((r) => { setTimeout(r, 300); });
      expect(isMarked()).toBe(false);
      await endTurn();
      expect(isMarked()).toBe(true);
    });

    it("is refused while a message in the turn may be unread", async () => {
      startTurn();
      runner.steeredMessages = [{ clientRequestId: "m1", recordOrder: nextSendOrder() }];
      await expect(marks.mark(ID, { self: true })).rejects.toThrow(/may not have reached/);
      runner.steeredMessages = [{ ...runner.steeredMessages[0], delivered: true }];
      await expect(marks.mark(ID, { self: true })).resolves.toMatchObject({ effective: "turn-end" });
    });

    it("does not take effect with a message that arrives while the call is checked", async () => {
      onGit = () => {
        onGit = () => {};
        runner.steeredMessages.push({ recordOrder: nextSendOrder(), delivered: true, clientRequestId: "m1" });
      };
      await markInTurn();
      await endTurn();
      expect(isMarked()).toBe(false);
    });

    it.each<[string, () => void]>([
      ["the next turn starts first", () => { startTurn(); }],
      ["it is taken back in the turn", () => { marks.unmark(ID); }],
      ["something new comes in the turn", () => { sessions.endDoneMark(ID); }],
      ["it is taken back while the end is checked", () => { onProbe = () => { marks.unmark(ID); }; }],
    ])("is dropped when %s", async (_name, act) => {
      await markInTurn();
      act();
      Object.assign(runner, { running: false, agentBusy: false });
      noteRunnerTurnEnd(runner, 2, "ok");
      marks.onRunnerSettled(ID);
      await new Promise((r) => { setTimeout(r, 300); });
      expect(isMarked()).toBe(false);
      expect(notice()).toBe("");
    });
  });
});
