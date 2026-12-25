/**
 * docs/252-custom-models req 9. Dismissing collapses the card to one line and never removes
 * it, so a recurring failure leaves a trail.
 */

import { useState } from "react";
import { CheckIcon, WarningCircleIcon, XIcon } from "@phosphor-icons/react";
import { ICON_SIZE } from "../design-tokens.js";
import { Button } from "./ui/button.js";

export interface NonTurnFailureCardProps {
  sessionId: string;
  cardId: string;
  purpose: "session-naming" | "pr-description";
  serviceName?: string;
  billingMode?: "sub" | "key";
  modelId?: string;

  pinned?: boolean;
  fallback: string;
  detail?: string;
  dismissedAt?: string;

  onDismiss?: (cardId: string) => void;
}

const PURPOSE_LABEL: Record<NonTurnFailureCardProps["purpose"], string> = {
  "session-naming": "Session naming",
  "pr-description": "Pull-request description",
};

const MODE_LABEL: Record<"sub" | "key", string> = {
  sub: "subscription",
  key: "API key",
};

export function NonTurnFailureCard({
  sessionId,
  cardId,
  purpose,
  serviceName,
  billingMode,
  modelId,
  pinned,
  fallback,
  detail,
  dismissedAt,
  onDismiss,
}: NonTurnFailureCardProps) {
  // Not seeded from `dismissedAt`: a dismissal from another viewer can arrive after mount.
  const [dismissedHere, setDismissedHere] = useState(false);
  const dismissed = dismissedHere || !!dismissedAt;

  const dismiss = () => {
    setDismissedHere(true);
    if (onDismiss) {
      onDismiss(cardId);
      return;
    }
    void fetch(`/api/sessions/${sessionId}/non-turn-failure/${cardId}/dismiss`, { method: "POST" })
      .catch((err: unknown) => {
        console.error("[non-turn-failure] dismiss failed:", err);
      });
  };

  if (dismissed) {
    return (
      <div
        data-testid="non-turn-failure-card"
        data-dismissed="true"
        className="flex items-center gap-1.5 text-[11px] text-(--color-text-tertiary) px-1 py-0.5"
      >
        <CheckIcon size={ICON_SIZE.XS} className="shrink-0" />
        <span>
          {PURPOSE_LABEL[purpose]} failed{serviceName ? ` on ${serviceName}` : ""} · dismissed
        </span>
      </div>
    );
  }

  return (
    <div
      data-testid="non-turn-failure-card"
      data-purpose={purpose}
      className="rounded-lg border border-(--color-border-secondary) bg-(--color-bg-secondary) px-3 py-2.5 text-xs flex flex-col gap-2"
    >
      <div className="flex items-start gap-2">
        <span className="shrink-0 mt-0.5 text-(--color-warning)">
          <WarningCircleIcon size={ICON_SIZE.SM} weight="fill" />
        </span>
        <div className="min-w-0 flex-1">
          <div className="text-(--color-text-primary) font-medium">
            {PURPOSE_LABEL[purpose]} failed
            {serviceName ? <> on <span className="font-normal">{serviceName}</span></> : null}
          </div>
          <div className="text-(--color-text-secondary) mt-0.5">{fallback}</div>
          {(modelId || billingMode) && (
            <div className="mt-1 text-[11px] text-(--color-text-tertiary)">
              {modelId && <span className="font-mono">{modelId}</span>}
              {modelId && billingMode ? " · " : ""}
              {billingMode && MODE_LABEL[billingMode]}
              {pinned
                ? " · chosen in Settings for background work"
                : " · ShipIt's default for background work"}
            </div>
          )}
          {detail && (
            <div className="mt-1.5 rounded border border-(--color-border-secondary) bg-(--color-bg-primary) px-2 py-1 text-[11px] text-(--color-text-tertiary) break-words">
              {detail}
            </div>
          )}
        </div>
        <Button
          variant="ghost"
          size="sm"
          onClick={dismiss}
          className="shrink-0 gap-1"
          aria-label="Dismiss this notice"
        >
          <XIcon size={ICON_SIZE.XS} />
          Dismiss
        </Button>
      </div>
    </div>
  );
}
