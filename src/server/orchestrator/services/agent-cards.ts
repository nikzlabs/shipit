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

export function setSessionAgentCards(
  deps: SetAgentCardsDeps,
  sessionId: string,
  enabled: boolean,
): { enabled: boolean; offBy: { sessionId: string; title: string } | null } {
  const { sessionManager } = deps;
  if (!sessionManager.get(sessionId)) throw new ServiceError(404, "Session not found");
  const changed = sessionManager.setAgentCardsOff(sessionId, !enabled);
  releaseIdleResidents(
    deps.runnerRegistry,
    changed,
    `their sessions' agent cards are now ${enabled ? "on" : "off"}`,
  );
  // A run's manual steps are on the card: its list row and its "finished" change with it.
  const runs = changed.filter((id) => sessionManager.get(id)?.scheduleId);
  if (runs.length > 0) {
    deps.sseBroadcast("session_list", { sessions: sessionManager.list() });
    for (const id of runs) deps.scheduleRunner?.decideRunFinished(id);
  }
  return { enabled, offBy: sessionManager.agentCardsOffBy(sessionId) ?? null };
}
