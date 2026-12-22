/**
 * docs/350-issue-event-triggers req 2 — an issue rule, or a change to one, that the agent proposes.
 * Confirm is what saves it. The values are ShipIt's words, rendered when the card was written; the
 * prompt is plain text.
 */

import { useState } from "react";
import { BellRingingIcon, CheckCircleIcon, WarningIcon, XCircleIcon, type Icon } from "@phosphor-icons/react";
import { ICON_SIZE } from "../design-tokens.js";
import { parseRepoLabel } from "../utils/repo-label.js";
import { PromptText } from "./ScheduleProposalCard.js";
import { Button } from "./ui/button.js";
import type { IssueRuleProposalCard as IssueRuleProposalCardData } from "../../server/shared/types.js";

export type IssueRuleProposalAction = "confirm" | "cancel";

const RESOLVED: Record<Exclude<IssueRuleProposalCardData["phase"], "pending">, { icon: Icon; tone: string; headline: string }> = {
  confirmed: { icon: CheckCircleIcon, tone: "text-(--color-success)", headline: "Saved" },
  cancelled: { icon: XCircleIcon, tone: "text-(--color-text-tertiary)", headline: "Cancelled" },
  stale: { icon: WarningIcon, tone: "text-(--color-warning)", headline: "Not saved" },
  refused: { icon: WarningIcon, tone: "text-(--color-warning)", headline: "Not saved" },
};

function resolvedClause(card: IssueRuleProposalCardData): string {
  const rule = `issue rule ${card.name ? `“${card.name}” ` : ""}for ${parseRepoLabel(card.repoUrl)}`;
  switch (card.phase) {
    case "confirmed":
      return `${rule} ${card.kind === "create" ? "created" : "changed"}`;
    case "cancelled":
      return `${rule} ${card.kind === "create" ? "was not created" : "is unchanged"}`;
    case "stale":
      return "the rule changed after this card was written";
    default:
      return card.outcome ?? "ShipIt could no longer accept this proposal";
  }
}

export function IssueRuleProposalCard({ card, onDecide }: {
  card: IssueRuleProposalCardData;
  onDecide?: (cardId: string, action: IssueRuleProposalAction) => Promise<void> | void;
}) {
  const [busy, setBusy] = useState<IssueRuleProposalAction | null>(null);
  const [error, setError] = useState<string | null>(null);

  if (card.phase !== "pending") {
    const { icon: Icon, tone, headline } = RESOLVED[card.phase];
    return (
      <div
        data-testid="issue-rule-proposal-card"
        data-phase={card.phase}
        className="flex items-start gap-2 rounded-lg border border-(--color-border-primary) bg-(--color-bg-tertiary) px-3 py-2 text-sm text-(--color-text-secondary)"
      >
        <Icon size={ICON_SIZE.SM} weight="fill" className={`mt-0.5 shrink-0 ${tone}`} aria-hidden />
        <span className="min-w-0">
          <strong className={tone}>{headline}</strong>{" "}
          <span className="text-(--color-text-tertiary)" aria-hidden>·</span> {resolvedClause(card)}
        </span>
      </div>
    );
  }

  const decide = async (action: IssueRuleProposalAction) => {
    if (!onDecide || busy) return;
    setBusy(action);
    setError(null);
    try {
      await onDecide(card.cardId, action);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  return (
    <div
      data-testid="issue-rule-proposal-card"
      data-phase="pending"
      className="rounded-lg border border-(--color-accent)/40 bg-(--color-accent-subtle) px-4 py-3"
    >
      <div className="flex items-start gap-2.5">
        <BellRingingIcon size={ICON_SIZE.MD} className="mt-0.5 shrink-0 text-(--color-accent)" aria-hidden />
        <div className="min-w-0 flex-1">
          <div className="text-sm font-medium text-(--color-text-primary)">
            {card.kind === "create" ? "Issue rule proposed" : "Issue rule change proposed"}
            {card.name && <span className="font-normal text-(--color-text-secondary)"> · {card.name}</span>}
          </div>
          <div className="mt-0.5 text-xs text-(--color-text-tertiary)">{parseRepoLabel(card.repoUrl)}</div>

          <dl className="mt-2.5 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 rounded-md border border-(--color-border-secondary) bg-(--color-bg-primary) px-3 py-2 text-xs">
            {card.values.map((value) => (
              <div key={value.label} className="contents">
                <dt className="text-(--color-text-tertiary)">{value.label}</dt>
                <dd className="min-w-0 break-words text-(--color-text-primary)">
                  {value.before !== undefined && (
                    <>
                      <span className="text-(--color-text-secondary) line-through decoration-(--color-text-tertiary)">{value.before}</span>
                      <span className="mx-1.5 text-(--color-text-tertiary)" aria-label="becomes">→</span>
                    </>
                  )}
                  <span className={value.before !== undefined ? "font-medium" : undefined}>{value.after}</span>
                </dd>
              </div>
            ))}
          </dl>
          {card.prompt && (
            <>
              {card.prompt.before !== undefined && <PromptText label="Prompt before" text={card.prompt.before} struck />}
              <PromptText label={card.prompt.before !== undefined ? "Prompt after" : "Prompt"} text={card.prompt.after} />
            </>
          )}

          <div className="mt-2.5 text-xs text-(--color-text-secondary)">
            {card.starts
              ? "When one of these accounts does this on an issue, ShipIt starts a session by itself, with these values and this prompt. An issue that has a session wakes that one instead."
              : "When one of these accounts does this on an issue, ShipIt wakes the session attached to it, and the agent reads what happened."}
            {" "}Nothing is saved until you confirm.
          </div>
          {error && <div role="alert" className="mt-2 text-xs text-(--color-error)">{error}</div>}

          <div className="mt-3 flex flex-wrap gap-2">
            <Button disabled={busy !== null} onClick={() => { void decide("confirm"); }}>
              {busy === "confirm" ? "Confirming…" : "Confirm"}
            </Button>
            <Button variant="ghost" disabled={busy !== null} onClick={() => { void decide("cancel"); }}>
              Cancel
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}
