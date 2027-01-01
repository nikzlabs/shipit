// docs/316-done-sessions-return-memory req 13 — a session is marked done by its own agent, by the
// session that started it, or by an API client. Nothing marks it because time passed.
import fs from "node:fs";
import path from "node:path";
import type { GitManager } from "../../shared/git.js";
import type { LastTurnOutcome, SessionInfo } from "../../shared/types.js";
import { isArchived } from "../archived-session.js";
import { nextSendOrder } from "../queue-identity.js";
import type { WorkAfterRestart } from "../restart-turn-reattach.js";
import type { SessionRunnerInterface, SessionRunnerRegistry } from "../session-runner.js";
import type { SessionManager } from "../sessions.js";
import { runnerTurnOutcome } from "../turn-settlement.js";
import { stoppedByUser } from "../turn-stop-request.js";
import { getErrorMessage } from "../validation.js";
import { countLiveChildren } from "./child-sessions.js";
import { ServiceError } from "./types.js";

export interface SessionDoneMarksDeps {
  sessionManager: Pick<
    SessionManager,
    "get" | "getPrStatus" | "isArchiving" | "findChildren" | "agentCardsOffBy" | "getQuotaResume" | "setMarkedDone" | "list" | "appendPendingAgentNotice"
  >;
  runnerRegistry: Pick<SessionRunnerRegistry, "get">;
  createGitManager: (dir: string) => GitManager;
  /** After a restart a worker can hold work that no runner shows. */
  workAfterRestart: (sessionId: string) => Promise<WorkAfterRestart>;
  hasUnreadMessages: (sessionId: string) => boolean;
  /** A proposal or a request on a card that the user has not decided. */
  hasUndecidedCard: (sessionId: string) => boolean;
  sseBroadcast: (event: string, data: unknown) => void;
}

export interface DoneMarkResult {
  sessionId: string;
  done: boolean;
  /** `turn-end`: ShipIt checks again and marks the session when the running turn is over. */
  effective: "now" | "turn-end";
}

interface PendingMark {
  runner: WeakRef<SessionRunnerInterface>;
  turnEpoch: number;
  /** Against `SteeredMessage.recordOrder`: a later message came after the agent's call. */
  order: number;
}

type Runner = SessionRunnerInterface | undefined;

export class SessionDoneMarks {
  // In memory: a restart loses a request, and the session stays active.
  private readonly pending = new Map<string, PendingMark>();
  /** The newest request per session: one that is still checking stores nothing once a later one came. */
  private readonly newest = new Map<string, symbol>();

  constructor(private readonly deps: SessionDoneMarksDeps) {}

  /** `self`: the session's own agent asks, so a running turn is its own. `parentId`: this parent asks. */
  async mark(sessionId: string, opts: { self?: boolean; parentId?: string } = {}): Promise<DoneMarkResult> {
    const session = this.require(sessionId);
    const runner = this.deps.runnerRegistry.get(sessionId);
    const inOwnTurn = opts.self === true && runner?.running === true;
    const request = this.newRequest(sessionId);
    // Before the checks below, which wait: a message that comes meanwhile is a new one.
    const pending: PendingMark | undefined = runner && {
      runner: new WeakRef(runner),
      turnEpoch: runner.turnEpoch,
      order: nextSendOrder(),
    };
    const refusal = this.openItem(session, runner, inOwnTurn)
      ?? (inOwnTurn ? null : await this.workerWork(sessionId))
      ?? await this.unshippedWork(session);
    if (refusal) throw refused(refusal);

    const now = this.deps.runnerRegistry.get(sessionId);
    if (this.newest.get(sessionId) !== request) throw refused("a later request replaced this one");
    if (inOwnTurn) {
      if (!pending || now !== runner || !now?.running || now.turnEpoch !== pending.turnEpoch) {
        throw refused("its turn is over");
      }
      this.pending.set(sessionId, pending);
      return { sessionId, done: true, effective: "turn-end" };
    }
    const changed = this.changedSince(session, now);
    if (changed) throw refused(changed);
    if (opts.parentId !== undefined && this.deps.sessionManager.get(sessionId)?.parentSessionId !== opts.parentId) {
      throw refused("another session is its parent now");
    }
    this.store(sessionId, true);
    return { sessionId, done: true, effective: "now" };
  }

  unmark(sessionId: string): DoneMarkResult {
    const session = this.require(sessionId);
    this.newRequest(sessionId);
    if (session.markedDoneAt) this.store(sessionId, false);
    return { sessionId, done: false, effective: "now" };
  }

  /** Something new came for the session: a mark that is asked for and not set yet is void. */
  cancelRequest(sessionId: string): void {
    this.newRequest(sessionId);
  }

  /** The runner's last post-turn step is over, or an install ended. */
  onRunnerSettled(sessionId: string): void {
    const pending = this.pending.get(sessionId);
    if (!pending) return;
    const runner = this.deps.runnerRegistry.get(sessionId);
    const sameTurn = runner !== undefined && runner === pending.runner.deref() && runner.turnEpoch === pending.turnEpoch;
    // An earlier turn can release its work before this one's end is recorded.
    const outcome = sameTurn ? runnerTurnOutcome(runner, pending.turnEpoch) : undefined;
    if (sameTurn && (runner.running || runner.postTurnWorkInFlight || !outcome)) return;
    this.pending.delete(sessionId);
    if (!sameTurn || !outcome) return;
    void this.applyPending(sessionId, runner, pending, outcome).catch((err: unknown) => {
      console.error(`[done-mark] marking ${sessionId} at its turn's end failed:`, getErrorMessage(err));
    });
  }

  private async applyPending(sessionId: string, runner: SessionRunnerInterface, pending: PendingMark, outcome: LastTurnOutcome): Promise<void> {
    const session = this.deps.sessionManager.get(sessionId);
    if (!session) return;
    const request = this.newest.get(sessionId);
    const refusal = this.turnProblem(runner, pending, outcome)
      ?? this.openItem(session, runner, false)
      ?? await this.workerWork(sessionId)
      ?? await this.unshippedWork(session)
      ?? this.changedSince(session, this.deps.runnerRegistry.get(sessionId));
    if (this.newest.get(sessionId) !== request) return;
    if (!refusal) {
      this.store(sessionId, true);
      return;
    }
    console.log(`[done-mark] ${sessionId} stays active at its turn's end: ${refusal}`);
    this.deps.sessionManager.appendPendingAgentNotice(
      sessionId,
      `[System] You marked this session done, but it stayed active when the turn ended: ${refusal}.`,
    );
  }

  private newRequest(sessionId: string): symbol {
    const request = Symbol(sessionId);
    this.newest.set(sessionId, request);
    this.pending.delete(sessionId);
    return request;
  }

  private turnProblem(runner: SessionRunnerInterface, { order }: PendingMark, outcome: LastTurnOutcome): string | null {
    if (stoppedByUser(runner)) return "the user stopped the turn";
    if (runner.lastTurnErrored || outcome !== "ok") return "the turn ended with an error";
    return runner.steeredMessages.some((s) => (s.recordOrder ?? 0) > order) ? "a message arrived in the turn after you marked it" : null;
  }

  private changedSince(before: SessionInfo, runner: Runner): string | null {
    const now = this.deps.sessionManager.get(before.id);
    if (now?.lastUsedAt !== before.lastUsedAt) return "a new turn started";
    return this.openItem(now, runner, false);
  }

  private openItem(session: SessionInfo, runner: Runner, inOwnTurn: boolean): string | null {
    if (isArchived(this.deps.sessionManager, session.id)) return "it is archived";
    if (session.scheduleId) return "it is a scheduled run, which ShipIt finishes by itself";
    if (session.awaitingAnswer || runner?.awaitingUserAnswer || (runner?.awaitingPermissionIds.size ?? 0) > 0) {
      return "a question waits for the user's answer";
    }
    if (this.deps.hasUndecidedCard(session.id)) return "a card waits for the user's decision";
    if (session.agentGoal?.status === "active") return "its agent works toward a goal";
    if (session.timerDueAt) return "a timer is armed";
    if (this.deps.hasUnreadMessages(session.id)) return "its inbox has a message that its agent has not read";
    if (session.sessionStatus?.needsYou?.length && !this.deps.sessionManager.agentCardsOffBy(session.id)) {
      return "its status card lists a step for the user";
    }
    const resume = this.deps.sessionManager.getQuotaResume(session.id);
    if (resume?.lastUsedAt === session.lastUsedAt) return "ShipIt is going to continue it after a provider error";
    if (session.workspaceBlock) return "ShipIt could not commit its workspace";
    const pr = this.deps.sessionManager.getPrStatus(session.id);
    if (pr?.prState === "open") return `its pull request #${pr.prNumber} is open`;
    const unfinished = countLiveChildren(
      this.deps.sessionManager, this.deps.runnerRegistry, this.deps.sessionManager.findChildren(session.id),
    );
    if (unfinished > 0) return `${unfinished} of the sessions that it started are not done`;
    // ShipIt records a PR that the agent opens before it reads that PR's state.
    if (session.prNumber !== undefined && pr?.prNumber !== session.prNumber) {
      return `ShipIt does not know the state of its pull request #${session.prNumber} yet`;
    }
    if (!runner) return null;
    if (runner.queueLength > 0) return "a message waits in its queue";
    if (runner.steeredMessages.some((s) => !s.delivered)) {
      return "a message that arrived during the turn may not have reached the agent";
    }
    if (runner.backgroundWorkDescriptions.length > 0) {
      return `background work still runs (${runner.backgroundWorkDescriptions.join(", ")})`;
    }
    return !inOwnTurn && runner.agentBusy ? "its agent is working" : null;
  }

  private async workerWork(sessionId: string): Promise<string | null> {
    return await this.deps.workAfterRestart(sessionId) === "idle" ? null : "its container may still be working";
  }

  private async unshippedWork(session: SessionInfo): Promise<string | null> {
    const dir = session.workspaceDir;
    if (!dir || !fs.existsSync(dir)) return "its workspace is stored away, so ShipIt cannot check it for work that did not ship";
    if (!fs.existsSync(path.join(dir, ".git"))) {
      return session.remoteUrl ? "its workspace has no git data, so ShipIt cannot check it for work that did not ship" : null;
    }
    try {
      const git = this.deps.createGitManager(dir);
      if (await git.rebaseInProgressState() !== false || await git.isMergeOrSequencerInProgress()) {
        return "a rebase or a merge is in progress";
      }
      if (session.branch && await git.currentBranchOrNull() !== session.branch) {
        return `${session.branch} is not checked out, so ShipIt cannot check it for work that did not ship`;
      }
      const tree = await git.inspectWorkingTree();
      if (!tree.clean || tree.unreadable) return "its workspace has uncommitted changes";
      if (!(await git.getRemotes()).some((r) => r.name === "origin")) {
        return session.remoteUrl ? "its workspace lost its origin, so ShipIt cannot check it for work that did not ship" : null;
      }
      const head = await git.getHeadHash();
      const shipped = session.mergedHeadSha ?? session.previousMergedPr?.mergedHeadSha;
      if (head && head === shipped) return null;
      const base = this.deps.sessionManager.getPrStatus(session.id)?.baseBranch
        ?? session.previousMergedPr?.baseBranch
        ?? await git.getDefaultBranch();
      if (head && await git.isAncestor(head, `origin/${base}`)) return null;
      return `its branch has commits that are not in ${base}`;
    } catch (err) {
      return `ShipIt could not read its branch (${getErrorMessage(err)})`;
    }
  }

  private store(sessionId: string, done: boolean): void {
    this.deps.sessionManager.setMarkedDone(sessionId, done);
    console.log(`[done-mark] ${sessionId} is ${done ? "marked done" : "active again"}`);
    this.deps.sseBroadcast("session_list", { sessions: this.deps.sessionManager.list() });
  }

  private require(sessionId: string): SessionInfo {
    const session = this.deps.sessionManager.get(sessionId);
    if (!session || session.warm) throw new ServiceError(404, "Session not found");
    return session;
  }
}

export async function setDoneMark(
  marks: SessionDoneMarks | undefined,
  sessionId: string,
  done: unknown,
  opts: { self?: boolean; parentId?: string } = {},
): Promise<DoneMarkResult> {
  if (!marks) throw new ServiceError(503, "ShipIt cannot mark sessions done here");
  if (typeof done !== "boolean") throw new ServiceError(400, "done must be a boolean");
  return done ? await marks.mark(sessionId, opts) : marks.unmark(sessionId);
}

function refused(reason: string): ServiceError {
  return new ServiceError(409, `The session stays active: ${reason}.`);
}
