import type { SessionManager } from "../sessions.js";
import type { SessionRunnerRegistry } from "../session-runner.js";
import type { ScheduleRunner } from "../schedule-runner.js";
import { releaseIdleResidents } from "../resident-spawn-guard.js";
import { ServiceError } from "./types.js";

export interface SetAgentCardsDeps {
  sessionManager: SessionManager;
  runnerRegistry: Pick<SessionRunnerRegistry, "get">;
  scheduleRunner?: Pick<ScheduleRunner, "decideRunFinished">;
  sseBroadcast: (event: string, data: unknown) => void;
}

/** What a changed card mode needs beside the write, for the sessions in `changed`. */
export function applyAgentCardsChange(deps: SetAgentCardsDeps, changed: readonly string[], reason: string): void {
  const { sessionManager } = deps;
  releaseIdleResidents(deps.runnerRegistry, changed, reason);
  // A run's manual steps are on the card: its list row and its "finished" change with it.
  const runs = changed.filter((id) => sessionManager.get(id)?.scheduleId);
  if (runs.length > 0) {
    deps.sseBroadcast("session_list", { sessions: sessionManager.list() });
    for (const id of runs) deps.scheduleRunner?.decideRunFinished(id);
  }
}

export function setSessionAgentCards(
  deps: SetAgentCardsDeps,
  sessionId: string,
  enabled: boolean,
): { enabled: boolean; offBy: { sessionId: string; title: string } | null } {
  const { sessionManager } = deps;
  if (!sessionManager.get(sessionId)) throw new ServiceError(404, "Session not found");
  const changed = sessionManager.setAgentCardsOff(sessionId, !enabled);
  applyAgentCardsChange(deps, changed, `their sessions' agent cards are now ${enabled ? "on" : "off"}`);
  return { enabled, offBy: sessionManager.agentCardsOffBy(sessionId) ?? null };
}
