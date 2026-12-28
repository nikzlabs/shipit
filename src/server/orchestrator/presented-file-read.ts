import path from "node:path";
import { CONTAINER_WORKSPACE_DIR } from "../shared/fs-constants.js";
import type { PresentStore } from "./present-store.js";
import type { SessionRunnerRegistry } from "./session-runner.js";
import { ServiceError } from "./services/types.js";
import { getErrorMessage } from "./validation.js";

const resolveInContainer = (filePath: string): string => path.posix.resolve(CONTAINER_WORKSPACE_DIR, filePath);

/**
 * Text of a file the session has in its Present tab, read by the session's own container, so a path
 * such as `/tmp/a.md` never names an orchestrator file. Null when it is not presented or is gone.
 */
export async function readPresentedFile(
  deps: { presentStore?: PresentStore; runnerRegistry: Pick<SessionRunnerRegistry, "get"> },
  sessionId: string,
  filePath: string,
): Promise<string | null> {
  const wanted = resolveInContainer(filePath);
  const record = deps.presentStore?.list(sessionId).find((p) => resolveInContainer(p.resolvedPath) === wanted);
  if (!record) return null;
  const runner = deps.runnerRegistry.get(sessionId) as
    | { proxyPresentRaw?: (presentId: string) => Promise<{ content: string }> }
    | undefined;
  if (typeof runner?.proxyPresentRaw !== "function") {
    throw new ServiceError(503, `Could not read ${filePath}: the session is not active`);
  }
  try {
    return (await runner.proxyPresentRaw(record.presentId)).content;
  } catch (err) {
    const message = getErrorMessage(err);
    if (/not found|no longer on disk/i.test(message)) return null;
    throw new ServiceError(503, `Could not read ${filePath}: ${message}`);
  }
}
