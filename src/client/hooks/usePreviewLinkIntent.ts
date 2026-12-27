// eslint-disable-next-line no-restricted-imports -- useEffect: drives a Compose service start and port selection from store state (external system sync)
import { useEffect, useRef } from "react";
import {
  usePreviewStore,
  PREVIEW_LINK_INTENT_TTL_MS,
  type ManagedServiceState,
} from "../stores/preview-store.js";
import { useUiStore } from "../stores/ui-store.js";

/** Within this time a second click joins the start of the first, because the server may not have answered. */
export const START_ANSWER_MS = 5_000;

interface StartRequest {
  /** The last click that waits for this start. */
  clickId: number;
  at: number;
  from: ManagedServiceState;
}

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
   * The start that each service got from a click, by session and service. A ref, because a store
   * write would re-run the effect before the server answers.
   */
  const startRequests = useRef<Map<string, StartRequest>>(new Map());

  // eslint-disable-next-line no-restricted-syntax -- reacts to service status arriving over WS
  useEffect(() => {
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

    const key = `${sessionId}:${service.name}`;
    if (service.status === "running") {
      startRequests.current.delete(key);
      store.setSelectedPort(intent.port);
      return;
    }

    const request = startRequests.current.get(key);

    // The click joins a start that runs, so a Stop after it is not undone.
    if (service.status === "starting") {
      startRequests.current.set(key, { clickId: intent.clickId, at: 0, from: service });
      return;
    }

    if (request && Date.now() - request.at < START_ANSWER_MS) request.clickId = intent.clickId;
    if (request?.clickId !== intent.clickId) {
      if (!send({ type: "start_service", name: intent.service })) {
        fail(store, intent.clickId, "That link can't be opened — this session isn't connected.");
        return;
      }
      startRequests.current.set(key, { clickId: intent.clickId, at: Date.now(), from: service });
      return;
    }

    // `stopped` after our request is not a failure: it is also the status before the server
    // answers. The `error` from before the request is not one either.
    const oldError = request.from.status === "error" && request.from.error === service.error;
    if (service.status === "error" && !oldError) {
      startRequests.current.delete(key);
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