import { useState } from "react";
import { useSessionStore } from "../stores/session-store.js";
import { useUiStore } from "../stores/ui-store.js";
import { Button } from "./ui/button.js";

/** docs/362-agent-merge-per-session. A click changes nothing here: `session_details` brings the new state. */
export function SessionAgentMerge({ sessionId, isSandbox }: { sessionId: string; isSandbox: boolean }) {
  const setBy = useSessionStore((s) => s.sessionDetails[sessionId]?.agentMergeSetBy);
  const [removing, setRemoving] = useState(false);
  if (!setBy) return null;

  const remove = async () => {
    setRemoving(true);
    try {
      const res = await fetch(`/api/sessions/${encodeURIComponent(setBy.sessionId)}/agent-merge`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode: null }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
    } catch (err) {
      useUiStore.getState().setToast({ message: "Failed to remove the merge setting", variant: "error" });
      console.error("[session-agent-merge] failed to remove:", err);
    } finally {
      setRemoving(false);
    }
  };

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
    <div
      className="mx-5 my-2 flex items-center gap-3 rounded-lg border border-(--color-border-secondary) bg-(--color-bg-secondary) px-3 py-2.5"
      data-testid="session-agent-merge"
    >
      <div className="min-w-0 flex-1">
        <div className="text-[13px] font-semibold text-(--color-text-primary)">{title}</div>
        <p className="mt-0.5 text-xs break-words text-(--color-text-secondary)">
          {where} It wins over {setBy.mode === "repository" ? "a value from a session above" : "the repository’s setting"}.
        </p>
      </div>
      <Button variant="secondary" size="sm" disabled={removing} onClick={() => void remove()}>
        Remove
      </Button>
    </div>
  );
}
