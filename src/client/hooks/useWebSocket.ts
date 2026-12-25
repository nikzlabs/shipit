// eslint-disable-next-line no-restricted-imports -- useEffect: WebSocket connection lifecycle with cleanup and reconnection (external system sync)
import { useRef, useEffect, useCallback, useState } from "react";
import { useForegroundSignal, type ForegroundResume } from "./useForegroundSignal.js";
import { randomId } from "../utils/random-id.js";

export type WsStatus = "connecting" | "open" | "closed";

export interface UseWebSocketReturn {
  /**
   * Put a frame on the wire. Returns `true` only if the bytes were actually
   * handed to an OPEN socket, `false` if the send was dropped (socket absent,
   * connecting, closing, closed, or `ws.send` threw).
   *
   * `true` means written to an OPEN socket, not received: a killed mobile socket can still read
   * OPEN. Gate any confirmation shown to the user on it (see `sendUserMessage`).
   */
  send: (data: unknown) => boolean;

  lastMessage: MessageEvent | null;

  drainMessages: () => MessageEvent[];
  status: WsStatus;

  reconnectAttempt: number;

  reconnect: () => void;
}

/**
 * Exponential backoff: 2s, 4s, 8s, 16s, capped at 30s.
 * Jitter is intentionally omitted — a single browser tab doesn't cause thundering-herd.
 */
function backoffMs(attempt: number): number {
  return Math.min(2000 * Math.pow(2, attempt), 30_000);
}

/**
 * How long an absence may be before the socket stops being worth keeping
 * (docs/311). One number in the two shapes an absence takes: the page is
 * **visible but unfocused**, and this caps how long an absence may be and still
 * have its socket probed rather than replaced (req 3); or the page is
 * **hidden**, and this is how long before the socket is released (req 4).
 */
export const AWAY_LIMIT_MS = 60_000;

/** How long a liveness probe waits for any byte before calling the socket dead. */
export const PROBE_TIMEOUT_MS = 2000;

/**
 * A foreground retry may replace a handshake only after this long; a cellular one is slow
 * (docs/311-foreground-grace-window req 6).
 */
export const STALLED_HANDSHAKE_MS = 3000;

/** Only for a handshake that never completes and never fires `close`; backoff owns the rest. */
const FOREGROUND_RETRY_DELAYS_MS = [3000, 9000];

type ProbeOutcome = "alive" | "dead" | "abandoned";

/** Transport bookkeeping, so it is consumed here rather than dispatched. */
function isPongFrame(data: unknown): boolean {
  if (typeof data !== "string" || data.length > 128) return false;
  try {
    return (JSON.parse(data) as { type?: unknown }).type === "pong";
  } catch {
    return false;
  }
}

export function useWebSocket(url: string | null): UseWebSocketReturn {
  const wsRef = useRef<WebSocket | null>(null);
  const [status, setStatus] = useState<WsStatus>(url ? "connecting" : "closed");
  const [lastMessage, setLastMessage] = useState<MessageEvent | null>(null);
  const messageQueueRef = useRef<MessageEvent[]>([]);
  const [connectAttempt, setConnectAttempt] = useState(0);
  const reconnectAttemptRef = useRef(0);
  const [reconnectAttempt, setReconnectAttempt] = useState(0);
  const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const foregroundRetryTimersRef = useRef<ReturnType<typeof setTimeout>[]>([]);
  const connectStartedAtRef = useRef(0);
  const hiddenReleaseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);
  /** This socket was given up on purpose, so its close must not start a backoff. */
  const releasedRef = useRef(false);
  const probeRef = useRef<{
    settle: (outcome: ProbeOutcome) => void;
    promise: Promise<ProbeOutcome>;
  } | null>(null);

  const settleProbe = useCallback((outcome: ProbeOutcome) => {
    const probe = probeRef.current;
    if (!probe) return;
    probeRef.current = null;
    probe.settle(outcome);
  }, []);

  /**
   * Ask the socket whether it is still there (docs/311-foreground-grace-window req 5).
   *
   * `readyState` cannot answer: a mobile OS kills a backgrounded connection
   * without telling the JS layer, leaving it `OPEN` forever. Nor can a protocol
   * ping — those are server-initiated and answered beneath JS — so the question
   * is an application frame, and *any* inbound byte is the answer. The server's
   * `pong` exists only so a server with nothing else to say still produces one.
   */
  const probeSocket = useCallback((): Promise<ProbeOutcome> => {
    const existing = probeRef.current;
    if (existing) return existing.promise;

    const ws = wsRef.current;
    if (ws?.readyState !== WebSocket.OPEN) return Promise.resolve<ProbeOutcome>("dead");

    let resolve!: (outcome: ProbeOutcome) => void;
    const promise = new Promise<ProbeOutcome>((r) => { resolve = r; });
    const timer = setTimeout(() => settleProbe("dead"), PROBE_TIMEOUT_MS);
    probeRef.current = {
      settle: (outcome) => { clearTimeout(timer); resolve(outcome); },
      promise,
    };

    try {
      // The id is correlation for a reader of the wire; the answer this waits
      // on is any inbound frame, so nothing matches on it.
      ws.send(JSON.stringify({ type: "ping", id: randomId() }));
    } catch {
      settleProbe("dead");
    }
    return promise;
  }, [settleProbe]);

  const clearReconnectTimer = useCallback(() => {
    if (reconnectTimerRef.current) {
      clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }
  }, []);

  const clearForegroundRetryTimers = useCallback(() => {
    for (const timer of foregroundRetryTimersRef.current) {
      clearTimeout(timer);
    }
    foregroundRetryTimersRef.current = [];
  }, []);

  const clearHiddenReleaseTimer = useCallback(() => {
    if (hiddenReleaseTimerRef.current) {
      clearTimeout(hiddenReleaseTimerRef.current);
      hiddenReleaseTimerRef.current = null;
    }
  }, []);

  /**
   * Give the socket up once the page has been hidden for the whole away limit
   * (docs/311-foreground-grace-window req 4).
   *
   * An attached viewer is what keeps PR and CI polling running for every
   * tracked session and what makes the session's container ineligible for
   * reclamation — both of which a tab nobody is looking at should stop
   * claiming. Any pending backoff is cancelled with it: a socket given up on
   * purpose must not reconnect itself behind a hidden page.
   */
  const armHiddenRelease = useCallback(() => {
    clearHiddenReleaseTimer();
    hiddenReleaseTimerRef.current = setTimeout(() => {
      hiddenReleaseTimerRef.current = null;
      // The evidence only said the page left; `hidden` says it stayed away.
      if (!document.hidden) return;

      releasedRef.current = true;
      settleProbe("abandoned");
      clearForegroundRetryTimers();
      clearReconnectTimer();

      const ws = wsRef.current;
      if (ws && ws.readyState !== WebSocket.CLOSING && ws.readyState !== WebSocket.CLOSED) {
        ws.close();
      }
      setStatus("closed");
    }, AWAY_LIMIT_MS);
  }, [clearForegroundRetryTimers, clearHiddenReleaseTimer, clearReconnectTimer, settleProbe]);

  const openedUrlRef = useRef<string | null>(null);

  // eslint-disable-next-line no-restricted-syntax -- existing usage
  useEffect(() => {
    openedUrlRef.current = url;

    // Undrained events from the old session must not render in the new one.
    messageQueueRef.current = [];
    setLastMessage(null);

    if (!url) {
      setStatus("closed");
      return;
    }

    // onclose must NOT schedule a reconnect (the remounted effect will open a

    let intentionalClose = false;

    const ws = new WebSocket(url);
    wsRef.current = ws;
    connectStartedAtRef.current = Date.now();
    releasedRef.current = false;
    setStatus("connecting");

    // A socket opened while the page is ALREADY hidden never gets an `onAway`
    // of its own — nothing hid; it was born hidden — so without this it would
    // hold the viewer and the polling gate for as long as the tab lives. Covers
    // both a session loaded into a background tab and a session switched while
    // hidden, whose previous socket's release timer the cleanup below cancels.
    if (document.hidden) armHiddenRelease();

    ws.onopen = () => {
      if (intentionalClose) {
        ws.close();
        return;
      }
      setStatus("open");
      reconnectAttemptRef.current = 0;
      setReconnectAttempt(0);
      clearForegroundRetryTimers();
    };

    ws.onclose = () => {
      if (intentionalClose) return;
      setStatus("closed");
      // A released socket reconnects when the user comes back, not on a timer
      // behind a hidden page.
      if (releasedRef.current) return;
      const attempt = reconnectAttemptRef.current;
      reconnectAttemptRef.current = attempt + 1;
      setReconnectAttempt(attempt + 1);

      const delay = backoffMs(attempt);
      reconnectTimerRef.current = setTimeout(
        () => setConnectAttempt((n) => n + 1),
        delay,
      );
    };

    ws.onmessage = (event) => {
      // Bytes arriving prove the path works, whatever they say.
      settleProbe("alive");
      if (isPongFrame(event.data)) return;
      messageQueueRef.current.push(event);
      setLastMessage(event);
    };

    return () => {
      intentionalClose = true;
      // The socket this probe was asking about is gone; its answer decides nothing.
      settleProbe("abandoned");
      messageQueueRef.current = [];
      if (reconnectTimerRef.current) {
        clearTimeout(reconnectTimerRef.current);
        reconnectTimerRef.current = null;
      }
      if (wsRef.current === ws) {
        wsRef.current = null;
      }
      ws.onopen = null;
      ws.onclose = null;
      ws.onmessage = null;
      if (ws.readyState !== WebSocket.CLOSED && ws.readyState !== WebSocket.CLOSING) {
        ws.close();
      }
    };
  }, [url, connectAttempt, armHiddenRelease, clearForegroundRetryTimers, settleProbe]);

  const send = useCallback((data: unknown): boolean => {
    // Refuse while a probe is open: the socket may be dead, and the caller would show a false
    // confirmation (docs/311-foreground-grace-window req 5).
    if (probeRef.current) return false;
    if (wsRef.current?.readyState !== WebSocket.OPEN) return false;
    try {
      wsRef.current.send(JSON.stringify(data));
      return true;
    } catch {

      return false;
    }
  }, []);

  const openFreshSocket = useCallback(() => {

    clearReconnectTimer();

    reconnectAttemptRef.current = 0;
    setReconnectAttempt(0);
    setConnectAttempt((n) => n + 1);
  }, [clearReconnectTimer]);

  const reconnect = useCallback(() => {
    clearForegroundRetryTimers();
    openFreshSocket();
  }, [clearForegroundRetryTimers, openFreshSocket]);

  /**
   * A handshake young enough that replacing it would only restart it. The
   * foreground retries exist for a socket stuck in `CONNECTING` forever with no
   * `close` — a radio that never finished waking — and that is the only thing
   * they may act on (docs/311-foreground-grace-window req 6).
   */
  const handshakeIsYoung = useCallback(
    () =>
      wsRef.current?.readyState === WebSocket.CONNECTING
      && Date.now() - connectStartedAtRef.current < STALLED_HANDSHAKE_MS,
    [],
  );

  const forceFreshSocket = useCallback(() => {
    clearForegroundRetryTimers();
    if (!handshakeIsYoung()) openFreshSocket();
    for (const delay of FOREGROUND_RETRY_DELAYS_MS) {
      const timer = setTimeout(() => {
        if (document.hidden) return;
        if (wsRef.current?.readyState === WebSocket.OPEN) return;
        if (handshakeIsYoung()) return;
        openFreshSocket();
      }, delay);
      foregroundRetryTimersRef.current.push(timer);
    }
  }, [clearForegroundRetryTimers, handshakeIsYoung, openFreshSocket]);

  /**
   * Keep a socket after a short absence if it answers a probe, so `status` stays `open`: no
   * banner and no refetch (docs/311-foreground-grace-window reqs 1, 2).
   */
  const reconnectForForeground = useCallback(({ awayMs }: ForegroundResume) => {
    clearHiddenReleaseTimer();
    clearForegroundRetryTimers();
    settleProbe("abandoned");

    const keepable =
      wsRef.current?.readyState === WebSocket.OPEN
      && (awayMs === undefined || awayMs < AWAY_LIMIT_MS);
    if (!keepable) {
      forceFreshSocket();
      return;
    }

    void (async () => {
      const outcome = await probeSocket();
      if (outcome !== "dead") return;
      // A probe that settles synchronously — a `send` that threw — resolves
      // before teardown can abandon it, so the answer has to be checked against
      // the hook still being here. Otherwise it arms retry timers over a
      // connection that no longer exists.
      if (!mountedRef.current) return;
      // Away again before the answer arrived: the next resume asks afresh.
      if (document.hidden) return;
      forceFreshSocket();
    })();
  }, [clearForegroundRetryTimers, clearHiddenReleaseTimer, forceFreshSocket, probeSocket, settleProbe]);

  useForegroundSignal({
    enabled: Boolean(url),
    onForeground: reconnectForForeground,
    onAway: armHiddenRelease,
    isConnectionLive: () =>
      wsRef.current?.readyState === WebSocket.OPEN ||
      wsRef.current?.readyState === WebSocket.CONNECTING,
  });

  // eslint-disable-next-line no-restricted-syntax -- non-listener cleanup (clear foreground/release timers on url change/unmount)
  useEffect(() => () => {
    clearForegroundRetryTimers();
    clearHiddenReleaseTimer();
  }, [url, clearForegroundRetryTimers, clearHiddenReleaseTimer]);

  // eslint-disable-next-line no-restricted-syntax -- non-listener cleanup (lifetime flag for async continuations)
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const drainMessages = useCallback((): MessageEvent[] => {
    const msgs = messageQueueRef.current;
    messageQueueRef.current = [];
    return msgs;
  }, []);

  const effectiveStatus: WsStatus =
    openedUrlRef.current === url ? status : url ? "connecting" : "closed";

  return { send, lastMessage, drainMessages, status: effectiveStatus, reconnectAttempt, reconnect };
}
