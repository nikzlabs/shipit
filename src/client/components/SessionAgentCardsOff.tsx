import { useState } from "react";
import { useSessionStore } from "../stores/session-store.js";
import { useUiStore } from "../stores/ui-store.js";
import { Button } from "./ui/button.js";

/** docs/359-agent-cards-per-session req 8. A click changes nothing here: `session_details` brings the new state. */
export function SessionAgentCardsOff({ sessionId }: { sessionId: string }) {
  const offBy = useSessionStore((s) => s.sessionDetails[sessionId]?.agentCardsOffBy);
  const [saving, setSaving] = useState(false);
  if (!offBy) return null;
  const own = offBy.sessionId === sessionId;

  const turnOn = async () => {
    setSaving(true);
    try {
      const res = await fetch(`/api/sessions/${encodeURIComponent(offBy.sessionId)}/agent-cards`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled: true }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
    } catch (err) {
      useUiStore.getState().setToast({ message: "Failed to turn on the agent cards", variant: "error" });
      console.error("[agent-cards] failed to turn on:", err);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      className="mx-5 my-2 flex items-center gap-3 rounded-lg border border-(--color-border-secondary) bg-(--color-bg-secondary) px-3 py-2.5"
      data-testid="session-agent-cards-off"
    >
      <div className="min-w-0 flex-1">
        <div className="text-[13px] font-semibold text-(--color-text-primary)">Agent cards are off</div>
        <p className="mt-0.5 text-xs break-words text-(--color-text-secondary)">
          {own
            ? "The agent keeps no status card here and offers no follow-ups in a card. The same goes for the sessions under this one."
            : `Turned off in “${offBy.title}”, a session above this one. Turn on applies there and to all sessions under it.`}
        </p>
      </div>
      <Button variant="secondary" size="sm" disabled={saving} onClick={() => void turnOn()}>
        Turn on
      </Button>
    </div>
  );
}
