import type { ChatHistoryManager } from "./chat-history.js";
import type { LfsResult } from "./git-lfs.js";
import { getErrorMessage } from "./validation.js";

// Problems with the files a session starts from. The session is still a draft here, and one draft is
// prepared several times, so each problem has one row that the next preparation replaces or removes.

export type WorkspaceNoticeStore = Pick<ChatHistoryManager, "setNotice">;

function setNotice(store: WorkspaceNoticeStore, sessionId: string, noticeId: string, text: string | null): void {
  try {
    store.setNotice(sessionId, noticeId, text);
  } catch (err) {
    console.error(`[workspace-notices] ${noticeId} for ${sessionId} failed:`, getErrorMessage(err));
  }
}

export function setStaleCodeNotice(
  store: WorkspaceNoticeStore,
  sessionId: string,
  stale: { repoUrl: string; noAccess: boolean } | null,
): void {
  const advice = stale?.noAccess
    ? "It has no access to that repository. Check the GitHub connection in Settings, then ask the agent to fetch and update its branch."
    : "Ask the agent to fetch and update its branch before it changes anything.";
  setNotice(store, sessionId, "workspace-stale-code", stale
    && `This session may start from older code: ShipIt could not get the latest commits of ${stale.repoUrl}. ${advice}`);
}

export function setLfsNotice(store: WorkspaceNoticeStore, sessionId: string, result: LfsResult): void {
  setNotice(store, sessionId, "workspace-lfs", result.warning ?? null);
}
