// eslint-disable-next-line no-restricted-imports -- useEffect: hydrate a session's network mode from the server and follow invalidations (external system sync)
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useEgressStore } from "../stores/egress-store.js";
import {
  _resetSessionSettingWrites,
  beginSessionSettingWrite,
  sessionSettingWritesInFlight,
  subscribeSessionSettingWrites,
} from "../utils/session-setting-writes.js";
import type {
  EgressEnforcementStatus,
  EgressSessionSettings,
} from "../../server/shared/types.js";

export type NetworkMode = "inherit" | "contained" | "open";

export function modeFromOverride(override: boolean | null): NetworkMode {
  if (override === true) return "contained";
  if (override === false) return "open";
  return "inherit";
}

export function overrideFromMode(mode: NetworkMode): boolean | null {
  if (mode === "contained") return true;
  if (mode === "open") return false;
  return null;
}

/** One set of words for every surface that shows the mode. */
export const NETWORK_MODE_LABEL: Record<NetworkMode, string> = {
  inherit: "Inherit workspace",
  contained: "Contained",
  open: "Open",
};

export function resolvesToContained(mode: NetworkMode, globalEnabled: boolean): boolean {
  if (mode === "contained") return true;
  if (mode === "open") return false;
  return globalEnabled;
}

/**
 * `null` means nothing to warn about. `disabled` runs open; `no-sidecar` does not start. Show
 * it only while the session resolves to Contained.
 */
export function enforcementWarning(status: EgressEnforcementStatus): string | null {
  if (status === "disabled") {
    return "Egress limits are switched off on this deployment, so a contained session still runs as Open: internet access with no allowlist. An operator can unset SESSION_EGRESS_ENFORCE=0 to restore them.";
  }
  if (status === "no-sidecar") {
    return "The egress sidecar is unavailable on this deployment, so contained sessions will not start. An operator needs to configure SESSION_EGRESS_SIDECAR_IMAGE.";
  }
  return null;
}

/** Bumped by every write; module-level because it orders writes between components. */
const revisions = new Map<string, number>();
const listeners = new Set<(sessionId: string) => void>();

function bumpRevision(sessionId: string): number {
  const next = (revisions.get(sessionId) ?? 0) + 1;
  revisions.set(sessionId, next);
  return next;
}

function currentRevision(sessionId: string): number {
  return revisions.get(sessionId) ?? 0;
}

export function notifySessionNetworkModeChanged(
  sessionId: string,

  origin?: unknown,
): void {
  for (const listener of listeners) {
    if (listener === origin) continue;
    listener(sessionId);
  }
}

/** Test-only: drop the shared clock so one case cannot leak into the next. */
export function _resetSessionNetworkModeClock(): void {
  revisions.clear();
  listeners.clear();
  _resetSessionSettingWrites();
}

export interface SessionNetworkModeState {

  mode: NetworkMode;

  globalEnabled: boolean;
  enforcementStatus: EgressEnforcementStatus;

  pendingRestart: boolean;

  /** An agent-only restart would stop the compose stack, so only "Restart all" is honest. */
  agentRestartRebuildsServices: boolean;

  loaded: boolean;

  saving: boolean;
  setMode: (next: NetworkMode) => void;
}

export function useSessionNetworkMode(sessionId: string | null): SessionNetworkModeState {
  const [mode, setModeState] = useState<NetworkMode>("inherit");
  const [globalEnabled, setGlobalEnabled] = useState(true);
  const [enforcementStatus, setEnforcementStatus] = useState<EgressEnforcementStatus>("active");
  const [pendingRestart, setPendingRestart] = useState(false);
  const [agentRestartRebuildsServices, setAgentRestartRebuildsServices] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [saving, setSaving] = useState(false);
  const sharedWrites = useSyncExternalStore(
    subscribeSessionSettingWrites,
    () => (sessionId ? sessionSettingWritesInFlight(sessionId) : 0),
  );

  const mountedSession = useRef<string | null>(sessionId);
  mountedSession.current = sessionId;
  /** This hook's own subscription, so its writes do not notify itself. */
  const listenerRef = useRef<((changed: string) => void) | null>(null);

  const writesInFlight = useRef(0);
  /**
   * Monotonic READ counter, separate from the write revision. The write clock
   * cannot order two reads issued at the same revision — the mount hydration
   * and a refetch after another surface's change — so without this the older
   * response could land last and show a replaced value. Per instance: a shared
   * counter lets the dialog's own re-read discard the composer's.
   */
  const readSeq = useRef(0);

  const displayedFromServer = useRef(false);

  const applySettings = useCallback((settings: EgressSessionSettings) => {
    displayedFromServer.current = true;
    setModeState(modeFromOverride(settings.override));
    setGlobalEnabled(settings.globalEnabled);
    setEnforcementStatus(settings.enforcementStatus ?? (settings.enforcementActive ? "active" : "no-sidecar"));
    setPendingRestart(settings.pendingRestart);
    setAgentRestartRebuildsServices(settings.agentRestartRebuildsServices);
    setLoaded(true);
  }, []);

  const refresh = useCallback(
    async (id: string): Promise<boolean> => {
      const issuedAt = currentRevision(id);
      const readAt = ++readSeq.current;
      try {
        const res = await fetch(`/api/egress/session/${encodeURIComponent(id)}`);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const settings = (await res.json()) as EgressSessionSettings;

        if (currentRevision(id) !== issuedAt) return false;
        if (readSeq.current !== readAt) return false;
        if (mountedSession.current !== id) return false;
        applySettings(settings);

        if (writesInFlight.current === 0) setSaving(false);
        return true;
      } catch (err) {
        console.error("[session-network-mode] failed to read the session's mode:", err);
        return false;
      }
    },
    [applySettings],
  );

  // docs/285-network-mode-at-session-creation req 8: the state resets with the session, so a
  // pick never carries over.
  // eslint-disable-next-line no-restricted-syntax -- external system sync: read the session's mode when it changes
  useEffect(() => {
    setModeState("inherit");
    setGlobalEnabled(true);
    setPendingRestart(false);
    setAgentRestartRebuildsServices(false);
    setLoaded(false);
    setSaving(false);
    if (!sessionId) return;
    void refresh(sessionId);
  }, [sessionId, refresh]);

  // eslint-disable-next-line no-restricted-syntax -- external system sync: subscribe to cross-surface invalidation
  useEffect(() => {
    if (!sessionId) return;
    const listener = (changed: string): void => {
      if (changed === sessionId) void refresh(sessionId);
    };
    listenerRef.current = listener;
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }, [sessionId, refresh]);

  const setMode = useCallback(
    (next: NetworkMode) => {
      if (!sessionId) return;

      displayedFromServer.current = false;
      setModeState(next);
      setSaving(true);
      writesInFlight.current += 1;
      const endWrite = beginSessionSettingWrite(sessionId);
      const revision = bumpRevision(sessionId);
      void (async () => {
        try {
          const res = await fetch(`/api/egress/session/${encodeURIComponent(sessionId)}`, {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ override: overrideFromMode(next) }),
          });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const settings = (await res.json()) as EgressSessionSettings;

          if (currentRevision(sessionId) !== revision) return;
          // Notify even if this hook has moved on: the dialog closes mid-write, and
          // the composer must still re-read the value.
          notifySessionNetworkModeChanged(sessionId, listenerRef.current);
          if (mountedSession.current !== sessionId) return;
          applySettings(settings);
        } catch (err) {
          console.error("[session-network-mode] failed to write the session's mode:", err);
          // Re-read instead of reverting: an older write may have succeeded, so any remembered
          // value can be wrong.
          if (currentRevision(sessionId) === revision && mountedSession.current === sessionId) {
            await refresh(sessionId);
          }
        } finally {
          writesInFlight.current -= 1;
          endWrite();
          // Open the barrier only when no write is in flight and the server reported the shown
          // value. Re-read first, because the server applies writes in arrival order, not issue
          // order.
          if (writesInFlight.current === 0 && mountedSession.current === sessionId) {

            const fresh = await refresh(sessionId);
            if (
              (fresh || displayedFromServer.current)
              && mountedSession.current === sessionId
            ) {
              setSaving(false);
            }
          }
        }
      })();
    },
    [sessionId, applySettings, refresh],
  );

  return {
    mode,
    globalEnabled,
    enforcementStatus,
    pendingRestart,
    agentRestartRebuildsServices,
    loaded,
    saving: saving || sharedWrites > 0,
    setMode,
  };
}

/**
 * docs/285 — the composer's view of the same value. Before `/new`'s claim lands
 * there is no session to read, so it shows Inherit and names the workspace
 * default from the egress store. The composer changes the mode only through the
 * Session settings dialog (req 12), which needs a session, so no pick can be
 * made before the claim.
 */
export function useComposerNetworkMode(sessionId: string | null): SessionNetworkModeState {
  const server = useSessionNetworkMode(sessionId);

  const storeGlobalEnabled = useEgressStore((s) => s.globalEnabled);
  const storeEnforcement = useEgressStore((s) => s.enforcementStatus);
  const storeGlobalLoaded = useEgressStore((s) => s.globalLoaded);
  const loadGlobal = useEgressStore((s) => s.loadGlobal);
  // eslint-disable-next-line no-restricted-syntax -- external system sync: read the workspace default when no session can report it
  useEffect(() => {
    if (!sessionId) void loadGlobal();
  }, [sessionId, loadGlobal]);

  if (sessionId) return server;
  return {
    ...server,
    globalEnabled: storeGlobalEnabled,
    enforcementStatus: storeEnforcement,
    loaded: storeGlobalLoaded,
  };
}
