import { useSessionStore } from "../stores/session-store.js";
import { SessionApiValue } from "./SessionApiValue.js";

/** docs/362-agent-merge-per-session */
export function SessionAgentMerge({ sessionId, isSandbox }: { sessionId: string; isSandbox: boolean }) {
  const setBy = useSessionStore((s) => s.sessionDetails[sessionId]?.agentMergeSetBy);
  if (!setBy) return null;

  const title = setBy.mode === "repository"
    ? "The repository decides whether agents may merge"
    : setBy.mode === "deny"
    ? "Agents may not merge pull requests"
    // A sandbox's own merges stay with its "Allow merging PRs" grant.
    : isSandbox
      ? "Agents in the sessions under this one may merge their own pull requests"
      : "Agents may merge their own pull requests";
  const where = setBy.sessionId === sessionId
    ? "Set for this session and all sessions under it."
    : `Set in “${setBy.title}”, a session above this one. Remove applies there and to all sessions under it.`;

  return (
    <SessionApiValue
      testId="session-agent-merge"
      title={title}
      detail={`${where} It wins over ${setBy.mode === "repository" ? "a value from a session above" : "the repository’s setting"}.`}
      url={`/api/sessions/${encodeURIComponent(setBy.sessionId)}/agent-merge`}
      removal={{ mode: null }}
      failure="Failed to remove the merge setting"
    />
  );
}
