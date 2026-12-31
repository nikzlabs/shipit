import path from "node:path";
import {
  sessionStateDirForWorkspace,
  sessionSharedStateDir,
  RUN_LOGS_SUBDIR,
  CONTAINER_SESSION_STATE_DIR,
} from "../session-state-dir.js";
import { writeTreeFile } from "../../shared/session-tree.js";
import type { SaveRunLog } from "./github.js";

const MAX_NAME_STEM = 100;

/**
 * Saves into the state mount, outside the repository. The files stay root-owned: the agent only
 * reads them, and a chown by path would follow a link the session placed there.
 */
export function runLogSaver(workspaceDir: string, opts: { containerPaths: boolean }): SaveRunLog {
  return (job, text) => {
    const sharedState = sessionSharedStateDir(sessionStateDirForWorkspace(workspaceDir));
    const stem = job.name.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, MAX_NAME_STEM);
    const rel = path.join(RUN_LOGS_SUBDIR, `${stem}-${job.databaseId}.log`);
    writeTreeFile(sharedState, rel, text, 0o644);
    // Local mode has no container, so the agent reads the host path.
    return opts.containerPaths ? `${CONTAINER_SESSION_STATE_DIR}/${rel}` : path.join(sharedState, rel);
  };
}
