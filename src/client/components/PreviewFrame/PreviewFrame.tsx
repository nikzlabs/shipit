// eslint-disable-next-line no-restricted-imports -- useEffect: auth-blocked detection + iframe refresh (external system sync)
import { useState, useEffect, useRef, useMemo, useCallback } from "react";
import { Spinner } from "../Spinner.js";
import { useEventListener } from "../../hooks/useEventListener.js";
import { WarningIcon, ArrowClockwiseIcon, ArrowSquareOutIcon } from "@phosphor-icons/react";
import { ICON_SIZE } from "../../design-tokens.js";
import { Button } from "../ui/button.js";
import type { PreviewError } from "../../hooks/usePreviewErrors.js";
import { activeHostedPreview, usePreviewStore } from "../../stores/preview-store.js";
import { resolvePointerNavigation } from "../../utils/preview-link-navigation.js";
import { useUiStore } from "../../stores/ui-store.js";
import { resolvePreviewHost, suggestWildcardHost } from "../../utils/preview-host.js";
import { StartupSteps } from "../StartupSteps.js";
import { useIframePool } from "../../hooks/useIframePool.js";
import { useSlotPermissions } from "../../hooks/useSlotPermissions.js";
import { useReleaseStoppedPreviews } from "../../hooks/usePreviewsStopped.js";
import { usePreviewSlot, buildSubdomainUrl } from "../../hooks/usePreviewSlot.js";
import { hostedSlotKey, isMixedContentBlocked, registerHostedFrame, useHostedPreviewSlot } from "../../hooks/useHostedPreviewSlot.js";
import { useDeviceFrame } from "./DeviceFrame.js";
import { ViewportResizeHandles } from "./ViewportResizeHandles.js";
import { CUSTOM_SIZE_MIN, CUSTOM_SIZE_MAX } from "../device-presets.js";
import { PreviewToolbar, type PortInfo } from "./PreviewToolbar.js";
import { PreviewErrors } from "./PreviewErrors.js";
import { ComposeErrorBanner } from "./ComposeErrorBanner.js";
import { PreviewSetupInvite } from "./PreviewSetupInvite.js";
import { SecretsMissingBanner } from "./SecretsMissingBanner.js";
import { MediaRequestBar } from "./MediaRequestBar.js";
import { PREVIEW_MEDIA, type PreviewMediaKind } from "../../../server/shared/preview-media.js";
import { useRepoStore } from "../../stores/repo-store.js";
import { handleAgentInterfaceRequest } from "../../agent-interface-sdk/handle-request.js";
import { openShipitLinkHref } from "../../utils/open-shipit-link.js";
import type { AgentInterfaceProvenance } from "../../../server/shared/agent-interface-sdk/protocol.js";

export interface PreviewStatus {
  running: boolean;
  port: number;
  url: string;

  source?: "detected";

  detectedPorts?: number[];
}

const READY_BUFFER_LIMIT = 8;
const READY_BUFFER_TTL_MS = 2_000;
const FOCUS_STEAL_WINDOW_MS = 500;

function previewOrigin(url: string): string | null {
  try {
    return new URL(url, window.location.href).origin;
  } catch {
    return null;
  }
}

function frameKey(slotKey: string, slot: { generation?: number }): string {
  return `${slotKey}#${slot.generation ?? 0}`;
}

interface MediaRequest {
  asked: PreviewMediaKind[];
  declined: PreviewMediaKind[];
}

interface PreviewFrameProps {
  preview: PreviewStatus | null;

  sessionId?: string;

  detectedPorts: number[];

  selectedPort: number | null;

  onSelectPort: (port: number) => void;

  errors: PreviewError[];

  onSendErrors: (errors: PreviewError[]) => void;

  onClearErrors: () => void;

  onSendCrashToAgent?: () => void;

  onSendComposeHintToAgent?: () => void;
  onAgentInterfaceMessage?: (text: string, provenance: AgentInterfaceProvenance) => Promise<void>;
  /**
   * A previewed page asks to start an embedded service; the checks are here and in `App`
   * (docs/313-embedded-preview-services req 5).
   */
  onEmbedStartService?: (name: string) => void;
  /**
   * Whether the pane is on screen, not only mounted. An ancestor hides it with `visibility:
   * hidden`, which geometry and `IntersectionObserver` cannot see, so the caller must say
   * (nikzlabs/shipit#2418).
   */
  paneVisible?: boolean;
}

export function PreviewFrame({
  preview,
  sessionId,
  detectedPorts,
  selectedPort,
  onSelectPort,
  errors,
  onSendErrors,
  onClearErrors,
  onSendCrashToAgent,
  onSendComposeHintToAgent,
  onAgentInterfaceMessage,
  onEmbedStartService,
  paneVisible = true,
}: PreviewFrameProps) {
  const autoFixEnabled = usePreviewStore((s) => s.autoFixEnabled);
  const [refreshKey, setRefreshKey] = useState(0);

  const slotPaths = usePreviewStore((s) => s.previewPaths);

  const [slotCanGoBack, setSlotCanGoBack] = useState<Map<string, boolean>>(new Map());
  const [errorPanelOpen, setErrorPanelOpen] = useState(false);
  const [portSelectorOpen, setPortSelectorOpen] = useState(false);
  const [maximized, setMaximized] = useState(false);

  // A fullscreen preview covers the pane. The question waits, so that its click
  // delay starts when the user can see it.
  const [fullscreen, setFullscreen] = useState(false);
  useEventListener(document, "fullscreenchange", () => setFullscreen(!!document.fullscreenElement));

  // An Escape that a menu or dialog already handled closes only that layer.
  // Keys typed inside the iframe go to the previewed page, never to this window.
  useEventListener(maximized ? window : null, "keydown", (e) => {
    if (e.key === "Escape" && !e.defaultPrevented) setMaximized(false);
  });

  const {
    deviceContainerRef,
    deviceFrameActive,
    deviceWidth,
    deviceHeight,
    deviceScale,
    deviceScalePercent,
    availableWidth,
    availableHeight,
  } = useDeviceFrame();

  const freeformPanelSize = availableWidth > 0 && availableHeight > 0
    ? {
      width: Math.min(Math.max(Math.round(availableWidth), CUSTOM_SIZE_MIN), CUSTOM_SIZE_MAX),
      height: Math.min(Math.max(Math.round(availableHeight), CUSTOM_SIZE_MIN), CUSTOM_SIZE_MAX),
    }
    : null;

  const hostedPreviews = usePreviewStore((s) => s.hostedPreviews);
  const hosted = usePreviewStore((s) => activeHostedPreview(s, sessionId));
  const hostedBlocked = !!hosted && isMixedContentBlocked(hosted.url);

  const composeNotConfigured = usePreviewStore((s) => s.composeNotConfigured);
  // A removed stack leaves its remembered port and its frame, which must not stay active.
  const noServices = composeNotConfigured && !preview?.running;

  const activePort = hosted || noServices ? 0 : preview?.running ? (selectedPort ?? preview.port) : (selectedPort ?? 0);

  // Host + protocol for container-mode subdomain URLs (e.g. "localhost:3001").

  const tailnetPreviewHost = useUiStore((s) => s.tailnetPreviewHost);
  const { host: apiHost, protocol: apiProtocol } = resolvePreviewHost(window.location.host, tailnetPreviewHost);

  const { slots, slotOrder, iframeRefs, createdSlotsRef, promoteSlot, setSlot, dropSlot, dropSessionSlots, getSlot } = useIframePool();

  // Its containers are gone, so release its iframes; a rebuilt frame has no history, so
  // forget `slotCanGoBack` too.
  const releaseStoppedSession = useCallback((stoppedSessionId: string) => {
    const dropped = dropSessionSlots(stoppedSessionId);
    if (dropped.length > 0) {
      setSlotCanGoBack((prev) => {
        const next = new Map(prev);
        for (const key of dropped) next.delete(key);
        return next;
      });
    }
    return dropped;
  }, [dropSessionSlots]);
  useReleaseStoppedPreviews(sessionId, releaseStoppedSession);

  // Its frames would keep reporting errors, and come back stale with a service of the same name.
  // eslint-disable-next-line no-restricted-syntax -- drops iframes, a DOM-backed store, when the stack is removed
  useEffect(() => {
    if (noServices && sessionId) releaseStoppedSession(sessionId);
  }, [noServices, sessionId, releaseStoppedSession]);

  const activeSlotKey = hosted ? hostedSlotKey(sessionId, hosted) : activePort ? `${sessionId ?? "_"}:${activePort}` : null;
  const activeSlot = activeSlotKey ? slots.get(activeSlotKey) ?? null : null;

  const isContainerMode = !!(preview?.url?.startsWith("/preview/"));

  const services = usePreviewStore((s) => s.services);

  const targetServiceName = usePreviewStore((s) => (sessionId ? s.previewTargetMemory[sessionId]?.service : undefined));
  const activeServiceState = activePort
    ? (targetServiceName
      ? services.find((s) => s.name === targetServiceName && s.port === activePort)
      : undefined) ?? services.find((s) => s.port === activePort)
    : undefined;
  const activeService = activeServiceState?.name;

  /**
   * The pane is parked on a Compose service that is not up right now
   * (planning#478). The session's target is remembered by service name and the
   * pane holds it through a restart, a stopped service and a reclaimed
   * container, so this is the state where it waits instead of showing whatever
   * else happens to be running.
   *
   * Keyed on the remembered NAME, not on finding a row: during the gap before
   * `service_list` lands there is no row at all, and reading that as "not
   * waiting" would let the poller probe a dead port and drop a slot behind the
   * overlay. A preview no service owns has no name and is never this.
   */
  const waitingForService = !!activePort && !!targetServiceName && activeServiceState?.status !== "running";
  /**
   * Waiting on a status the server reported, now or earlier for this slot. With
   * no row yet and no outage seen — a switch back to a session whose service
   * list has not landed — the status is unknown, not down: hiding the retained
   * iframe then, and reading the row's arrival as a recovery, made every such
   * return a blank pane and a reload.
   */
  const serviceDown = waitingForService && (!!activeServiceState || !!activeSlot?.outage);

  const { activeRepoUrl, activeAllow } = useSlotPermissions({ slots, sessionId, dropSlot });

  usePreviewSlot({
    activeSlotKey,
    activePort,
    sessionId,
    preview,
    apiHost,
    apiProtocol,
    createdSlotsRef,
    promoteSlot,
    setSlot,
    getSlot,
    dropSlot,
    activeService,
    waitingForService,
    allow: activeAllow,
  });

  useHostedPreviewSlot({
    slotKey: hosted && !hostedBlocked ? activeSlotKey : null,
    url: hosted?.url,
    slots,
    setSlot,
    promoteSlot,
  });

  // Per frame (see `frameKey`), what its page has asked for since it loaded.
  const [mediaRequests, setMediaRequests] = useState<ReadonlyMap<string, MediaRequest>>(new Map());
  const activeRepo = useRepoStore((s) => s.repos.find((r) => r.url === activeRepoUrl));
  // A replaced frame reuses its slot key, and its page has asked for nothing yet.
  const activeFrameKey = activeSlotKey && activeSlot ? frameKey(activeSlotKey, activeSlot) : null;
  const mediaRequest = activeFrameKey ? mediaRequests.get(activeFrameKey) : undefined;
  const pendingMedia = PREVIEW_MEDIA.find(({ kind, field }) =>
    mediaRequest?.asked.includes(kind) && !mediaRequest.declined.includes(kind) && activeRepo?.[field] !== true)?.kind;

  const activeSlotUrl = activeSlot?.url ?? null;
  const activePath = activeSlotKey ? slotPaths[activeSlotKey] ?? null : null;
  const activeCanGoBack = activeSlotKey ? slotCanGoBack.get(activeSlotKey) : undefined;

  const activeFullUrl = useMemo(() => {
    if (!activePath || !activeSlotUrl) return null;
    try {
      const resolved = new URL(activePath, activeSlotUrl);
      return resolved.origin === new URL(activeSlotUrl).origin ? resolved.href : null;
    } catch {
      return null;
    }
  }, [activePath, activeSlotUrl]);
  const showIframe = slotOrder.length > 0;
  const activeSlotReady = !!activeSlot;
  const isTransitioning = !activeSlotReady && activePort > 0 && preview?.running && showIframe;

  // Settled verdicts, kept per slot: a revisit fetches nothing, so running the timer again
  // would reload a cached page.
  const [authBlockedSlots, setAuthBlockedSlots] = useState<ReadonlySet<string>>(() => new Set());
  const authSettledRef = useRef<Map<string, string>>(new Map());
  const markAuthBlocked = (key: string, blocked: boolean) =>
    setAuthBlockedSlots((prev) => {
      if (prev.has(key) === blocked) return prev;
      const next = new Set(prev);
      if (blocked) next.add(key);
      else next.delete(key);
      return next;
    });
  const loadedSlotsRef = useRef<Set<string>>(new Set());
  // Frames whose page reported at least once. Until then the saved path is an older frame's.
  const reportedFramesRef = useRef<Set<string>>(new Set());

  const reloadableWindowsRef = useRef<Map<string, MessageEventSource>>(new Map());
  const pendingReadyRef = useRef<{ source: MessageEventSource; origin: string; receivedAt: number }[]>([]);
  const authRetryRef = useRef(0);
  const lastAuthUrlRef = useRef<string | null>(null);

  const activeSlotKeyRef = useRef<string | null>(activeSlotKey);
  activeSlotKeyRef.current = activeSlotKey;
  /**
   * Auth-detection state is keyed by slot key AND generation, never by the key
   * alone. A slot rebuilt after an ownership takeover (planning#394) reuses the
   * key and mounts a *different* iframe loading a *different* app, so the
   * previous owner's "loaded" confirmation or "blocked" verdict says nothing
   * about it — inherited, they skip detection for a frame that never reported,
   * or leave a stale overlay over a working one.
   */
  const slotGenerationsRef = useRef<Map<string, number>>(new Map());
  slotGenerationsRef.current = new Map(
    [...slots].map(([k, s]) => [k, s.generation ?? 0] as const),
  );
  const authKey = (key: string) => `${key}#${slotGenerationsRef.current.get(key) ?? 0}`;
  const MAX_AUTH_TIMEOUT_MS = 5000;
  const MAX_AUTH_RETRIES = 2;
  const authBlocked = !!activeSlotKey && authBlockedSlots.has(activeSlotKey);

  const slotKeyForWindow = (source: MessageEventSource): string | null => {
    for (const [key, el] of iframeRefs.current.entries()) {
      if (el?.contentWindow && el.contentWindow === source) return key;
    }
    return null;
  };

  const replyToVisibilityReady = (
    source: MessageEventSource,
    origin: string,
  ): "sent" | "rejected" | "unmatched" => {
    for (const [key, el] of iframeRefs.current.entries()) {
      if (!el?.contentWindow || el.contentWindow !== source) continue;
      const slot = slots.get(key);
      const expectedOrigin = slot ? previewOrigin(slot.url) : null;
      if (!expectedOrigin || origin !== expectedOrigin) return "rejected";
      el.contentWindow.postMessage({
        source: "shipit-preview",
        type: "visibility",
        visible: key === activeSlotKeyRef.current && !hideIframe,
      }, expectedOrigin);
      return "sent";
    }
    return "unmatched";
  };

  const drainPendingReady = () => {
    const now = Date.now();
    pendingReadyRef.current = pendingReadyRef.current.filter((pending) => {
      if (now - pending.receivedAt > READY_BUFFER_TTL_MS) return false;
      return replyToVisibilityReady(pending.source, pending.origin) === "unmatched";
    });
  };

  // Where focus was before a preview page's own script took it, so `focus_taken`
  // can hand it back. A Tab into the frame is the user's move, not a steal.
  const lastFocusOutRef = useRef<{ el: HTMLElement; at: number } | null>(null);
  const lastTabAtRef = useRef(0);
  useEventListener(document, "focusout", (e) => {
    if (e.target instanceof HTMLElement) lastFocusOutRef.current = { el: e.target, at: Date.now() };
  }, true);
  useEventListener(document, "keydown", (e) => {
    if (e.key === "Tab") lastTabAtRef.current = Date.now();
  }, true);

  // A page can post without a click, so a request that boots a container or
  // moves the Preview must come from the active slot, from its own origin, while
  // the pane is visible. The pane hides with `visibility: hidden`, which the
  // page's own IntersectionObserver cannot see, so that last gate is not
  // redundant with the slot check.
  const isFromVisibleActiveSlot = (event: MessageEvent): boolean => {
    if (!event.source) return false;
    const key = slotKeyForWindow(event.source);
    if (!key || key !== activeSlotKeyRef.current || hideIframe) return false;
    const slot = slots.get(key);
    const expectedOrigin = slot ? previewOrigin(slot.url) : null;
    return !!expectedOrigin && event.origin === expectedOrigin;
  };

  useEventListener(window, "message", (event) => {
    const data = event.data as { source?: string; type?: string } | undefined;
    if (data?.source !== "shipit-preview") return;
    // A hosted app gets the page API and none of the messages of ShipIt's injected scripts
    // (docs/356-hosted-previews req 3).
    const senderKey = event.source ? slotKeyForWindow(event.source) : null;
    if (senderKey && slots.get(senderKey)?.hosted && data.type !== "ready" && data.type !== "agent_message") return;
    if (data.type === "focus_taken" && event.source) {
      const key = slotKeyForWindow(event.source);
      const prev = lastFocusOutRef.current;
      const now = Date.now();
      if (!key || !prev || document.activeElement !== iframeRefs.current.get(key)) return;
      if (now - prev.at > FOCUS_STEAL_WINDOW_MS || now - lastTabAtRef.current < FOCUS_STEAL_WINDOW_MS) return;
      if (prev.el.isConnected) prev.el.focus({ preventScroll: true });
      return;
    }
    if (data.type === "agent_message" && onAgentInterfaceMessage && activeSlotKeyRef.current) {
      const iframe = iframeRefs.current.get(activeSlotKeyRef.current);
      const slot = slots.get(activeSlotKeyRef.current);
      const expectedOrigin = slot ? previewOrigin(slot.url) : null;
      if (iframe && expectedOrigin) {
        void handleAgentInterfaceRequest({
          event,
          iframe,
          expectedOrigin,
          surface: "preview",
          // The reason can name the session's provider or account; ShipIt shows it in a toast.
          dispatch: slot?.hosted
            ? async (text, provenance) => {
              try {
                await onAgentInterfaceMessage(text, provenance);
              } catch {
                throw new Error("ShipIt did not accept the message");
              }
            }
            : onAgentInterfaceMessage,
        });
      }
      return;
    }
    if (data.type === "embed_start_service") {
      const name = (data as { name?: unknown }).name;
      if (typeof name !== "string" || !onEmbedStartService) return;
      if (isFromVisibleActiveSlot(event)) onEmbedStartService(name);
      return;
    }
    if (data.type === "link_click") {
      // Only the preview scheme: a service page is the project's content, not
      // the agent's, and docs/258-agent-authored-links req 16 asked for this one.
      const href = (data as { href?: unknown }).href;
      if (typeof href !== "string" || !/^shipit-preview:/i.test(href)) return;
      if (isFromVisibleActiveSlot(event)) openShipitLinkHref(href);
      return;
    }
    if (data.type === "media_request" && event.source) {
      const key = slotKeyForWindow(event.source);
      const slot = key ? slots.get(key) : undefined;
      if (!key || !slot || event.origin !== previewOrigin(slot.url)) return;
      const raw = (data as { kinds?: unknown }).kinds;
      const kinds = PREVIEW_MEDIA.map((m) => m.kind).filter((k) => Array.isArray(raw) && raw.includes(k));
      setMediaRequests((prev) => {
        const frame = frameKey(key, slot);
        const known = prev.get(frame) ?? { asked: [], declined: [] };
        const added = kinds.filter((k) => !known.asked.includes(k));
        if (added.length === 0) return prev;
        return new Map(prev).set(frame, { ...known, asked: [...known.asked, ...added] });
      });
      return;
    }
    if (data.type === "ready" && event.source) {
      const result = replyToVisibilityReady(event.source, event.origin);
      if (result === "unmatched") {
        const pending = pendingReadyRef.current.filter(
          (entry) => Date.now() - entry.receivedAt <= READY_BUFFER_TTL_MS,
        );
        pending.push({ source: event.source, origin: event.origin, receivedAt: Date.now() });
        pendingReadyRef.current = pending.slice(-READY_BUFFER_LIMIT);
      }
      return;
    }
    if (data.type === "path" && event.source) {
      // Identify the slot by source window, never by message content.
      const key = slotKeyForWindow(event.source);
      if (!key) return;
      usePreviewStore.getState().setPreviewPath(key, (data as { path?: unknown }).path);
      // Untrusted too, and absent when the page has no injected script.
      const rawCanGoBack = (data as { canGoBack?: unknown }).canGoBack;
      if (typeof rawCanGoBack === "boolean") {
        setSlotCanGoBack((prev) => (
          prev.get(key) === rawCanGoBack ? prev : new Map(prev).set(key, rawCanGoBack)
        ));
      }
      return;
    }
    if (data.type !== "loaded") return;

    for (const [key, el] of iframeRefs.current.entries()) {
      if (el?.contentWindow && el.contentWindow === event.source) {
        loadedSlotsRef.current.add(authKey(key));
        reportedFramesRef.current.add(authKey(key));
        reloadableWindowsRef.current.set(key, el.contentWindow);
        setMediaRequests((prev) => {
          if (!prev.has(authKey(key))) return prev;
          const next = new Map(prev);
          next.delete(authKey(key));
          return next;
        });

        // A late "loaded" overturns the verdict, or the overlay would come back on the next
        // visit.
        authSettledRef.current.delete(authKey(key));
        markAuthBlocked(key, false);
        if (key === activeSlotKeyRef.current) authRetryRef.current = 0;
        return;
      }
    }
  });

  const isLocalPreview = /^(localhost|127\.\d+\.\d+\.\d+|::1)(:|$)/i.test(apiHost);
  const previewSubdomainUrl = isContainerMode && sessionId && activePort ? buildSubdomainUrl(sessionId, activePort, apiHost, apiProtocol) : null;

  const refreshService = () => {
    authRetryRef.current = 0;
    setRefreshKey((k) => k + 1);
  };
  const refreshPreview = () => {
    if (hosted && activeSlotKey) dropSlot(activeSlotKey);
    else refreshService();
  };

  // Before the detection effect, which must not see the verdict that this one clears.
  const lastRefreshKey = useRef(refreshKey);
  // eslint-disable-next-line no-restricted-syntax -- existing usage
  useEffect(() => {
    if (refreshKey !== lastRefreshKey.current) {
      lastRefreshKey.current = refreshKey;
      if (activeSlotKey) {
        markAuthBlocked(activeSlotKey, false);
        loadedSlotsRef.current.delete(authKey(activeSlotKey));
        authSettledRef.current.delete(authKey(activeSlotKey));
        const el = iframeRefs.current.get(activeSlotKey);

        // Reload through the injected script, which keeps the page's own state in its URL and
        // history. Assigning `src` is the fallback for a slot without the script.
        if (el?.contentWindow && reloadableWindowsRef.current.get(activeSlotKey) === el.contentWindow) {
          el.contentWindow.postMessage({ source: "shipit-toolbar", type: "reload" }, "*");
        } else if (el && activeSlotUrl) {
          const reported = reportedFramesRef.current.has(authKey(activeSlotKey));
          el.src = (reported ? activeFullUrl : null) ?? activeSlotUrl;
        }
      }
    }
  }, [refreshKey, activeSlotKey, activeSlotUrl, activeFullUrl, iframeRefs]);

  // eslint-disable-next-line no-restricted-syntax -- existing usage
  useEffect(() => {
    if (!activeSlotUrl || !previewSubdomainUrl || isLocalPreview) return;
    if (!activeSlotKey) return;

    if (loadedSlotsRef.current.has(authKey(activeSlotKey))) {
      markAuthBlocked(activeSlotKey, false);
      return;
    }

    if (authSettledRef.current.get(authKey(activeSlotKey)) === activeSlotUrl) return;

    if (lastAuthUrlRef.current !== activeSlotUrl) {
      lastAuthUrlRef.current = activeSlotUrl;
      authRetryRef.current = 0;
    }
    markAuthBlocked(activeSlotKey, false);
    const timer = setTimeout(() => {
      if (loadedSlotsRef.current.has(authKey(activeSlotKey))) return;
      // No injected script reported in, so nothing may be there to take a reload message.
      reloadableWindowsRef.current.delete(activeSlotKey);
      if (authRetryRef.current < MAX_AUTH_RETRIES) {

        authRetryRef.current += 1;
        setRefreshKey((k) => k + 1);
        return;
      }
      authSettledRef.current.set(authKey(activeSlotKey), activeSlotUrl);
      markAuthBlocked(activeSlotKey, true);
    }, MAX_AUTH_TIMEOUT_MS);
    return () => clearTimeout(timer);

  }, [activeSlotKey, activeSlotUrl, previewSubdomainUrl, isLocalPreview, refreshKey, activeSlot?.generation]);

  // The injected script navigates, because assigning `src` always loads a new document. Slots
  // without the script fall back to `src`.
  const previewLinkIntent = usePreviewStore((s) => s.previewLinkIntent);
  // eslint-disable-next-line no-restricted-syntax -- navigates a live iframe to an agent-authored destination
  useEffect(() => {
    if (!previewLinkIntent || !activeSlotKey || !activeSlotUrl) return;
    if (previewLinkIntent.slotKey !== activeSlotKey) return;
    if (previewLinkIntent.sessionId !== sessionId) return;

    const el = iframeRefs.current.get(activeSlotKey);
    if (!el) return;

    const clearIntent = () =>
      usePreviewStore.getState().clearPreviewLinkIntent(previewLinkIntent.clickId);

    const outcome = resolvePointerNavigation(
      previewLinkIntent.targetPath,
      activeSlotUrl,
      usePreviewStore.getState().previewPaths[activeSlotKey],
    );
    clearIntent();

    if (outcome.kind === "navigate") {
      const win = el.contentWindow;
      // Post to the slot's own origin, never `"*"`: the `WindowProxy` survives a navigation
      // to another site.
      const expectedOrigin = previewOrigin(activeSlotUrl);
      if (win && expectedOrigin && reloadableWindowsRef.current.get(activeSlotKey) === win) {
        win.postMessage({ source: "shipit-toolbar", type: "navigate", url: outcome.url }, expectedOrigin);
      } else {
        el.src = outcome.url;
      }
    } else if (outcome.kind === "outside-preview") {
      useUiStore.getState().setToast({
        message: "That link can't be opened — it points outside the preview.",
        variant: "error",
      });
    }
  }, [previewLinkIntent, activeSlotKey, activeSlotUrl, sessionId, iframeRefs]);

  // The outage is marked on the SLOT, never as a bare boolean: a slot carries
  // the session, so a switch that ends one session's wait cannot reload another
  // session's iframe, and a slot rebuilt meanwhile starts unmarked.
  // eslint-disable-next-line no-restricted-syntax -- reacts to a service returning to `running` over WS
  useEffect(() => {
    if (!activeSlotKey) return;
    const slot = getSlot(activeSlotKey);
    if (!slot) return;
    if (serviceDown) {
      if (!slot.outage) setSlot(activeSlotKey, { ...slot, outage: true });
      return;
    }
    if (waitingForService || !slot.outage) return;
    setSlot(activeSlotKey, { ...slot, outage: false });
    if (activeServiceState?.status === "running") refreshService();
  }, [waitingForService, serviceDown, activeSlotKey, activeServiceState?.status, getSlot, setSlot]);

  const lastPortLabel = useRef<string | null>(null);
  const servicesRunning = !!preview?.running;
  const isRunning = !!hosted || servicesRunning;
  const startupSteps = usePreviewStore((s) => s.startupSteps);

  const serviceForPort = (port: number) => services.find(s => s.port === port);

  const currentPortLabel = hosted ? hosted.name : activePort
    ? (activeServiceState?.name ?? serviceForPort(activePort)?.name ?? (preview?.url?.startsWith("/preview/") ? `port ${activePort}` : `localhost:${activePort}`))
    : null;
  if (currentPortLabel && !hosted) {
    lastPortLabel.current = currentPortLabel;
  }

  const portLabel = currentPortLabel ?? (showIframe && !noServices ? lastPortLabel.current : null);

  const allPorts: PortInfo[] = [];
  if (servicesRunning) {
    for (const p of detectedPorts) {
      const svc = serviceForPort(p);
      allPorts.push({ port: p, label: svc?.name ?? `port ${p}`, status: svc?.status ?? "running" });
    }
  }

  if (servicesRunning && activeServiceState && !allPorts.some(p => p.port === activePort)) {
    allPorts.push({ port: activePort, label: activeServiceState.name, status: activeServiceState.status });
  }
  // Without a running service, the way back to its error or its start controls.
  const canLeaveHosted = !!hosted && !composeNotConfigured && allPorts.length === 0;
  const showSelector = hostedPreviews.length > 0
    ? canLeaveHosted || allPorts.length + hostedPreviews.length > (isRunning ? 1 : 0)
    : isRunning && allPorts.length > 1;

  // The service's own status first: a parked port must show that its service is stopped.
  const activeStatus = activeServiceState?.status
    ?? allPorts.find(p => p.port === activePort)?.status
    ?? (isRunning ? "running" : "stopped");

  const hasErrors = errors.length > 0;
  const composeError = usePreviewStore((s) => s.composeError);
  const showComposeError = !!composeError && !isRunning;
  const showComposeHint = composeNotConfigured && !isRunning && !showComposeError;
  const showStartupSteps = startupSteps.length > 0 && !isRunning && !showComposeError && !showComposeHint;
  const showStarting = !showStartupSteps && !showComposeError && !showComposeHint && !preview && !hosted && !!sessionId;
  const showServices = services.length > 0 && !isRunning && !showComposeError && !showStartupSteps && !showComposeHint;

  const cannotSubdomainPreview = isContainerMode && isRunning && !!activePort && !!sessionId && previewSubdomainUrl === null;

  const suggestedWildcardHost = cannotSubdomainPreview ? suggestWildcardHost(apiHost) : null;

  // Hide the iframe instead of removing it, so the page survives.
  const hideIframe = (!isRunning && !showStarting) || !paneVisible || serviceDown;

  // eslint-disable-next-line no-restricted-syntax -- synchronize cooperative child visibility with iframe-pool state
  useEffect(() => {
    drainPendingReady();
    for (const [key, el] of iframeRefs.current.entries()) {
      const slot = slots.get(key);
      const expectedOrigin = slot ? previewOrigin(slot.url) : null;
      if (!el?.contentWindow || !expectedOrigin) continue;
      el.contentWindow.postMessage({
        source: "shipit-preview",
        type: "visibility",
        visible: key === activeSlotKey && !hideIframe,
      }, expectedOrigin);
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps -- `iframeRefs` is a ref and `drainPendingReady` is only invoked; this must fire on slot/visibility changes, not on either identity
  }, [activeSlotKey, hideIframe, slotOrder, slots]);

  let overlayContent: React.ReactNode = null;
  if (showStartupSteps) {
    overlayContent = <StartupSteps steps={startupSteps} />;
  } else if (showComposeError) {
    overlayContent = <ComposeErrorBanner composeError={composeError} onSendToAgent={onSendCrashToAgent} />;
  } else if (showComposeHint) {
    overlayContent = <PreviewSetupInvite onSendToAgent={onSendComposeHintToAgent} />;
  } else if (hosted && hostedBlocked) {
    overlayContent = (
      <div className="text-center space-y-3 max-w-sm px-4">
        <WarningIcon size={ICON_SIZE.LG} className="mx-auto text-(--color-warning)" />
        <p className="font-medium">{hosted.name} can&apos;t be shown here</p>
        <p className="text-xs text-(--color-text-secondary)">
          ShipIt is open over https, and browsers don&apos;t load an http page inside it.
          Give the app an https address in shipit.yaml.
        </p>
        <Button
          variant="secondary"
          size="md"
          className="mx-auto"
          onClick={() => window.open(hosted.url, "_blank", "noopener,noreferrer")}
        >
          <ArrowSquareOutIcon size={ICON_SIZE.SM} />
          Open in new tab
        </Button>
      </div>
    );
  } else if (waitingForService && activeServiceState) {

    const starting = activeServiceState.status === "starting";
    overlayContent = (
      <div className="text-center space-y-3 max-w-sm px-4">
        {starting
          ? <Spinner size={ICON_SIZE.MD} className="mx-auto text-(--color-accent)" />
          : <WarningIcon size={ICON_SIZE.LG} className="mx-auto text-(--color-text-tertiary)" />}
        <p className="font-medium">
          {starting
            ? `Waiting for ${activeServiceState.name}…`
            : `${activeServiceState.name} is not running`}
        </p>
        <p className="text-xs text-(--color-text-secondary)">
          {starting
            ? "The preview returns here as soon as the service is up."
            : "The preview stays on this service and returns as soon as it is running again. Start it from the Services drawer below, or pick another service above."}
        </p>
        {activeServiceState.error && (
          <p className="text-xs text-(--color-error) break-words">{activeServiceState.error}</p>
        )}
      </div>
    );
  } else if (showStarting && !showIframe) {
    overlayContent = (
      <div className="text-center space-y-3">
        <Spinner size={ICON_SIZE.MD} className="mx-auto text-(--color-accent)" />
        <p>Starting dev server...</p>
      </div>
    );
  } else if (cannotSubdomainPreview) {
    overlayContent = (
      <div className="text-center space-y-3 max-w-md px-4">
        <WarningIcon size={ICON_SIZE.LG} className="mx-auto text-(--color-warning)" />
        <p className="font-medium">Preview not available over this host</p>
        <p className="text-xs text-(--color-text-secondary)">
          You&apos;re reaching ShipIt at{" "}
          <code className="px-1.5 py-0.5 rounded bg-(--color-bg-secondary) text-(--color-text-primary) text-xs">{apiHost}</code>,
          which can&apos;t host preview subdomains. Previews are served at{" "}
          <code className="px-1.5 py-0.5 rounded bg-(--color-bg-secondary) text-(--color-text-primary) text-xs">{`{session}--${activePort}.<host>`}</code>,
          so they need a hostname with wildcard DNS. Open ShipIt via{" "}
          <code className="px-1.5 py-0.5 rounded bg-(--color-bg-secondary) text-(--color-text-primary) text-xs">localhost</code>,
          a domain with a <code className="px-1.5 py-0.5 rounded bg-(--color-bg-secondary) text-(--color-text-primary) text-xs">*</code> DNS record,
          or Tailscale with MagicDNS wildcard resolution.
        </p>
        {suggestedWildcardHost && (
          <p className="text-xs text-(--color-text-secondary)">
            For this host, opening ShipIt at{" "}
            <code className="px-1.5 py-0.5 rounded bg-(--color-bg-secondary) text-(--color-text-primary) text-xs">
              http://{suggestedWildcardHost}
            </code>{" "}
            works without any DNS setup.
          </p>
        )}
      </div>
    );
  } else if (authBlocked && activeSlotUrl) {
    overlayContent = (
      <div className="text-center space-y-3 max-w-sm px-4">
        <WarningIcon size={ICON_SIZE.LG} className="mx-auto text-(--color-warning)" />
        <p className="font-medium">Preview authentication required</p>
        <p className="text-xs text-(--color-text-secondary)">
          Your reverse proxy requires separate authentication for preview subdomains.
          Open the preview in a new tab to authenticate — this is needed once per session.
        </p>
        <div className="flex items-center justify-center gap-2">
          <Button
            variant="primary"
            size="md"

            onClick={() => window.open(activeSlotUrl, "_blank", "noopener,noreferrer")}
          >
            <ArrowSquareOutIcon size={ICON_SIZE.SM} />
            Open in new tab
          </Button>
          <Button
            variant="secondary"
            size="md"
            onClick={() => {
              if (activeSlotKey) markAuthBlocked(activeSlotKey, false);
              refreshPreview();
            }}
          >
            <ArrowClockwiseIcon size={ICON_SIZE.SM} />
            Retry
          </Button>
        </div>
      </div>
    );
  } else if (showServices) {

    const manualOnly = services.length > 0 && services.every(s => s.preview === "manual");

    overlayContent = (
      <div className="text-center space-y-3 max-w-sm px-4">
        <WarningIcon size={ICON_SIZE.LG} className="mx-auto text-(--color-text-tertiary)" />
        <p className="text-sm text-(--color-text-secondary)">
          {manualOnly ? "No preview running. Start a service to launch it." : "No preview running"}
        </p>
      </div>
    );
  }

  return (
    // Maximizing restyles this root in place. Moving the iframe in the DOM (a
    // portal, a modal) would reload it and lose the page's state (docs/089).
    <div
      className={`flex flex-col ${maximized ? "fixed inset-0 z-40 bg-(--color-bg-primary)" : "h-full"} ${autoFixEnabled ? "ring-2 ring-(--color-autofix) ring-inset" : ""}`}
    >
      {/* Top bar — always rendered for layout stability */}
      <PreviewToolbar
        isRunning={isRunning}
        showSelector={showSelector}
        portSelectorOpen={portSelectorOpen}
        setPortSelectorOpen={setPortSelectorOpen}
        activeStatus={activeStatus}
        portLabel={portLabel}
        allPorts={allPorts}
        activePort={activePort}
        onSelectPort={onSelectPort}
        hostedPreviews={hostedPreviews}
        canLeaveHosted={canLeaveHosted}
        activeHosted={hosted?.name ?? null}
        onSelectHosted={(name) => usePreviewStore.getState().selectHostedPreview(name)}
        deviceFrameActive={deviceFrameActive}
        deviceWidth={deviceWidth}
        deviceHeight={deviceHeight}
        deviceScale={deviceScale}
        deviceScalePercent={deviceScalePercent}
        freeformPanelSize={freeformPanelSize}
        hasErrors={hasErrors}
        errorCount={errors.length}
        errorPanelOpen={errorPanelOpen}
        setErrorPanelOpen={setErrorPanelOpen}
        onRefresh={refreshPreview}
        canGoBack={hosted ? false : activeCanGoBack}
        onBack={() => {
          // Through the injected script: it uses the frame's own history, never ShipIt's.
          if (!activeSlotKey) return;
          iframeRefs.current
            .get(activeSlotKey)
            ?.contentWindow?.postMessage({ source: "shipit-toolbar", type: "back" }, "*");
        }}
        onHome={() => {
          if (hosted) {
            refreshPreview();
            return;
          }
          // The script does nothing at the root already. Slots without it fall back to `src`.
          if (!activeSlotKey || !activeSlotUrl) return;
          const el = iframeRefs.current.get(activeSlotKey);
          const rootUrl = new URL("/", activeSlotUrl).href;
          // The slot's own origin, never `"*"`, as in the pointer effect above.
          const expectedOrigin = previewOrigin(activeSlotUrl);
          if (el?.contentWindow && expectedOrigin && reloadableWindowsRef.current.get(activeSlotKey) === el.contentWindow) {
            el.contentWindow.postMessage({ source: "shipit-toolbar", type: "navigate", url: rootUrl }, expectedOrigin);
          } else if (el) {
            el.src = rootUrl;
          }
        }}
        activeSlotUrl={activeSlotUrl}
        previewPath={activePath}
        previewFullUrl={activeFullUrl}
        maximized={maximized}
        onToggleMaximized={() => setMaximized((m) => !m)}
      />

      <SecretsMissingBanner />

      {activeFrameKey && !hideIframe && !fullscreen && pendingMedia && (
        <MediaRequestBar
          key={`${activeFrameKey} ${pendingMedia} ${activeRepo?.url ?? ""}`}
          kind={pendingMedia}
          repoUrl={activeRepo?.url}
          onDismiss={() => setMediaRequests((prev) => {
            const current = prev.get(activeFrameKey);
            if (!current) return prev;
            return new Map(prev).set(activeFrameKey, { ...current, declined: [...current.declined, pendingMedia] });
          })}
        />
      )}

      {/* Main content area — iframe pool, one per (session, port) */}
      <div
        ref={deviceContainerRef}
        className={`flex-1 relative ${deviceFrameActive ? "bg-(--color-bg-tertiary) overflow-hidden" : ""}`}
      >
        {/* Persistent iframes — each (session, port) gets its own iframe, hidden via CSS when not active.
            Render in stable INSERTION order (the `slots` Map preserves it), NOT the LRU `slotOrder`.
            `slotOrder` reorders on every session switch (promoteSlot moves the active slot to the
            front), and reordering keyed <iframe> elements moves them in the DOM — which forces the
            browser to RELOAD the iframe, wiping its in-page state and defeating the whole pool.
            Insertion order never moves an existing iframe, so a cached preview survives switching
            away and back. The active slot is chosen by the `hidden` class below, so render order is
            purely structural and doesn't affect which preview is shown. */}
        {[...slots.keys()].map((key) => {
          const slot = slots.get(key);
          if (!slot) return null;
          const isActive = key === activeSlotKey;
          // Hide with `display: none`: `visibility: hidden` lets a cross-origin page keep
          // rendering (nikzlabs/shipit#2418). It does not stop audio; the page can do that on the
          // visibility message.
          const hidden = !isActive || hideIframe;

          const useDeviceFrameStyle = isActive && deviceFrameActive;
          const deviceFrameStyle: React.CSSProperties | undefined = useDeviceFrameStyle
            ? {
              width: `${deviceWidth}px`,
              height: `${deviceHeight}px`,
              left: "50%",
              top: "50%",
              transform: `translate(-50%, -50%) scale(${deviceScale})`,
              transformOrigin: "center center",
            }
            : undefined;
          return (
            <iframe

              key={slot.generation ? `${key}#${slot.generation}` : key}
              ref={(el) => {
                iframeRefs.current.set(key, el);
                if (el && slot.hosted) registerHostedFrame(el);
                if (el) drainPendingReady();
              }}
              src={slot.url}
              title={isActive ? "Live Preview" : "Background Preview"}
              allow={slot.allow}
              style={deviceFrameStyle}
              className={
                useDeviceFrameStyle
                  // `box-content`: the border must not take width from the viewport, or a
                  // breakpoint at exactly that width is missed
                  // (docs/278-preview-viewport-freeform-memory req 2).
                  ? `absolute box-content bg-white rounded-md shadow-2xl border border-(--color-border-secondary) ${hidden ? "hidden" : ""}`
                  : `absolute inset-0 w-full h-full ${hidden ? "hidden" : ""} ${isActive && hasErrors && errorPanelOpen ? "max-h-[60%]" : ""}`
              }
              {...(!slot.containerMode && {
                sandbox: `allow-scripts allow-same-origin allow-forms allow-popups allow-modals${
                  // A sign-in popup must not inherit the sandbox.
                  slot.hosted ? " allow-popups-to-escape-sandbox allow-downloads" : ""}`,
              })}
            />
          );
        })}
        {/* Drag handles on the constrained surface (docs/278). Rendered after
            the iframes so they stack above them; the state overlay (z-10)
            still covers them when it is up. Hidden with the iframe — a drag
            against a hidden surface would resize nothing visible. */}
        {deviceFrameActive && !hideIframe && (
          <ViewportResizeHandles
            deviceWidth={deviceWidth}
            deviceHeight={deviceHeight}
            deviceScale={deviceScale}
            availableWidth={availableWidth}
            availableHeight={availableHeight}
          />
        )}
        {/* Transition overlay while polling for new session/port (background iframe may be visible underneath) */}
        {isTransitioning && !overlayContent && (
          <div className="absolute inset-0 flex items-center justify-center bg-black/10 pointer-events-none">
            <Spinner size={ICON_SIZE.MD} className="text-(--color-accent)" />
          </div>
        )}
        {/* Stale iframe with spinner during session switch (showStarting + old iframe still visible) */}
        {showStarting && showIframe && (
          <div className="absolute inset-0 flex items-center justify-center bg-black/10 pointer-events-none">
            <Spinner size={ICON_SIZE.MD} className="text-(--color-accent)" />
          </div>
        )}
        {/* State overlay — covers the iframe area */}
        {overlayContent && (
          <div className="absolute inset-0 flex items-center justify-center bg-(--color-bg-primary) text-(--color-text-secondary) text-sm z-10">
            {overlayContent}
          </div>
        )}
        {/* No "connecting" overlay here on purpose (docs/286). The slot is
            created without a reachability check, and a preview that isn't
            serving yet gets the proxy's own connecting page inside the iframe —
            so the wait is the document's state, not a cover over it. */}
      </div>

      {hasErrors && errorPanelOpen && (
        <PreviewErrors errors={errors} onSendErrors={onSendErrors} onClearErrors={onClearErrors} />
      )}
    </div>
  );
}
