import path from "node:path";
import {
  sessionStateDirForWorkspace,
  sessionSharedStateDir,
  RUN_LOGS_SUBDIR,
  CONTAINER_SESSION_STATE_DIR,
} from "../session-state-dir.js";
import { chownToSessionWorker } from "../session-worker-uid.js";
import { withTreeDir, writeTreeFile } from "../../shared/session-tree.js";
import type { SaveRunLog } from "./github.js";

/** Saves into the state mount, outside the repository; a job id names one attempt's job. */
export function runLogSaver(workspaceDir: string): SaveRunLog {
  return (job, text) => {
    const sharedState = sessionSharedStateDir(sessionStateDirForWorkspace(workspaceDir));
    if (withTreeDir(sharedState, RUN_LOGS_SUBDIR, () => true, { create: true }) === null) {
      throw new Error(`${RUN_LOGS_SUBDIR} is not a directory`);
    }
    chownToSessionWorker(path.join(sharedState, RUN_LOGS_SUBDIR));
    const fileName = `${job.name.replace(/[^a-zA-Z0-9_-]/g, "_")}-${job.databaseId}.log`;
    const rel = path.join(RUN_LOGS_SUBDIR, fileName);
    writeTreeFile(sharedState, rel, text, 0o644);
    chownToSessionWorker(path.join(sharedState, rel));
    return `${CONTAINER_SESSION_STATE_DIR}/${rel}`;
  };
}
