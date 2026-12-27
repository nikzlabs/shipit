// eslint-disable-next-line no-restricted-imports -- useEffect: setTimeout auto-dismiss with cleanup (timer-based side effect)
import { useEffect, useState } from "react";
import { CheckCircleIcon, WarningCircleIcon } from "@phosphor-icons/react";
import { Button } from "./ui/button.js";
import { TextWithPrLinks } from "./PrLink.js";
import { markToastDismissed, useUiStore } from "../stores/ui-store.js";

export interface ToastData {
  message: string;
  action?: { label: string; onClick: () => void };
  /** Milliseconds; Infinity keeps the toast until it is dismissed. */
  duration?: number;
  /** Of the toasts that stay until dismissed, a newer one replaces one with the same key and puts any other aside. */
  key?: string;

  variant?: "success" | "error";
  /** An address in the repository of the pull requests that the message names: they become links. */
  prRepoUrl?: string;
  /** The session that the message is about: the toast can open it. */
  sessionId?: string;
}

interface ToastProps {
  toast: ToastData;
  onOpenSession?: (sessionId: string) => void;
}

// Clears only this toast: a newer one set during the fade-out must survive it.
function clearToast(toast: ToastData): void {
  if (useUiStore.getState().toast === toast) useUiStore.getState().setToast(null);
}

export function Toast({ toast, onOpenSession }: ToastProps) {
  const [visible, setVisible] = useState(true);
  // The one Toast instance is reused, so a toast arriving during the previous one's fade-out must start visible.
  const [shownFor, setShownFor] = useState(toast);
  if (shownFor !== toast) {
    setShownFor(toast);
    setVisible(true);
  }

  // eslint-disable-next-line no-restricted-syntax -- existing usage
  useEffect(() => {
    const duration = toast.duration ?? 8000;
    // setTimeout would treat Infinity as 0.
    if (!Number.isFinite(duration)) return;
    const timer = setTimeout(() => {
      setVisible(false);

      setTimeout(() => clearToast(toast), 200);
    }, duration);
    return () => clearTimeout(timer);
  }, [toast]);

  const handleDismiss = () => {
    markToastDismissed(toast);
    setVisible(false);
    setTimeout(() => clearToast(toast), 200);
  };

  const { sessionId } = toast;
  const openSession = sessionId && onOpenSession ? () => onOpenSession(sessionId) : undefined;

  const isError = toast.variant === "error";
  const Icon = isError ? WarningCircleIcon : CheckCircleIcon;
  const iconColor = isError ? "text-(--color-error)" : "text-(--color-success)";

  return (
    <div
      data-testid="toast"
      // Above a modal dialog, which turns pointer events off for the rest of the page.
      className={`toast-enter pointer-events-auto fixed bottom-6 right-6 z-60 max-w-lg flex items-center gap-3 px-4 py-3 rounded-lg shadow-lg border border-(--color-border-primary) bg-(--color-bg-elevated) text-sm text-(--color-text-primary) transition-all duration-200 ${
        visible ? "opacity-100 translate-y-0" : "opacity-0 translate-y-2"
      }`}
    >
      <Icon size={16} className={`${iconColor} shrink-0`} />
      <span>
        {toast.prRepoUrl
          ? (
            <TextWithPrLinks
              text={toast.message}
              repoUrl={toast.prRepoUrl}
              session={sessionId && openSession ? { id: sessionId, open: openSession } : undefined}
              onOpened={handleDismiss}
            />
          )
          : toast.message}
      </span>
      {openSession && (
        <Button
          variant="primary"
          size="md"
          onClick={() => {
            openSession();
            handleDismiss();
          }}
          className="ml-2 shrink-0"
        >
          Open session
        </Button>
      )}
      {toast.action && (
        <Button
          variant="primary"
          size="md"
          onClick={() => {
            toast.action!.onClick();
            handleDismiss();
          }}
          className="ml-2 shrink-0"
        >
          {toast.action.label}
        </Button>
      )}
      <Button
        variant="ghost"
        size="md"
        onClick={handleDismiss}
        aria-label="Dismiss"
        className="ml-1 shrink-0"
      >
        &times;
      </Button>
    </div>
  );
}
