import { useState } from "react";
import { useUiStore } from "../stores/ui-store.js";
import { Button } from "./ui/button.js";

interface SessionApiValueProps {
  testId: string;
  title: string;
  detail: string;
  /** Where the value is, and the body that removes it. */
  url: string;
  removal: Record<string, null>;
  failure: string;
}

/** A value that an API client set for a session. A click changes nothing here: `session_details` brings the new state. */
export function SessionApiValue({ testId, title, detail, url, removal, failure }: SessionApiValueProps) {
  const [removing, setRemoving] = useState(false);

  const remove = async () => {
    setRemoving(true);
    try {
      const res = await fetch(url, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(removal),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
    } catch (err) {
      useUiStore.getState().setToast({ message: failure, variant: "error" });
      console.error(`[${testId}] failed to remove:`, err);
    } finally {
      setRemoving(false);
    }
  };

  return (
    <div
      className="mx-5 my-2 flex items-center gap-3 rounded-lg border border-(--color-border-secondary) bg-(--color-bg-secondary) px-3 py-2.5"
      data-testid={testId}
    >
      <div className="min-w-0 flex-1">
        <div className="text-[13px] font-semibold text-(--color-text-primary)">{title}</div>
        <p className="mt-0.5 text-xs break-words text-(--color-text-secondary)">{detail}</p>
      </div>
      <Button variant="secondary" size="sm" disabled={removing} onClick={() => void remove()}>
        Remove
      </Button>
    </div>
  );
}
