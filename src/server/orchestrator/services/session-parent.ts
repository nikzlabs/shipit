import type { SessionInfo } from "../../shared/types.js";
import { isArchived } from "../archived-session.js";
import type { SessionManager } from "../sessions.js";
import { applyAgentCardsChange, type SetAgentCardsDeps } from "./agent-cards.js";
import type { ArmedItems } from "./armed-items.js";
import { applyAgentMergeChange, type SessionAgentMergeDeps } from "./session-agent-merge.js";
import { SANDBOX_GRANT_LABELS } from "../../shared/schedule-describe.js";
import { ServiceError } from "./types.js";

export interface SetSessionParentDeps extends SetAgentCardsDeps, SessionAgentMergeDeps {
  runnerRegistry: SetAgentCardsDeps["runnerRegistry"];
  armedItems?: Pick<ArmedItems, "list" | "disarm">;
}

export interface SessionParentResult {
  parentSessionId: string | null;
  rootSessionId: string | null;
}

/** docs/361-session-parent — `parentSessionId` null takes the session out to the top level. */
export function setSessionParent(
  deps: SetSessionParentDeps,
  sessionId: string,
  parentSessionId: unknown,
): SessionParentResult {
  const { sessionManager } = deps;
  if (parentSessionId !== null && (typeof parentSessionId !== "string" || !parentSessionId)) {
    throw new ServiceError(400, "parentSessionId must be a session id or null");
  }
  const session = requireLiveSession(sessionManager, sessionId, "Session");
  if (parentSessionId !== null) requireCoordinator(sessionManager, sessionId, parentSessionId);

  const previous = session.parentSessionId ?? null;
  if (previous !== parentSessionId) {
    move(deps, session, parentSessionId);
    deps.sseBroadcast("session_list", { sessions: sessionManager.list() });
  } else {
    // A retry of a move that could not end the merge requests.
    applyAgentMergeChange(deps, sessionId);
  }
  const now = sessionManager.get(sessionId);
  return { parentSessionId: now?.parentSessionId ?? null, rootSessionId: now?.rootSessionId ?? null };
}

function move(deps: SetSessionParentDeps, session: SessionInfo, parentSessionId: string | null): void {
  const { sessionManager } = deps;
  const { id, parentSessionId: previous } = session;
  const cardsChanged = sessionManager.database.db.transaction(() => {
    const changed = sessionManager.moveToParent(id, parentSessionId);
    if (previous && sessionManager.get(previous)) endWatchOfFormerParent(deps, previous, id);
    return changed;
  })();
  applyAgentCardsChange(deps, cardsChanged, "their sessions moved to another parent");
  applyAgentMergeChange(deps, id);
  console.log(`[session-parent] moved ${id} from ${previous ?? "the top level"} to ${parentSessionId ?? "the top level"}`);
}

/**
 * Before a repository is removed with its sessions: their children in other repositories go to the
 * nearest ancestor that stays, or to the top level. Archiving their parent would archive them too.
 */
export function keepChildrenInOtherRepos(deps: SetSessionParentDeps, repoUrl: string): void {
  const { sessionManager } = deps;
  for (const { id } of sessionManager.findAllByRemoteUrl(repoUrl)) {
    for (const child of sessionManager.findChildren(id)) {
      if (child.remoteUrl === repoUrl) continue;
      const seen = new Set<string>();
      let above = sessionManager.get(id);
      while (above?.remoteUrl === repoUrl && !seen.has(above.id)) {
        seen.add(above.id);
        above = above.parentSessionId ? sessionManager.get(above.parentSessionId) : undefined;
      }
      move(deps, child, above && !seen.has(above.id) ? above.id : null);
    }
  }
}

function requireLiveSession(sessionManager: SessionManager, id: string, what: string): SessionInfo {
  const session = sessionManager.get(id);
  // A pool session would carry the parent, and its grant, into the session that someone opens next.
  if (!session || session.warm) throw new ServiceError(404, `${what} not found`);
  if (isArchived(sessionManager, id)) throw new ServiceError(400, `${what} is archived`);
  return session;
}

function requireCoordinator(sessionManager: SessionManager, sessionId: string, parentId: string): void {
  if (parentId === sessionId) throw new ServiceError(400, "A session cannot be its own parent");
  const parent = requireLiveSession(sessionManager, parentId, "Parent session");
  if (sessionManager.withDescendants(sessionId).includes(parentId)) {
    throw new ServiceError(400, "The parent session is below this session, so this would make a loop");
  }
  if (parent.kind !== "sandbox" || parent.capabilities?.sessions !== true) {
    throw new ServiceError(
      400,
      `The parent session must be a sandbox session with the grant "${SANDBOX_GRANT_LABELS.sessions}"`,
    );
  }
}

/** Only a parent may watch a child. The disarm tells the former parent's agent with its next turn. */
function endWatchOfFormerParent(deps: SetSessionParentDeps, parentId: string, childId: string): void {
  const watch = deps.armedItems?.list(parentId)
    .find((item) => item.kind === "child-merge" && item.session?.id === childId);
  if (watch) deps.armedItems?.disarm(parentId, watch.kind, watch.id);
}
