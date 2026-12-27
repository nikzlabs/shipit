import { ConnectionBannerPill, useConnectionBannerState } from "./ConnectionBanner.js";
import { HttpsWarningBanner } from "./HttpsWarningBanner.js";
import { UpdateAvailableBanner, updateNoticeVisible } from "./UpdateAvailableBanner.js";
import { useUiStore } from "../stores/ui-store.js";
import type { WsStatus } from "../hooks/useWebSocket.js";

/**
 * The top panel's one banner slot: centred in the header on desktop, a padded row below it on
 * mobile (docs/304-daily-update-banner req 2).
 *
 * The connection state wins the slot: it is urgent, transient and self-clearing,
 * while an update has been available for days. An https failure comes before an
 * update, because it has a deadline. The hook is called ONCE here —
 * mounting `ConnectionBanner` conditionally instead would restart its
 * disconnect delay on every mount, so the disconnect pill would never appear.
 */
export function TopPanelBanner({
  variant,
  showConnection,
  status,
  reconnectAttempt = 0,
  onReconnect,
}: {
  variant: "desktop" | "mobile";
  /** Whether the connection occupant is relevant here (it reports on a session). */
  showConnection: boolean;
  status: WsStatus;
  reconnectAttempt?: number;
  onReconnect?: () => void;
}) {
  const connection = useConnectionBannerState(status, showConnection);
  const hasUpdate = useUiStore((s) => updateNoticeVisible(s.updateNotice));
  const hasHttpsWarning = useUiStore((s) => s.httpsNotice !== null);
  const compact = variant === "mobile";

  // Keep the mobile row's padding whenever a connection could be reported; dropping it would
  // shift the chat.
  if (!showConnection && !hasUpdate && !hasHttpsWarning) return null;

  const content = showConnection && connection
    ? (
        <ConnectionBannerPill
          state={connection}
          reconnectAttempt={reconnectAttempt}
          compact={compact}
          {...(onReconnect ? { onReconnect } : {})}
        />
      )
    : hasHttpsWarning
      ? <HttpsWarningBanner compact={compact} />
      : <UpdateAvailableBanner compact={compact} />;

  if (variant === "mobile") {
    return (
      <div className="relative z-30 flex justify-center px-3 py-1.5 bg-(--color-bg-primary) pointer-events-none">
        <div className="pointer-events-auto max-w-full">{content}</div>
      </div>
    );
  }

  return (
    <div className="absolute left-1/2 top-1/2 z-20 -translate-x-1/2 -translate-y-1/2 max-w-[60vw] pointer-events-none flex justify-center">
      <div className="pointer-events-auto">{content}</div>
    </div>
  );
}
