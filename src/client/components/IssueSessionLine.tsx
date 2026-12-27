import { useState } from "react";
import { LinkIcon } from "@phosphor-icons/react";
import { ICON_SIZE } from "../design-tokens.js";
import { releaseIssueLink } from "../stores/issue-rule-store.js";
import { useUiStore } from "../stores/ui-store.js";
import type { IssueSessionLink } from "../../server/shared/types.js";
import { Button } from "./ui/button.js";

/** docs/350-issue-event-triggers req 27 — the session a comment on this issue can wake. */
export function IssueSessionLine({ link, onOpenSession }: { link: IssueSessionLink; onOpenSession: (sessionId: string) => void }) {
  const [busy, setBusy] = useState(false);
  const detach = async () => {
    setBusy(true);
    try {
      await releaseIssueLink(link);
    } catch (err) {
      useUiStore.getState().setToast({ message: err instanceof Error ? err.message : "Failed to detach the session", variant: "error" });
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="flex min-w-0 items-center gap-2 text-xs text-(--color-text-secondary)" data-testid="issue-session-line">
      <LinkIcon size={ICON_SIZE.SM} className="shrink-0 text-(--color-text-tertiary)" aria-hidden />
      <span className="shrink-0">Attached session</span>
      <button
        type="button"
        onClick={() => onOpenSession(link.sessionId)}
        className="min-w-0 truncate text-(--color-text-link) hover:underline"
      >
        {link.sessionTitle}
      </button>
      <Button
        variant="ghost"
        size="sm"
        disabled={busy}
        onClick={() => void detach()}
        title="Comments on this issue no longer wake the session"
        className="shrink-0"
      >
        Detach
      </Button>
    </div>
  );
}
