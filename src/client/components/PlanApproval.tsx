import { useState, useCallback } from "react";
import {
  ArrowsOutSimpleIcon,
  CheckCircleIcon,
  PencilSimpleLineIcon,
  ShieldCheckIcon,} from "@phosphor-icons/react";
import { Badge } from "./ui/badge.js";
import { Button } from "./ui/button.js";
import { Dialog, DialogContent, DialogTitle } from "./ui/dialog.js";
import { ICON_SIZE } from "../design-tokens.js";
import { useSettingsStore } from "../stores/settings-store.js";
import { useSessionStore } from "../stores/session-store.js";
import { useUiStore } from "../stores/ui-store.js";
import { MarkdownContent } from "./message-markdown.js";
import { isImeKeydown } from "../utils/ime.js";

const ACCEPT_TEXT = "Execute the plan you just described.";

interface PlanApprovalProps {
  /** False when the message did not leave the browser: the card then stays open for another try. */
  onSend: (text: string) => boolean;
  disabled: boolean;
  planContent?: string;

  resolved?: boolean;
  /** The message that answered this plan, when the saved chat holds it. */
  savedAnswer?: string | undefined;
  /** docs/337-waiting-card-stays-last req 2 — a newer question or plan card replaced this one. */
  replaced?: boolean;
}

export function PlanApproval({ onSend, disabled: disabledProp, planContent, resolved, savedAnswer, replaced }: PlanApprovalProps) {
  const disabled = disabledProp || !!replaced;
  const [submitted, setSubmitted] = useState<"accepted" | "feedback" | null>(null);
  const [showFeedback, setShowFeedback] = useState(false);
  const [feedbackText, setFeedbackText] = useState("");

  const [expanded, setExpanded] = useState(false);

  const agentList = useUiStore((s) => s.agentList);
  const activeAgentId = useUiStore((s) => s.activeAgentId);
  const guardedSupported = !!agentList
    .find((a) => a.id === activeAgentId)
    ?.supportedPermissionModes?.includes("guarded");

  const acceptInMode = useCallback(
    (mode: "auto" | "guarded") => {
      if (disabled || submitted) return;
      // Only this session leaves plan mode. The send reads the mode, so it is set first.
      const sid = useSessionStore.getState().sessionId;
      const settings = useSettingsStore.getState();
      const previousMode = settings.getPermissionMode(sid);
      settings.setPermissionMode(sid, mode);
      if (!onSend(ACCEPT_TEXT)) {
        settings.setPermissionMode(sid, previousMode);
        return;
      }
      setSubmitted("accepted");
    },
    [disabled, submitted, onSend],
  );

  const handleAccept = useCallback(() => acceptInMode("auto"), [acceptInMode]);
  const handleAcceptGuarded = useCallback(() => acceptInMode("guarded"), [acceptInMode]);

  const handleSendFeedback = useCallback(() => {
    if (disabled || submitted || !feedbackText.trim()) return;
    if (!onSend(feedbackText.trim())) return;
    setSubmitted("feedback");
  }, [disabled, submitted, feedbackText, onSend]);

  const isAnswered = !!submitted || !!resolved;

  if (isAnswered) {
    return (
      <div className="mt-2 rounded-lg border border-(--color-border-secondary) bg-(--color-bg-secondary)/80 overflow-hidden p-3" data-testid="plan-approval">
        {submitted === "accepted" ? (
          <div className="flex items-center gap-2 text-sm text-(--color-success)">
            <CheckCircleIcon size={ICON_SIZE.SM} weight="fill" />
            <span>Plan accepted — executing...</span>
          </div>
        ) : submitted === "feedback" || (savedAnswer !== undefined && savedAnswer !== ACCEPT_TEXT) ? (
          <div className="text-sm">
            <span className="text-(--color-text-secondary)">Feedback sent:</span>
            <span className="ml-1 text-(--color-text-primary)">{submitted ? feedbackText : savedAnswer}</span>
          </div>
        ) : (
          <div className="flex items-center gap-2 text-sm text-(--color-success)">
            <CheckCircleIcon size={ICON_SIZE.SM} weight="fill" />
            <span>{savedAnswer === undefined ? "Plan resolved." : "Plan accepted."}</span>
          </div>
        )}
      </div>
    );
  }

  // Shared by the card and the expanded dialog; only one renders at a time.
  const actionControls = (
    <>
      <div className="flex flex-col sm:flex-row sm:items-center gap-2">
        <Button
          variant="primary"
          size="md"
          onClick={handleAccept}
          disabled={disabled}
          data-testid="accept-plan"
          className="w-full sm:w-auto"
        >
          <CheckCircleIcon size={ICON_SIZE.SM} weight="fill" className="mr-1" />
          Accept &amp; Execute
        </Button>
        {guardedSupported && (
          <Button
            variant="ghost"
            size="md"
            onClick={handleAcceptGuarded}
            disabled={disabled}
            data-testid="accept-plan-guarded"
            className="w-full sm:w-auto"
          >
            <ShieldCheckIcon size={ICON_SIZE.SM} weight="fill" className="mr-1" />
            Accept in Guarded Mode
          </Button>
        )}
        {!showFeedback && (
          <Button
            variant="ghost"
            size="md"
            onClick={() => setShowFeedback(true)}
            disabled={disabled}
            data-testid="suggest-changes"
            className="w-full sm:w-auto"
          >
            <PencilSimpleLineIcon size={ICON_SIZE.SM} className="mr-1" />
            Suggest Changes
          </Button>
        )}
      </div>

      {showFeedback && (
        <div className="mt-3 flex gap-2">
          <input
            type="text"
            value={feedbackText}
            onChange={(e) => setFeedbackText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && feedbackText.trim() && !isImeKeydown(e.nativeEvent)) {
                handleSendFeedback();
              }
            }}
            placeholder="Describe what to change..."
            className="flex-1 rounded-md bg-(--color-bg-secondary) border border-(--color-border-secondary) px-3 py-1.5 text-sm text-(--color-text-primary) placeholder-(--color-text-tertiary) focus:outline-none focus:border-(--color-border-focus)"
            data-testid="feedback-input"
            autoFocus
            disabled={disabled}
          />
          <Button
            variant="primary"
            size="md"
            onClick={handleSendFeedback}
            disabled={disabled || !feedbackText.trim()}
            data-testid="send-feedback"
          >
            Send
          </Button>
        </div>
      )}
    </>
  );

  return (
    <div className="mt-2 rounded-lg border border-(--color-border-secondary) bg-(--color-bg-secondary)/80 overflow-hidden p-3" data-testid="plan-approval">
      {planContent && (
        <div className="relative mb-3">
          <button
            type="button"
            onClick={() => setExpanded(true)}
            className="absolute top-1 right-1 z-10 p-1 rounded bg-(--color-bg-secondary)/90 text-(--color-text-secondary) hover:text-(--color-text-primary) hover:bg-(--color-bg-hover) transition-colors"
            aria-label="Expand plan"
            title="Expand plan"
            data-testid="expand-plan"
          >
            <ArrowsOutSimpleIcon size={ICON_SIZE.SM} />
          </button>
          <div className="max-h-80 overflow-y-auto text-sm pr-8" data-testid="plan-content">
            <MarkdownContent text={planContent} />
          </div>
        </div>
      )}
      <Badge variant="info" className="text-[10px] uppercase tracking-wider mb-1.5">
        Plan Ready
      </Badge>
      {replaced ? (
        <p className="text-xs text-(--color-text-secondary)" data-testid="asked-again">
          Asked again below
        </p>
      ) : (
        <p className="text-sm text-(--color-text-secondary) mb-3">
          Review the plan{planContent ? "" : " above"}, then accept or suggest changes.
        </p>
      )}

      {!expanded && !replaced && actionControls}

      {expanded && (
        <Dialog open onOpenChange={(open) => { if (!open) setExpanded(false); }}>
          <DialogContent className="w-[90vw] max-w-2xl h-[85vh] flex flex-col p-0" data-testid="plan-expanded">
            <div className="flex items-center px-5 py-3 border-b border-(--color-border-secondary) shrink-0">
              <DialogTitle className="text-sm font-medium">Plan</DialogTitle>
            </div>
            <div className="flex-1 min-h-0 overflow-y-auto px-5 py-4 text-sm">
              <MarkdownContent text={planContent ?? ""} />
            </div>
            {!replaced && (
              <div className="border-t border-(--color-border-secondary) px-5 py-3 shrink-0">
                {actionControls}
              </div>
            )}
          </DialogContent>
        </Dialog>
      )}
    </div>
  );
}
