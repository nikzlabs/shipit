import type { ChatHistoryManager } from "./chat-history.js";
import type { LfsResult } from "./git-lfs.js";
import { getErrorMessage } from "./validation.js";

// Problems with the files a session starts from. The session is still a draft here, and one draft is
// prepared several times, so each problem has one row that the next preparation replaces or removes.

const ID_PREFIX = "workspace-";
const STALE_CODE_ID = `${ID_PREFIX}stale-code`;
const LFS_ID = `${ID_PREFIX}lfs`;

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
    ? "It has no access, or the repository is gone. Check the GitHub connection in Settings, then ask the agent to fetch and update its branch."
    : "Ask the agent to fetch and update its branch before it changes anything.";
  setNotice(store, sessionId, STALE_CODE_ID, stale
    && `This session may start from older code: ShipIt could not get the latest commits of ${stale.repoUrl}. ${advice}`);
}

/** A copy of the chat in another session starts from other files, and gets warnings of its own. */
export function isWorkspaceNotice(noticeId: string | undefined): boolean {
  return noticeId?.startsWith(ID_PREFIX) === true;
}

/** After the fork's history is saved, which replaces every row. */
export function addForkNotices(store: WorkspaceNoticeStore, sessionId: string, warnings: string[]): void {
  warnings.forEach((warning, i) => { setNotice(store, sessionId, `${ID_PREFIX}fork-${i}`, warning); });
}

export function setLfsNotice(store: WorkspaceNoticeStore, sessionId: string, result: LfsResult): void {
  setNotice(store, sessionId, LFS_ID, result.warning ?? null);
}
