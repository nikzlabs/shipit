// eslint-disable-next-line no-restricted-imports -- useEffect: relay errors to server API, auto-fix timer with cooldown/retry (external system sync + cleanup)
import { useEffect, useRef, useCallback } from "react";
import { formatErrorForMessage } from "../components/PreviewFrame.js";
import type { PreviewError } from "./usePreviewErrors.js";
import { useApi } from "./useApi.js";
import { useSessionStore } from "../stores/session-store.js";
import { usePreviewStore } from "../stores/preview-store.js";
import { dispatchAgentMessage } from "../utils/dispatch-agent-message.js";

export function useAutoFix(params: {
  previewErrors: PreviewError[];
  isLoading: boolean;
  status: string;
}) {
  const { previewErrors, isLoading, status } = params;
  const { post: apiPost } = useApi();

  const autoFixEnabled = usePreviewStore((s) => s.autoFixEnabled);
  const autoFixRetries = usePreviewStore((s) => s.autoFixRetries);
  const autoFixRetriesRef = useRef(0);
  const autoFixCooldownRef = useRef(false);
  const cooldownTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const autoFixErrorSignatureRef = useRef<string | null>(null);

  // eslint-disable-next-line no-restricted-syntax -- existing usage
  useEffect(() => {
    const sessionId = useSessionStore.getState().sessionId;
    if (previewErrors.length === 0 || status !== "open" || !sessionId) return;
    const latest = previewErrors[previewErrors.length - 1];
    apiPost(`/api/sessions/${sessionId}/preview-errors`, {
      message: latest.message,
      stack: latest.stack,
    }).catch((err: unknown) => console.warn("[preview-error-relay]", err));
  }, [previewErrors.length, status, apiPost, previewErrors]);

  const handleSendAutoFix = useCallback(
    (text: string) => {
      const sid = useSessionStore.getState().sessionId;
      if (!sid) return;

      void dispatchAgentMessage({
        sessionId: sid,
        text,
        activity: "Fixing preview errors…",
        apiPost,
        automatic: true,
      }).catch(() => { /* helper surfaces toast */ });
    },
    [apiPost],
  );

  // eslint-disable-next-line no-restricted-syntax -- clears the cooldown timer on unmount
  useEffect(() => () => {
    clearTimeout(cooldownTimerRef.current);
    autoFixCooldownRef.current = false;
  }, []);

  // The newest error, not their count: a full list replaces its oldest entry and stays as long.
  const lastErrorRef = useRef<PreviewError | undefined>(undefined);
  const sessionId = useSessionStore((s) => s.sessionId);
  const lastSessionRef = useRef(sessionId);
  // eslint-disable-next-line no-restricted-syntax -- existing usage
  useEffect(() => {
    const latest = previewErrors.at(-1);
    // The errors of a session the user switched to are not new.
    const switched = lastSessionRef.current !== sessionId;
    lastSessionRef.current = sessionId;
    if (!autoFixEnabled || isLoading || !latest || switched) {
      lastErrorRef.current = latest;
      if (!autoFixEnabled) autoFixRetriesRef.current = 0;
      return;
    }
    if (latest === lastErrorRef.current) return;
    lastErrorRef.current = latest;

    if (autoFixRetriesRef.current >= 3) {
      usePreviewStore.getState().disableAutoFix();
      autoFixRetriesRef.current = 0;
      return;
    }

    if (autoFixCooldownRef.current) return;

    // Distinct messages: a repeat of the same error is the same set, or the limit is never reached.
    const sig = [...new Set(previewErrors.map((e) => e.message))].sort().join("|");
    if (sig === autoFixErrorSignatureRef.current) {
      autoFixRetriesRef.current += 1;
      usePreviewStore.getState().setAutoFixRetries(autoFixRetriesRef.current);
    } else {
      autoFixRetriesRef.current = 1;
      usePreviewStore.getState().setAutoFixRetries(1);
      autoFixErrorSignatureRef.current = sig;
    }

    autoFixCooldownRef.current = true;
    // Not cleared by this effect's cleanup: the fix starts a turn, which re-runs the effect.
    cooldownTimerRef.current = setTimeout(() => {
      autoFixCooldownRef.current = false;
    }, 5000);

    const text = formatErrorForMessage(previewErrors);
    handleSendAutoFix(text);
  }, [sessionId, autoFixEnabled, isLoading, previewErrors, handleSendAutoFix]);

  const handleToggleAutoFix = useCallback(() => {
    const store = usePreviewStore.getState();
    if (!store.autoFixEnabled) {
      autoFixRetriesRef.current = 0;
      autoFixErrorSignatureRef.current = null;
      autoFixCooldownRef.current = false;
    }
    store.toggleAutoFix();
  }, []);

  const disableAutoFix = useCallback(() => {
    usePreviewStore.getState().disableAutoFix();
    autoFixRetriesRef.current = 0;
  }, []);

  return {
    autoFixEnabled,
    autoFixRetries,
    handleToggleAutoFix,
    disableAutoFix,
  };
}
