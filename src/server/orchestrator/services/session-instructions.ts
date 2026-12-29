import type { SessionManager } from "../sessions.js";
import type { SessionRunnerRegistry } from "../session-runner.js";
import { releaseIdleResidents } from "../resident-spawn-guard.js";
import { ServiceError } from "./types.js";

const MAX_SESSION_INSTRUCTIONS_CHARS = 50_000;

interface SetSessionInstructionsDeps {
  sessionManager: SessionManager;
  runnerRegistry: Pick<SessionRunnerRegistry, "get">;
}

/** docs/360-session-instructions. A blank text removes the instructions. */
export function setSessionInstructions(
  deps: SetSessionInstructionsDeps,
  sessionId: string,
  text: unknown,
): { text: string } {
  if (typeof text !== "string") throw new ServiceError(400, "text must be a string");
  const session = deps.sessionManager.get(sessionId);
  if (!session) throw new ServiceError(404, "Session not found");
  const next = text.trim();
  if (next.length > MAX_SESSION_INSTRUCTIONS_CHARS) {
    const count = (n: number) => n.toLocaleString("en-US");
    throw new ServiceError(
      400,
      `The instructions are ${count(next.length)} characters long. The limit is ${count(MAX_SESSION_INSTRUCTIONS_CHARS)}.`,
    );
  }
  if (Buffer.from(next, "utf8").toString("utf8") !== next) {
    throw new ServiceError(400, "The instructions contain a broken character (an unpaired surrogate).");
  }
  if (next !== (session.instructions ?? "")) {
    deps.sessionManager.setInstructions(sessionId, next || undefined);
    releaseIdleResidents(deps.runnerRegistry, [sessionId], "the session's instructions changed");
  }
  return { text: next };
}
