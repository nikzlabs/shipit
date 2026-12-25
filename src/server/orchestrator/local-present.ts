import path from "node:path";
import { derivePresentId, inferPresentMimeType } from "../shared/present-file.js";
import type { PresentStateEntry } from "../shared/types/ws-server-messages.js";
import type { PresentStore } from "./present-store.js";
import { getDocContent } from "./services/files.js";
import { resolvePersistPath } from "./session-file-open.js";
import type { SessionRunner } from "./session-runner.js";

export interface LocalPresentOps {
  presentFile(file: string): Promise<PresentStateEntry>;
  removePresentation(presentId: string): Promise<void>;
  proxyPresentRaw(presentId: string): Promise<{ content: string; mimeType: string }>;
}

/**
 * The Present operations the session worker serves in containerized mode, for the user's own opens in local
 * mode (docs/093-agent-present). Text files only: that is all the document viewer sends.
 */
export function createLocalPresentOps(
  runner: Pick<SessionRunner, "sessionId" | "sessionDir" | "emitMessage">,
  store: PresentStore,
): LocalPresentOps {
  const { sessionId, sessionDir } = runner;
  const read = (file: string): Promise<string> => {
    const persist = resolvePersistPath(sessionDir, file);
    return getDocContent(persist?.dir ?? sessionDir, persist?.relPath ?? file);
  };
  return {
    async presentFile(file) {
      try {
        await read(file);
      } catch (err) {
        throw new Error(`Could not read file "${file}": ${err instanceof Error ? err.message : String(err)}`, { cause: err });
      }
      const entry: PresentStateEntry = {
        presentId: derivePresentId(sessionId, path.posix.normalize(file)),
        mimeType: inferPresentMimeType(file) || "text/plain",
        filePath: file,
        createdAt: new Date().toISOString(),
      };
      store.record({ ...entry, sessionId, resolvedPath: file });
      runner.emitMessage({ type: "present_content", sessionId, ...entry });
      return entry;
    },
    async removePresentation(presentId) {
      store.clear(sessionId, presentId);
      runner.emitMessage({ type: "present_cleared", sessionId, presentId });
    },
    async proxyPresentRaw(presentId) {
      const record = store.get(presentId);
      if (record?.sessionId !== sessionId) throw new Error("Presentation not found");
      return { content: await read(record.resolvedPath), mimeType: record.mimeType };
    },
  };
}
