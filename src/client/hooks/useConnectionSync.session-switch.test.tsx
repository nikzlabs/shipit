import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { renderHook, act, cleanup, waitFor } from "@testing-library/react";
import { useRef } from "react";
import { useSessionWebSocket } from "./useSessionWebSocket.js";
import { useConnectionSync } from "./useConnectionSync.js";
import { useMessageHandler } from "./useMessageHandler.js";
import { useSessionStore } from "../stores/session-store.js";
import { resumeSessionInternal } from "../stores/actions/session-actions.js";
import { __resetHistoryCache } from "../utils/session-data.js";

/**
 * The three hooks composed in App's order, because these bugs live between them.
 * `historyLoaded` keeps the attach-time `turn_snapshot` on top of the history baseline, and
 * hydration keys on that flag.
 */

class FakeWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static instances: FakeWebSocket[] = [];

  readyState = FakeWebSocket.CONNECTING;
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  url: string;

  constructor(url: string) {
    this.url = url;
    FakeWebSocket.instances.push(this);
  }

  send = vi.fn();
  close() { this.readyState = FakeWebSocket.CLOSED; }

  simulateOpen() {
    this.readyState = FakeWebSocket.OPEN;
    this.onopen?.();
  }

  simulateMessage(data: unknown) {
    this.onmessage?.({ data: JSON.stringify(data) });
  }
}

let historyResolvers: ((payload: unknown) => void)[] = [];

let previewStatusResolvers: ((payload: unknown) => void)[] = [];
let deferPreviewStatus = false;

let historyEtag: string | null = null;
/**
 * Hold the `GET /history` *response* itself, rather than its `json()` body.
 * A `304` never calls `json()`, so deferring the body cannot hold a cached load
 * open — and a load that has already completed cannot be raced by the attach
 * snapshot, which is the thing the ordering test has to reproduce.
 */
let deferHistoryFetch = false;
let historyFetchResolvers: (() => void)[] = [];

function useConnectionStack(sessionId: string) {
  const ws = useSessionWebSocket(sessionId);
  useConnectionSync({ status: ws.status, send: ws.send });
  const terminalRef = useRef(null);
  useMessageHandler({
    lastMessage: ws.lastMessage,
    drainMessages: ws.drainMessages,
    terminalRef,
  });
  return ws;
}

function historyPayload(texts: string[]) {
  return {
    messages: texts.map((text) => ({ role: "assistant", text, inProgress: true })),
    commits: [],
    fileTree: [],
    agentRunning: true,
  };
}

beforeEach(() => {
  FakeWebSocket.instances = [];
  historyResolvers = [];
  previewStatusResolvers = [];
  deferPreviewStatus = false;
  historyEtag = null;
  deferHistoryFetch = false;
  historyFetchResolvers = [];
  __resetHistoryCache();
  vi.stubGlobal("WebSocket", FakeWebSocket);
  vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => {
    if (url.includes("/history")) {
      if (historyEtag === null) {
        return Promise.resolve({
          ok: true,
          json: () => new Promise((resolve) => historyResolvers.push(resolve)),
        });
      }
      const headers = new Headers({ etag: historyEtag });
      const ifNoneMatch = (init?.headers as Record<string, string> | undefined)?.["If-None-Match"];
      const res = ifNoneMatch === historyEtag
        ? { ok: true, status: 304, headers, json: () => { throw new Error("must not parse a 304"); } }
        : { ok: true, status: 200, headers, json: () => new Promise((resolve) => historyResolvers.push(resolve)) };
      if (!deferHistoryFetch) return Promise.resolve(res);
      return new Promise((resolve) => historyFetchResolvers.push(() => resolve(res)));
    }
    if (url.includes("/preview-status")) {
      return Promise.resolve({
        ok: true,
        json: () => deferPreviewStatus
          ? new Promise((resolve) => previewStatusResolvers.push(resolve))
          : Promise.resolve({ known: true, running: false }),
      });
    }
    return Promise.resolve({ ok: true, json: () => Promise.resolve({ sessions: [], repos: [], agents: [] }) });
  }));
  useSessionStore.getState().reset();
  useSessionStore.setState({ sessions: [] });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  __resetHistoryCache();
});

describe("transcript hydration across session switches and reconnects", () => {
  it("keeps the incoming session's attach snapshot instead of its stale history baseline", async () => {
    useSessionStore.getState().setSessionId("A");
    const { result, rerender } = renderHook(
      ({ id }: { id: string }) => useConnectionStack(id),
      { initialProps: { id: "A" } },
    );

    await act(async () => { FakeWebSocket.instances[0].simulateOpen(); });
    await waitFor(() => expect(historyResolvers).toHaveLength(1));

    await act(async () => { result.current.reconnect(); });
    expect(result.current.status).toBe("connecting");
    expect(useSessionStore.getState().historyLoaded).toBe(false);

    await act(async () => { historyResolvers[0](historyPayload(["A baseline"])); });
    expect(useSessionStore.getState().historyLoaded).toBe(true);

    // handed the value it already holds, so `useConnectionSync` never re-runs.
    await act(async () => {
      resumeSessionInternal("B");
      rerender({ id: "B" });
    });
    expect(result.current.status).toBe("connecting");
    expect(useSessionStore.getState().historyLoaded).toBe(false);

    const socketB = FakeWebSocket.instances[FakeWebSocket.instances.length - 1];
    await act(async () => { socketB.simulateOpen(); });
    await waitFor(() => expect(historyResolvers).toHaveLength(2));
    await act(async () => {
      socketB.simulateMessage({
        type: "turn_snapshot",
        sessionId: "B",
        messages: [{ role: "assistant", text: "B live tail" }],
      });
    });
    await act(async () => { historyResolvers[1](historyPayload(["B stale baseline"])); });

    await waitFor(() => {
      expect(useSessionStore.getState().messages.map((m) => m.text)).toEqual(["B live tail"]);
    });
  });

  // planning#467: the cached payload holds only persisted rows, and the queued snapshot then
  // restores the running turn's tail.
  it("restores the running turn's tail after a reconnect whose history load answered 304", async () => {
    historyEtag = '"v1"';
    useSessionStore.getState().setSessionId("A");
    const { result } = renderHook(({ id }: { id: string }) => useConnectionStack(id), {
      initialProps: { id: "A" },
    });

    await act(async () => { FakeWebSocket.instances[0].simulateOpen(); });
    await waitFor(() => expect(historyResolvers).toHaveLength(1));
    await act(async () => { historyResolvers[0](historyPayload(["persisted"])); });
    expect(useSessionStore.getState().messages.map((m) => m.text)).toEqual(["persisted"]);

    act(() => {
      useSessionStore.getState().setMessages((prev) => [
        ...prev,
        { role: "assistant", text: "streamed since", inProgress: true },
      ]);
    });

    deferHistoryFetch = true;
    await act(async () => { result.current.reconnect(); });
    expect(useSessionStore.getState().historyLoaded).toBe(false);

    const reconnected = FakeWebSocket.instances[FakeWebSocket.instances.length - 1];
    await act(async () => { reconnected.simulateOpen(); });
    await waitFor(() => expect(historyFetchResolvers).toHaveLength(1));

    await act(async () => {
      reconnected.simulateMessage({
        type: "turn_snapshot",
        sessionId: "A",
        messages: [
          { role: "assistant", text: "persisted" },
          { role: "assistant", text: "streamed since" },
          { role: "assistant", text: "produced while we were down" },
        ],
      });
    });

    expect(useSessionStore.getState().messages.map((m) => m.text))
      .toEqual(["persisted", "streamed since"]);

    await act(async () => { historyFetchResolvers[0](); });
    await waitFor(() => expect(useSessionStore.getState().historyLoaded).toBe(true));

    expect(historyResolvers).toHaveLength(1);

    await waitFor(() => {
      expect(useSessionStore.getState().messages.map((m) => m.text))
        .toEqual(["persisted", "streamed since", "produced while we were down"]);
    });
  });

  // Hydration must key on the flag itself, or a flag lowered without moving the socket leaves
  // live events queued.
  it("re-issues the history load whenever the baseline is lowered without moving the socket", async () => {
    useSessionStore.getState().setSessionId("A");
    renderHook(({ id }: { id: string }) => useConnectionStack(id), {
      initialProps: { id: "A" },
    });

    await act(async () => { FakeWebSocket.instances[0].simulateOpen(); });
    await waitFor(() => expect(historyResolvers).toHaveLength(1));
    await act(async () => { historyResolvers[0](historyPayload(["A baseline"])); });
    expect(useSessionStore.getState().historyLoaded).toBe(true);

    await act(async () => { useSessionStore.getState().setHistoryLoaded(false); });

    await waitFor(() => expect(historyResolvers).toHaveLength(2));
    await act(async () => { historyResolvers[1](historyPayload(["A baseline"])); });
    expect(useSessionStore.getState().historyLoaded).toBe(true);
    expect(useSessionStore.getState().messages.map((m) => m.text)).toEqual(["A baseline"]);
  });

  // planning#467: the session id does not change, so no socket is built and no attach comes to
  // repair a cleared transcript.
  it("keeps the running turn's unpersisted tail when the session already on screen is resumed", async () => {
    useSessionStore.getState().setSessionId("A");
    renderHook(({ id }: { id: string }) => useConnectionStack(id), {
      initialProps: { id: "A" },
    });

    await act(async () => { FakeWebSocket.instances[0].simulateOpen(); });
    await waitFor(() => expect(historyResolvers).toHaveLength(1));
    await act(async () => { historyResolvers[0](historyPayload(["persisted"])); });

    act(() => {
      useSessionStore.getState().setMessages((prev) => [
        ...prev,
        { role: "assistant", text: "streamed since", inProgress: true },
      ]);
    });

    await act(async () => { resumeSessionInternal("A"); });

    expect(useSessionStore.getState().messages.map((m) => m.text))
      .toEqual(["persisted", "streamed since"]);
  });

  // The transcript already has its baseline, so the reconnect must not load again underneath
  // the coming snapshot.
  it("keeps the attach snapshot when a reconnect's old history response landed first", async () => {
    useSessionStore.getState().setSessionId("A");
    const { result } = renderHook(({ id }: { id: string }) => useConnectionStack(id), {
      initialProps: { id: "A" },
    });

    await act(async () => { FakeWebSocket.instances[0].simulateOpen(); });
    await waitFor(() => expect(historyResolvers).toHaveLength(1));

    await act(async () => { result.current.reconnect(); });
    expect(result.current.status).toBe("connecting");

    await act(async () => { historyResolvers[0](historyPayload(["stale baseline"])); });
    expect(useSessionStore.getState().historyLoaded).toBe(true);

    const reconnected = FakeWebSocket.instances[FakeWebSocket.instances.length - 1];
    await act(async () => { reconnected.simulateOpen(); });
    await act(async () => {
      reconnected.simulateMessage({
        type: "turn_snapshot",
        sessionId: "A",
        messages: [{ role: "assistant", text: "live tail" }],
      });
    });

    await act(async () => {
      historyResolvers.slice(1).forEach((resolve) => resolve(historyPayload(["stale baseline"])));
    });

    expect(useSessionStore.getState().messages.map((m) => m.text)).toEqual(["live tail"]);
  });

  it("re-arms hydration when the baseline drops after the flag flips but before the load settles", async () => {
    deferPreviewStatus = true;
    useSessionStore.getState().setSessionId("A");
    renderHook(({ id }: { id: string }) => useConnectionStack(id), {
      initialProps: { id: "A" },
    });

    await act(async () => { FakeWebSocket.instances[0].simulateOpen(); });
    await waitFor(() => expect(historyResolvers).toHaveLength(1));

    await act(async () => { historyResolvers[0](historyPayload(["A baseline"])); });
    expect(useSessionStore.getState().historyLoaded).toBe(true);
    await waitFor(() => expect(previewStatusResolvers).toHaveLength(1));

    await act(async () => { useSessionStore.getState().setHistoryLoaded(false); });
    expect(useSessionStore.getState().historyLoaded).toBe(false);

    // The first load finally settles. That must re-arm hydration.
    deferPreviewStatus = false;
    await act(async () => { previewStatusResolvers[0]({ known: true, running: false }); });

    await waitFor(() => expect(historyResolvers).toHaveLength(2));
    await act(async () => { historyResolvers[1](historyPayload(["A baseline"])); });
    expect(useSessionStore.getState().historyLoaded).toBe(true);
  });

  /**
   * The pending-frame flush must not ride along with hydration. An open that
   * correctly skips a redundant history load still has to put a stashed
   * message on the wire.
   */
  it("flushes a stashed message on an open that needs no history load", async () => {
    useSessionStore.getState().setSessionId("A");
    const { result } = renderHook(({ id }: { id: string }) => useConnectionStack(id), {
      initialProps: { id: "A" },
    });

    await act(async () => { FakeWebSocket.instances[0].simulateOpen(); });
    await waitFor(() => expect(historyResolvers).toHaveLength(1));
    await act(async () => { result.current.reconnect(); });

    await act(async () => { historyResolvers[0](historyPayload(["baseline"])); });
    expect(useSessionStore.getState().historyLoaded).toBe(true);

    useSessionStore.getState().setPendingWsMessage({ type: "send_message", text: "first message" });
    const reconnected = FakeWebSocket.instances[FakeWebSocket.instances.length - 1];
    await act(async () => { reconnected.simulateOpen(); });

    expect(reconnected.send).toHaveBeenCalledWith(
      JSON.stringify({ type: "send_message", text: "first message", sessionId: "A" }),
    );
    expect(useSessionStore.getState().pendingWsMessage).toBeUndefined();
  });

  // The render that changes the URL still carries the outgoing socket's "open", which must not
  // start a second load.
  it("issues exactly one history load for an ordinary switch from an open socket", async () => {
    useSessionStore.getState().setSessionId("A");
    const { rerender } = renderHook(({ id }: { id: string }) => useConnectionStack(id), {
      initialProps: { id: "A" },
    });

    await act(async () => { FakeWebSocket.instances[0].simulateOpen(); });
    await waitFor(() => expect(historyResolvers).toHaveLength(1));
    await act(async () => { historyResolvers[0](historyPayload(["A baseline"])); });

    await act(async () => {
      resumeSessionInternal("B");
      rerender({ id: "B" });
    });
    // The stale-"open" render must not have started anything.
    expect(historyResolvers).toHaveLength(1);

    const socketB = FakeWebSocket.instances[FakeWebSocket.instances.length - 1];
    await act(async () => { socketB.simulateOpen(); });
    await waitFor(() => expect(historyResolvers).toHaveLength(2));

    await act(async () => { historyResolvers[1](historyPayload(["B baseline"])); });
    expect(historyResolvers).toHaveLength(2);
  });

  it("ignores an abandoned load that settles after its replacement started", async () => {
    useSessionStore.getState().setSessionId("A");
    const connected: string[] = [];
    const { result } = renderHook(({ id }: { id: string }) => {
      const ws = useSessionWebSocket(id);
      useConnectionSync({
        status: ws.status,
        send: ws.send,
        onSessionConnect: (sid) => { connected.push(sid); },
      });
      return ws;
    }, { initialProps: { id: "A" } });

    await act(async () => { FakeWebSocket.instances[0].simulateOpen(); });
    await waitFor(() => expect(historyResolvers).toHaveLength(1));

    await act(async () => { result.current.reconnect(); });
    const reconnected = FakeWebSocket.instances[FakeWebSocket.instances.length - 1];
    await act(async () => { reconnected.simulateOpen(); });
    await waitFor(() => expect(historyResolvers).toHaveLength(2));

    await act(async () => { historyResolvers[0](historyPayload(["stale"])); });
    expect(historyResolvers).toHaveLength(2);

    await act(async () => { historyResolvers[1](historyPayload(["current"])); });
    expect(historyResolvers).toHaveLength(2);
    expect(useSessionStore.getState().historyLoaded).toBe(true);
    expect(useSessionStore.getState().messages.map((m) => m.text)).toEqual(["current"]);

    expect(connected).toEqual(["A"]);
  });
});
