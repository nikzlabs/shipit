import fs from "node:fs";
import type { GitManager } from "../shared/git.js";
import { isTerminalPrResolved } from "../shared/session-resolution.js";
import type { SessionInfo } from "../shared/types.js";
import type { WorkAfterRestart } from "./restart-turn-reattach.js";
import type { SessionRunnerRegistry } from "./session-runner.js";
import type { SessionManager } from "./sessions.js";
import { computeResetBlocker } from "./services/pre-turn-reset.js";
import { getErrorMessage } from "./validation.js";

// docs/316-done-sessions-return-memory req 13.
export const SETTLE_AFTER_MS = 10 * 60 * 1000;
// The branch can become clean with no turn, and a git read can fail for a moment.
export const RECHECK_AFTER_MS = 60 * 60 * 1000;

export interface MergedSessionSettlerDeps {
  sessionManager: Pick<SessionManager, "listMerged" | "get" | "getPrStatus" | "markSettled" | "list">;
  runnerRegistry: Pick<SessionRunnerRegistry, "get">;
  /** Asks the worker itself: after a restart it can hold work that no runner shows. */
  workAfterRestart: (sessionId: string) => Promise<WorkAfterRestart>;
  createGitManager: (dir: string) => GitManager;
  sseBroadcast: (event: string, data: unknown) => void;
}

/**
 * A turn after the merge reopens a session, also one that changes nothing. This makes such a
 * session done again once it rests and its branch holds no work that did not ship.
 */
export function createMergedSessionSettler(deps: MergedSessionSettlerDeps): () => Promise<void> {
  const { sessionManager, runnerRegistry, workAfterRestart, createGitManager, sseBroadcast } = deps;
  const resting = new Map<string, { lastUsedAt: string; checkAt: number }>();
  let passRunning = false;

  function isAtRest(session: SessionInfo): boolean {
    if (session.archived || session.scheduleId || isTerminalPrResolved(session)) return false;
    if (session.awaitingAnswer || session.timerDueAt || session.workspaceBlock) return false;
    // A turn that failed or was refused left its work undone.
    if (session.lastTurnErrored || (session.lastTurnOutcome ?? "ok") !== "ok") return false;
    const runner = runnerRegistry.get(session.id);
    return !runner || (!runner.agentBusy && runner.queueLength === 0);
  }

  async function holdsOnlyShippedWork(session: SessionInfo, workspaceDir: string): Promise<boolean> {
    try {
      const git = createGitManager(workspaceDir);
      if (await computeResetBlocker(session, sessionManager.getPrStatus(session.id), git)) return false;
      // Git calls a tree clean when it cannot read a changed file in it.
      const tree = await git.inspectWorkingTree();
      return tree.clean && tree.unreadable === null;
    } catch (err) {
      console.warn(`[settle] could not read the branch of ${session.id}:`, getErrorMessage(err));
      return false;
    }
  }

  async function pass(): Promise<void> {
    const seen = new Set<string>();
    let settled = false;
    for (const session of sessionManager.listMerged()) {
      if (!isAtRest(session)) continue;
      seen.add(session.id);
      let rest = resting.get(session.id);
      if (rest?.lastUsedAt !== session.lastUsedAt) {
        rest = { lastUsedAt: session.lastUsedAt, checkAt: Date.now() + SETTLE_AFTER_MS };
        resting.set(session.id, rest);
      }
      if (Date.now() < rest.checkAt) continue;
      // A stored workspace is checked once it is back.
      if (!session.workspaceDir || !fs.existsSync(session.workspaceDir)) continue;
      rest.checkAt = Date.now() + RECHECK_AFTER_MS;
      // Before the git read, so that the last edit of work that ends now is seen.
      if (await workAfterRestart(session.id) !== "idle") {
        rest.checkAt = Date.now() + SETTLE_AFTER_MS;
        continue;
      }
      if (!await holdsOnlyShippedWork(session, session.workspaceDir)) continue;
      if (sessionManager.getPrStatus(session.id)?.prState === "open") continue;
      const now = sessionManager.get(session.id);
      if (now?.lastUsedAt !== session.lastUsedAt || !isAtRest(now)) {
        resting.delete(session.id);
        continue;
      }
      sessionManager.markSettled(session.id);
      settled = true;
      console.log(`[settle] ${session.id} is done again: its merged work stands and nothing is open`);
    }
    for (const id of resting.keys()) if (!seen.has(id)) resting.delete(id);
    if (settled) sseBroadcast("session_list", { sessions: sessionManager.list() });
  }

  return async () => {
    if (passRunning) return;
    passRunning = true;
    try {
      await pass();
    } finally {
      passRunning = false;
    }
  };
}
