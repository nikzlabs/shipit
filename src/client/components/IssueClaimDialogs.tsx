import { useState } from "react";
import { WarningIcon } from "@phosphor-icons/react";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "./ui/dialog.js";
import { Button } from "./ui/button.js";
import { ICON_SIZE } from "../design-tokens.js";
import { giveBackIssue, useIssueClaimStore, type OpenIssueClaim } from "../stores/issue-claim-store.js";
import { useUiStore } from "../stores/ui-store.js";

/** docs/349-start-session-assigns-issue — mounted once; the store's promises open these. */
export function IssueClaimDialogs() {
  const startPrompt = useIssueClaimStore((s) => s.startPrompt);
  const giveBackPrompt = useIssueClaimStore((s) => s.giveBackPrompt);
  return (
    <>
      {startPrompt && <StartTakenIssueDialog {...startPrompt} />}
      {giveBackPrompt && <GiveBackIssueDialog key={giveBackPrompt.claims[0].sessionId} {...giveBackPrompt} />}
    </>
  );
}

function listNames(names: string[]): string {
  return names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

function StartTakenIssueDialog({
  identifier,
  assignees,
  answer,
}: {
  identifier: string;
  assignees: string[];
  answer: (start: boolean) => void;
}) {
  return (
    <Dialog open onOpenChange={(open) => { if (!open) answer(false); }}>
      <DialogContent className="w-full md:max-w-md">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 pr-8">
            <WarningIcon size={ICON_SIZE.SM} className="shrink-0 text-(--color-warning)" />
            Somebody already has {identifier}
          </DialogTitle>
        </DialogHeader>
        <div className="px-5 py-4">
          <DialogDescription>
            <strong className="font-medium text-(--color-text-primary)">{listNames(assignees)}</strong>{" "}
            {assignees.length > 1 ? "are" : "is"} assigned to it. If you start anyway, ShipIt leaves the assignment as
            it is.
          </DialogDescription>
        </div>
        <DialogFooter className="gap-2">
          <Button variant="ghost" onClick={() => answer(false)}>Cancel</Button>
          <Button variant="primary" onClick={() => answer(true)}>Start anyway</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function GiveBackIssueDialog({
  claims,
  answer,
}: {
  claims: OpenIssueClaim[];
  answer: (archive: boolean) => void;
}) {
  const [remaining, setRemaining] = useState(claims);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const giveBack = async () => {
    setBusy(true);
    setError(null);
    const messages: string[] = [];
    let left = remaining;
    try {
      for (const claim of remaining) {
        messages.push((await giveBackIssue(claim.sessionId)).message);
        left = left.filter((c) => c !== claim);
      }
    } catch (err) {
      setRemaining(left);
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
      return;
    }
    useUiStore.getState().setToast({ message: messages.join(" ") });
    answer(true);
  };

  const what = remaining.length === 1 ? remaining[0].identifier : `${remaining.length} issues`;
  return (
    <Dialog open onOpenChange={(open) => { if (!open && !busy) answer(false); }}>
      <DialogContent className="w-full md:max-w-lg">
        <DialogHeader>
          <DialogTitle className="pr-8">Give {what} back?</DialogTitle>
        </DialogHeader>
        <div className="px-5 py-4 flex flex-col gap-3">
          <ul className="flex flex-col gap-1 text-sm text-(--color-text-primary)">
            {remaining.map((claim) => (
              <li key={claim.sessionId} className="flex min-w-0 gap-2">
                <span className="shrink-0 text-(--color-text-secondary)">{claim.identifier}</span>
                <span className="truncate">{claim.title}</span>
              </li>
            ))}
          </ul>
          <DialogDescription>
            You are still assigned, and no pull request has merged. Giving it back removes you, restores the status it had
            before the session, and adds a comment, so somebody else can take it.
          </DialogDescription>
          {error && (
            <p role="alert" className="text-sm text-(--color-error)">
              Could not give {what} back: {error}
            </p>
          )}
        </div>
        <DialogFooter className="gap-2">
          <Button variant="ghost" onClick={() => answer(true)} disabled={busy}>
            Archive and keep it
          </Button>
          <Button variant="primary" onClick={() => void giveBack()} disabled={busy}>
            {busy ? "Giving back…" : "Give back and archive"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
