import type { AgentMergeMode, AgentMergeSetBy, SessionInfo, WsServerMessage } from "../../shared/types.js";
import { renderValue } from "../../shared/settings-catalogue/index.js";
import { SANDBOX_GRANT_LABELS } from "../../shared/schedule-describe.js";
import type { AgentMergeClaim, AgentMergeClaimStore } from "../agent-merge-claims.js";
import { buildSystemNotice } from "../chat-card-persistence.js";
import type { ChatHistoryManager } from "../chat-history.js";
import { mergeDisposition } from "../pr-target.js";
import type { RepoStore } from "../repo-store.js";
import type { SessionRunnerRegistry } from "../session-runner.js";
import type { SessionManager } from "../sessions.js";
import { storeAgentMergeEnded, tellAgentMergeEnded } from "./agent-merge-agent-notice.js";
import { ServiceError } from "./types.js";

const MODES: readonly unknown[] = ["allow", "deny", "repository"] satisfies AgentMergeMode[];

export interface AgentMergePermissionDeps {
  sessionManager: Pick<SessionManager, "agentMergeSetBy">;
  repoStore: Pick<RepoStore, "allowsAgentMerge">;
}

/** Whether the agent of `session` may merge now. Every gate asks here, so none can miss a source. */
export function agentMergeDisposition(
  deps: AgentMergePermissionDeps,
  session: SessionInfo,
): ReturnType<typeof mergeDisposition> {
  return mergeDisposition(
    session,
    deps.repoStore.allowsAgentMerge(session.remoteUrl ?? ""),
    deps.sessionManager.agentMergeSetBy(session.id)?.mode,
  );
}

/** What decides in place of the repository's setting, for the agent to read. Null when the repository decides. */
export function agentMergeAnswer(session: SessionInfo, setBy: AgentMergeSetBy | undefined): string | null {
  if (session.kind === "ops") return "Agents never merge in an ops session.";
  if (setBy?.mode === "deny") return `Agents may not merge pull requests in this session. ${setWhere(session, setBy)}`;
  if (session.kind === "sandbox") {
    return session.capabilities?.dangerousGitHubOps
      ? `Agents may merge in this sandbox: its grant "${SANDBOX_GRANT_LABELS.dangerousGitHubOps}" is on.`
      : `Agents may not merge in this sandbox: its grant "${SANDBOX_GRANT_LABELS.dangerousGitHubOps}" is off. `
        + "Only the user can change it, in the sandbox's settings.";
  }
  if (setBy?.mode === "allow") {
    return `Agents may merge their own pull requests in this session. ${setWhere(session, setBy)}`;
  }
  return null;
}

function setWhere(session: SessionInfo, setBy: AgentMergeSetBy): string {
  const where = setBy.sessionId === session.id
    ? "this session"
    : `the session ${renderValue(setBy.title)} above this one`;
  return `This is set for ${where} and wins over the repository's setting. Only the user can change it: in the `
    + "app that set it, or in Session settings in ShipIt.";
}

export interface CancelAgentMergeDeps {
  chatHistoryManager: ChatHistoryManager;
  runnerRegistry?: Pick<SessionRunnerRegistry, "get"> | undefined;
  agentMergeClaims?: AgentMergeClaimStore | undefined;
}

/** Ends the merge requests whose permission is gone. Call it after the write that took it. */
export function cancelWithdrawnMergeRequests(
  deps: CancelAgentMergeDeps,
  withdrawn: (claim: AgentMergeClaim) => boolean,
  why: string,
): void {
  const claims = deps.agentMergeClaims;
  if (!claims) return;
  // Persist inside the cancellation transaction; broadcast only after commit.
  const pending: { sessionId: string; ws: WsServerMessage; told: boolean }[] = [];
  claims.cancelPending(withdrawn, (claim) => {
    const message = `Cancelled the merge request for pull request #${claim.prNumber}: ${why}. Nothing was merged.`;
    const { ws, persisted } = buildSystemNotice(claim.sessionId, message, "info");
    deps.chatHistoryManager.append(claim.sessionId, persisted);
    // docs/343-agent-merge-cancel-notice — stored in the same transaction, told after it.
    const told = storeAgentMergeEnded(claims, claim.sessionId, claim.prNumber, message);
    pending.push({ sessionId: claim.sessionId, ws, told });
  });
  for (const { sessionId, ws, told } of pending) {
    deps.runnerRegistry?.get(sessionId)?.emitMessage(ws);
    if (told) tellAgentMergeEnded(claims, sessionId);
  }
}

export interface SessionAgentMergeDeps extends CancelAgentMergeDeps {
  sessionManager: SessionManager;
  repoStore: Pick<RepoStore, "allowsAgentMerge">;
}

/** After a change of the value, or of a parent: for `sessionId` and all sessions below it. */
export function applyAgentMergeChange(deps: SessionAgentMergeDeps, sessionId: string): void {
  const { sessionManager } = deps;
  const tree = new Set(sessionManager.withDescendants(sessionId));
  try {
    cancelWithdrawnMergeRequests(deps, (claim) => {
      if (!tree.has(claim.sessionId)) return false;
      const session = sessionManager.get(claim.sessionId);
      return !session || agentMergeDisposition(deps, session) !== "allowed";
    }, "agents may no longer merge in this session");
  } catch (err) {
    // The value is stored, and the executor asks again before each merge.
    console.error(`[agent-merge] cancelling merge requests under ${sessionId} failed:`, err);
  }
}

/** docs/362-agent-merge-per-session — `mode` null removes the session's own value. */
export function setSessionAgentMerge(
  deps: SessionAgentMergeDeps,
  sessionId: string,
  mode: unknown,
): { mode: AgentMergeMode | null; setBy: AgentMergeSetBy | null } {
  const { sessionManager } = deps;
  if (mode !== null && !MODES.includes(mode)) {
    throw new ServiceError(400, 'mode must be "allow", "deny", "repository" or null');
  }
  if (!sessionManager.get(sessionId)) throw new ServiceError(404, "Session not found");
  const value = mode as AgentMergeMode | null;
  sessionManager.setAgentMerge(sessionId, value);
  applyAgentMergeChange(deps, sessionId);
  return { mode: value, setBy: sessionManager.agentMergeSetBy(sessionId) ?? null };
}
