// eslint-disable-next-line no-restricted-imports -- useEffect: drives a Compose service start and port selection from store state (external system sync)
import { useEffect, useRef } from "react";
import {
  usePreviewStore,
  PREVIEW_LINK_INTENT_TTL_MS,
} from "../stores/preview-store.js";
import { useUiStore } from "../stores/ui-store.js";

/**
 * Drives an agent-authored preview pointer to the point where the panel can take
 * over (docs/258 req 12): start the named service if it isn't running, then
 * select its port.
 *
 * A click on a stopped service records only the intent, so its port is selected at `running`.
 */
export function usePreviewLinkIntent(
  sessionId: string | undefined,
  send: (data: unknown) => boolean,
): void {
  const intent = usePreviewStore((s) => s.previewLinkIntent);
  const services = usePreviewStore((s) => s.services);
  /**
   * Services we asked to start. An `error` after our request is a failure to report; an `error`
   * before it is a service to start.
   *
   * A ref, because a store write would re-run the effect before the server answers. It outlives
   * the intent, so a second click does not send a second start.
   */
  const startRequested = useRef<Set<string>>(new Set());
  const startRequestedIn = useRef(sessionId);

  // eslint-disable-next-line no-restricted-syntax -- reacts to service status arriving over WS
  useEffect(() => {
    if (startRequestedIn.current !== sessionId) {
      startRequestedIn.current = sessionId;
      startRequested.current.clear();
    }
    // A start that ended while no link waited for it must not hold back the next one.
    for (const s of services) {
      if (s.name !== intent?.service && (s.status === "running" || s.status === "error")) {
        startRequested.current.delete(s.name);
      }
    }
    if (!intent) return;
    const store = usePreviewStore.getState();

    if (!sessionId || intent.sessionId !== sessionId) {
      store.clearPreviewLinkIntent(intent.clickId);
      return;
    }

    // Silent, because expiry is not a failure detector: it stops an old pointer from firing
    // later.
    if (Date.now() - intent.startedAt > PREVIEW_LINK_INTENT_TTL_MS) {
      store.clearPreviewLinkIntent(intent.clickId);
      return;
    }

    const service = services.find((s) => s.name === intent.service);
    if (!service) {

      fail(store, intent.clickId, `This project declares no service named "${intent.service}".`);
      return;
    }

    if (service.status === "running") {
      startRequested.current.delete(service.name);
      store.setSelectedPort(intent.port);
      return;
    }

    // Wait, so that a click during a start does not queue a second one.
    if (service.status === "starting") return;

    if (!startRequested.current.has(service.name)) {
      if (!send({ type: "start_service", name: intent.service })) {
        fail(store, intent.clickId, "That link can't be opened — this session isn't connected.");
        return;
      }
      startRequested.current.add(service.name);
      return;
    }

    // `stopped` after our request is not a failure: it is also the status before the server
    // answers.
    if (service.status === "error") {
      startRequested.current.delete(service.name);
      fail(store, intent.clickId, `Service "${intent.service}" failed to start.`);
    }
  }, [intent, services, sessionId, send]);
}

function fail(
  store: ReturnType<typeof usePreviewStore.getState>,
  clickId: number,
  message: string,
): void {
  store.clearPreviewLinkIntent(clickId);
  useUiStore.getState().setToast({ message, variant: "error" });
}
