import { CONTAINER_SESSION_ID_LABEL, type SessionContainerManager } from "./session-container.js";
import type { SessionManager } from "./sessions.js";
import type { ChatHistoryManager } from "./chat-history.js";
import type { SessionInbox } from "./services/session-inbox.js";
import { isArchived } from "./archived-session.js";
import { getErrorMessage } from "./validation.js";

export interface InterruptedTurnDeps {
  containerManager: SessionContainerManager | null;
  sessionManager: Pick<SessionManager, "get" | "isArchiving" | "setLastTurnErrored">;
  chatHistoryManager: Pick<ChatHistoryManager, "sessionsWithInProgressRows" | "closeInterruptedTurn">;
  sessionInbox?: Pick<SessionInbox, "add">;
  now?: () => Date;
}

const PROBE_TIMEOUT_MS = 3000;

/**
 * Session containers have no restart policy, so a host shutdown leaves them stopped. A container
 * that is not running holds no agent that could still run the turn. No answer counts as running.
 */
async function agentStoppedWithRestart(
  containerManager: SessionContainerManager | null,
  sessionId: string,
): Promise<boolean> {
  if (!containerManager) return true;
  try {
    const tracked = containerManager.get(sessionId);
    if (tracked) return tracked.status !== "running";
    const running = await containerManager.dockerClient.listContainers({
      filters: { label: [`${CONTAINER_SESSION_ID_LABEL}=${sessionId}`] },
      abortSignal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    return running.length === 0;
  } catch (err) {
    console.warn(`[interrupted-turn] could not tell whether ${sessionId}'s container runs: ${getErrorMessage(err)}`);
    return false;
  }
}

function utcMinute(date: Date): string {
  return `${date.toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

export function interruptedTurnNotice(restartedAt: Date): string {
  return `This turn was interrupted by a restart of ShipIt at ${utcMinute(restartedAt)}: the agent stopped`
    + " with it, and ShipIt does not continue the turn by itself."
    + " Files it changed before then are still in the workspace. Send a message to continue.";
}

export function interruptedChildNotice(child: { id: string; title: string }, restartedAt: Date): string {
  return [
    `Child session stopped mid-turn: ${child.title} (${child.id}).`,
    `A restart of ShipIt at ${utcMinute(restartedAt)} cut off its turn, and it does not continue by itself.`
      + " It did not stop on its own.",
    `Check it with \`shipit session view ${child.id}\` and send it a message to continue,`
      + " unless the user redirected the work.",
  ].join("\n");
}

/**
 * docs/357-interrupted-turn-notice — at boot, closes the rows of every turn whose agent died with
 * the restart, tells the session, and tells its parent's inbox. `skip` holds the sessions whose
 * worker answered: their turn was adopted, or it ended on a worker that outlived the restart.
 * Returns the sessions whose close failed, or null when it could not list them: nothing else may
 * close their rows before the next boot.
 */
export async function noticeInterruptedTurns(
  deps: InterruptedTurnDeps,
  skip: ReadonlySet<string>,
): Promise<Set<string> | null> {
  const { chatHistoryManager, sessionManager, containerManager, sessionInbox } = deps;
  const restartedAt = deps.now?.() ?? new Date();
  const notice = interruptedTurnNotice(restartedAt);
  const failed = new Set<string>();
  let sessionIds: string[];
  try {
    sessionIds = chatHistoryManager.sessionsWithInProgressRows().filter((id) => !skip.has(id));
  } catch (err) {
    console.error(`[interrupted-turn] listing unfinished turns failed: ${getErrorMessage(err)}`);
    return null;
  }
  for (const sessionId of sessionIds) {
    const session = sessionManager.get(sessionId);
    if (!session || isArchived(sessionManager, sessionId)) continue;
    if (!(await agentStoppedWithRestart(containerManager, sessionId))) continue;
    const parentId = session.parentSessionId;
    const tellParent = parentId && sessionInbox && sessionManager.get(parentId) && !isArchived(sessionManager, parentId)
      // In the transaction that closes the turn: a later boot finds no open rows to retry from.
      ? () => { sessionInbox.add(parentId, { body: interruptedChildNotice(session, restartedAt) }); }
      : undefined;
    const alongside = (): void => {
      sessionManager.setLastTurnErrored(sessionId, true);
      tellParent?.();
    };
    try {
      if (!chatHistoryManager.closeInterruptedTurn(sessionId, notice, alongside)) continue;
    } catch (err) {
      // Nothing was written: the turn stays open for the next boot.
      console.error(`[interrupted-turn] closing ${sessionId}'s interrupted turn failed: ${getErrorMessage(err)}`);
      failed.add(sessionId);
      continue;
    }
    const parentNote = tellParent ? `, and so has the inbox of its parent ${parentId}` : "";
    console.log(`[interrupted-turn] ${sessionId}'s turn was cut off by the restart; its chat has a notice${parentNote}`);
  }
  return failed;
}
