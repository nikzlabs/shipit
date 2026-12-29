import { useState } from "react";
import { useSessionStore } from "../stores/session-store.js";
import { useUiStore } from "../stores/ui-store.js";
import { Button } from "./ui/button.js";

/** docs/360-session-instructions req 6. A click changes nothing here: `session_details` brings the new state. */
export function SessionInstructions({ sessionId }: { sessionId: string }) {
  const text = useSessionStore((s) => s.sessionDetails[sessionId]?.instructions);
  const [shown, setShown] = useState(false);
  const [removing, setRemoving] = useState(false);
  if (!text) return null;

  const remove = async () => {
    setRemoving(true);
    try {
      const res = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/instructions`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: "" }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
    } catch (err) {
      useUiStore.getState().setToast({ message: "Failed to remove the session's instructions", variant: "error" });
      console.error("[session-instructions] failed to remove:", err);
    } finally {
      setRemoving(false);
    }
  };

  return (
    <div
      className="mx-5 my-2 rounded-lg border border-(--color-border-secondary) bg-(--color-bg-secondary) px-3 py-2.5"
      data-testid="session-instructions"
    >
      <div className="flex items-center gap-3">
        <div className="min-w-0 flex-1">
          <div className="text-[13px] font-semibold text-(--color-text-primary)">This session has its own instructions</div>
          <p className="mt-0.5 text-xs text-(--color-text-secondary)">
            Set through ShipIt&rsquo;s API. The agent gets them after your own instructions, in this session only.
          </p>
        </div>
        <Button variant="secondary" size="sm" aria-expanded={shown} onClick={() => setShown(!shown)}>
          {shown ? "Hide" : "Show"}
        </Button>
        <Button variant="secondary" size="sm" disabled={removing} onClick={() => void remove()}>
          Remove
        </Button>
      </div>
      {shown && (
        <div
          className="mt-2 max-h-64 overflow-y-auto rounded bg-(--color-bg-primary) p-2 text-xs whitespace-pre-wrap wrap-anywhere text-(--color-text-primary)"        >
          {text}
        </div>
      )}
    </div>
  );
}
