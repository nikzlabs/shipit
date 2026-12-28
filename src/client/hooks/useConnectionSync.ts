// eslint-disable-next-line no-restricted-imports -- useEffect: HTTP bootstrap fetch on mount, WS connect/disconnect handling (external system sync)
import { useEffect, useRef, useState } from "react";
import type { WsClientMessage } from "../../server/shared/types.js";
import { forgetPresentChanges } from "../stores/present-changes.js";
import { useSessionStore } from "../stores/session-store.js";
import { useUiStore } from "../stores/ui-store.js";
import { loadBootstrapData, loadSessionHistory } from "../utils/session-data.js";
import { useForegroundSignal } from "./useForegroundSignal.js";

export function useConnectionSync(params: {
  status: string;

  send: (msg: WsClientMessage) => boolean;
  onSessionConnect?: (sessionId: string) => void | Promise<void>;
}): void {
  const { status, send, onSessionConnect } = params;

  const historyLoaded = useSessionStore((s) => s.historyLoaded);

  /**
   * Re-entrancy guard only. Whether the transcript has its baseline is the store's
   * `historyLoaded`; a second latch here would miss paths that lower it without moving the
   * socket.
   */
  const historyLoadInFlightRef = useRef(false);
  /**
   * Identifies the newest hydration attempt. A load that is no longer the
   * newest — superseded by a reconnect, or abandoned by a disconnect — must not
   * clear the guard, nudge the effect, or run `onSessionConnect`, because it is
   * speaking for a socket generation that is gone.
   */
  const hydrateGenerationRef = useRef(0);

  const [hydrateAttempt, setHydrateAttempt] = useState(0);
  const bootstrapFetchedRef = useRef(false);
  const recentlyForegroundedRef = useRef(false);
  const foregroundTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // A failed load is tried again: until one lands, `useMessageHandler` holds the turn's events and cards.
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const failedLoadsRef = useRef(0);

  function markRecentlyForegrounded() {
    recentlyForegroundedRef.current = true;
    if (foregroundTimerRef.current) clearTimeout(foregroundTimerRef.current);
    foregroundTimerRef.current = setTimeout(() => {
      recentlyForegroundedRef.current = false;
      foregroundTimerRef.current = null;
    }, 8000);
  }

  useForegroundSignal({
    onForeground: markRecentlyForegrounded,

    isConnectionLive: () => status === "open",
  });

  // eslint-disable-next-line no-restricted-syntax -- non-listener cleanup (clear a pending timeout on unmount)
  useEffect(() => () => {
    if (foregroundTimerRef.current) clearTimeout(foregroundTimerRef.current);
    if (retryTimerRef.current) clearTimeout(retryTimerRef.current);
  }, []);

  // eslint-disable-next-line no-restricted-syntax -- existing usage
  useEffect(() => {
    if (bootstrapFetchedRef.current) return;
    bootstrapFetchedRef.current = true;

    loadBootstrapData().catch((err: unknown) => {
      console.error("[bootstrap] Failed to fetch initial data:", err);
      useUiStore.getState().setBootstrapLoaded(true);
    });
  }, []);

  // eslint-disable-next-line no-restricted-syntax -- existing usage
  useEffect(() => {
    if (status === "open" && !historyLoaded && !historyLoadInFlightRef.current && useSessionStore.getState().sessionId) {
      historyLoadInFlightRef.current = true;
      const attempt = ++hydrateGenerationRef.current;
      const sessionId = useSessionStore.getState().sessionId!;

      const session = useSessionStore.getState().sessions.find((s) => s.id === sessionId);
      if (session?.agentId && session.agentId !== useUiStore.getState().activeAgentId) {
        useUiStore.getState().setActiveAgentId(session.agentId);
      }
      void (async () => {
        let loaded = false;
        try {
          await loadSessionHistory(sessionId);
          loaded = true;

          if (hydrateGenerationRef.current !== attempt) return;
          await onSessionConnect?.(sessionId);
        } catch (err) {
          console.error("[api] Failed to load session history:", err);
        } finally {

          if (hydrateGenerationRef.current === attempt) {
            historyLoadInFlightRef.current = false;
            // A ref change renders nothing, so bump state to re-run the effect.
            if (loaded && !useSessionStore.getState().historyLoaded) {
              setHydrateAttempt((n) => n + 1);
            }
            if (loaded) {
              failedLoadsRef.current = 0;
            } else {
              const delayMs = Math.min(30_000, 1000 * 2 ** failedLoadsRef.current);
              failedLoadsRef.current += 1;
              if (retryTimerRef.current) clearTimeout(retryTimerRef.current);
              retryTimerRef.current = setTimeout(() => {
                retryTimerRef.current = null;
                if (hydrateGenerationRef.current === attempt) setHydrateAttempt((n) => n + 1);
              }, delayMs);
            }
          }
        }
      })();
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps -- `onSessionConnect` is re-created each render
  }, [status, historyLoaded, hydrateAttempt, send]);

  // eslint-disable-next-line no-restricted-syntax -- existing usage; status-transition-keyed
  useEffect(() => {
    if (status !== "open") return;
    const sessionId = useSessionStore.getState().sessionId;
    const pending = useSessionStore.getState().pendingWsMessage;
    if (!sessionId || !pending) return;

    if (send({ ...pending, sessionId } as WsClientMessage)) {
      useSessionStore.getState().setPendingWsMessage(undefined);
    }
  }, [status, send]);

  // Keyed on `status` alone, so that it fires once per transition.
  // eslint-disable-next-line no-restricted-syntax -- existing usage; status-transition-keyed
  useEffect(() => {
    if (status === "closed" || status === "connecting") {
      // Release the old load's guard, so the next open can load if it must. The old answer may
      // still install first.
      hydrateGenerationRef.current += 1;
      historyLoadInFlightRef.current = false;

      useSessionStore.getState().setHistoryLoaded(false);
      forgetPresentChanges();
      // Live-only state: its end event may have been missed while disconnected.
      useSessionStore.getState().setCompacting(false);
      useSessionStore.setState({ subAgentSpawns: {} });
    }
  }, [status]);

  const prevStatusRef = useRef(status);
  // eslint-disable-next-line no-restricted-syntax -- existing usage
  useEffect(() => {
    const wasOpen = prevStatusRef.current === "open";
    prevStatusRef.current = status;

    if (wasOpen && status === "closed" && useSessionStore.getState().isLoading) {
      if (document.hidden || recentlyForegroundedRef.current) {
        return;
      }

      const session = useSessionStore.getState();
      if (session.messages.length === 0) return;

      session.setIsLoading(false);
      session.setActivity(undefined);
      session.setMessages((prev) => {
        const last = prev[prev.length - 1];
        const updated =
          last?.role === "assistant" && last.streaming
            ? [...prev.slice(0, -1), { ...last, streaming: false }]
            : prev;
        return [
          ...updated,
          {
            role: "assistant" as const,
            text: "Error: Connection lost while the agent was responding. Your message may be incomplete.",
            streaming: false,
            isError: true,
          },
        ];
      });
    }
  }, [status]);
}
