import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { renderHook, cleanup, act } from "@testing-library/react";
import { useServerEvents } from "./useServerEvents.js";
import { handleRewindComplete } from "./message-handlers/rewind-complete.js";
import { useSessionStore } from "../stores/session-store.js";
import { useSettingsStore } from "../stores/settings-store.js";
import { useUiStore } from "../stores/ui-store.js";
import { usePrStore } from "../stores/pr-store.js";
import type { PrStatusSummary } from "../../server/shared/types.js";
import { getParkedHarness, getSavedModelId } from "../utils/local-storage.js";
import { persistHarnessPick } from "../utils/harness-seed.js";
import { applyModelList, exportModelList, getModel, serializeModelList } from "../../server/shared/catalogue/index.js";

const reloadForUpdate = vi.hoisted(() => vi.fn(() => Promise.resolve()));
vi.mock("../utils/reload-for-update.js", () => ({ reloadForUpdate }));

class FakeEventSource {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSED = 2;
  static last: FakeEventSource | null = null;
  static created = 0;
  listeners = new Map<string, ((e: MessageEvent) => void)[]>();
  readyState = 1;
  url: string;
  closed = false;
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(url: string) {
    this.url = url;
    FakeEventSource.last = this;
    FakeEventSource.created += 1;
  }
  addEventListener(type: string, cb: (e: MessageEvent) => void): void {
    const arr = this.listeners.get(type) ?? [];
    arr.push(cb);
    this.listeners.set(type, arr);
  }
  removeEventListener(): void {}
  close(): void {
    this.closed = true;
  }
  emit(type: string, data: unknown): void {
    for (const cb of this.listeners.get(type) ?? []) {
      cb({ data: JSON.stringify(data) } as MessageEvent);
    }
  }

  failConnection(): void {
    this.readyState = FakeEventSource.CLOSED;
    this.onerror?.();
  }
}

describe("useServerEvents — session_agent_started", () => {
  beforeEach(() => {
    vi.stubGlobal("EventSource", FakeEventSource as unknown as typeof EventSource);
    FakeEventSource.last = null;
    useSessionStore.setState({
      sessionId: "s1",
      isLoading: false,
      activity: undefined,
      activeRunnerSessions: new Set<string>(),
    });
    useSettingsStore.setState({
      providerAccountAuths: {},
      providerAccountAuthErrors: {},
      authDiagnostics: {},
    });
    useUiStore.setState({ toast: null });
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("sets isLoading + activity when the active session's agent starts (system-initiated turn)", () => {
    renderHook(() => useServerEvents());
    const es = FakeEventSource.last!;

    act(() => {
      es.emit("session_agent_started", { sessionId: "s1", activity: "Reviewing with Codex..." });
    });

    const store = useSessionStore.getState();
    expect(store.isLoading).toBe(true);
    expect(store.activity).toEqual({ label: "Reviewing with Codex..." });
    expect(store.activeRunnerSessions.has("s1")).toBe(true);
  });

  it("does NOT set isLoading when a different (background) session's agent starts", () => {
    renderHook(() => useServerEvents());
    const es = FakeEventSource.last!;

    act(() => {
      es.emit("session_agent_started", { sessionId: "other" });
    });

    const store = useSessionStore.getState();
    expect(store.isLoading).toBe(false);
    expect(store.activity).toBeUndefined();

    expect(store.activeRunnerSessions.has("other")).toBe(true);
  });

  // planning#637 — a later turn is not in a rewind's snapshot, so undoing the rewind would remove it.
  describe("a rewind's undo", () => {
    const rewound = (sessionId: string): void => {
      // With no active session the handler skips its refetches, which this test has no server for.
      const active = useSessionStore.getState().sessionId;
      useSessionStore.setState({ sessionId: undefined });
      handleRewindComplete({} as never, {
        type: "rewind_complete",
        gapPosition: 0,
        action: "both",
        commitHash: "abc1234",
        droppedMessageCount: 0,
        snapshotSessionId: sessionId,
        snapshotExpiresAt: Date.now() + 60_000,
      } as never);
      useSessionStore.setState({ sessionId: active });
    };

    beforeEach(() => {
      useSessionStore.setState({ rewindRecoveries: {}, messages: [] });
      useUiStore.getState().setToast(null);
    });

    it("is withdrawn when a turn starts in that session", () => {
      renderHook(() => useServerEvents());
      rewound("s1");
      expect(useSessionStore.getState().rewindRecoveries.s1).toBeDefined();
      expect(useUiStore.getState().toast?.action?.label).toBe("Undo");

      act(() => {
        FakeEventSource.last!.emit("session_agent_started", { sessionId: "s1" });
      });

      expect(useSessionStore.getState().rewindRecoveries.s1).toBeUndefined();
      expect(useUiStore.getState().toast).toBeNull();
    });

    it("stays when the turn starts in a different session", () => {
      renderHook(() => useServerEvents());
      rewound("s1");

      act(() => {
        FakeEventSource.last!.emit("session_agent_started", { sessionId: "other" });
      });

      expect(useSessionStore.getState().rewindRecoveries.s1).toBeDefined();
      expect(useUiStore.getState().toast?.action?.label).toBe("Undo");
    });

    it("leaves a newer toast alone", () => {
      renderHook(() => useServerEvents());
      rewound("s1");
      useUiStore.getState().setToast({ message: "Something else" });

      act(() => {
        FakeEventSource.last!.emit("session_agent_started", { sessionId: "s1" });
      });

      expect(useUiStore.getState().toast?.message).toBe("Something else");
    });

    it("keeps a fork's undo, which the server keeps through the parent's later turns", () => {
      renderHook(() => useServerEvents());
      useSessionStore.getState().setRewindRecovery({ sessionId: "s1", action: "fork", expiresAt: Date.now() + 60_000 });

      act(() => {
        FakeEventSource.last!.emit("session_agent_started", { sessionId: "s1" });
      });

      expect(useSessionStore.getState().rewindRecoveries.s1?.action).toBe("fork");
    });
  });
});

describe("useServerEvents — session_list and the All sessions dialog", () => {
  beforeEach(() => {
    vi.stubGlobal("EventSource", FakeEventSource as unknown as typeof EventSource);
    FakeEventSource.last = null;
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  // docs/323-archived-session-data-retention req 7 — session_list has no archived rows,
  // so the deletion date of an archived row reaches the open dialog only by a new fetch.
  it("fetches all sessions again while the dialog is open, and not when it is closed", () => {
    const fetchAllSessions = vi.fn().mockResolvedValue(undefined);
    useSessionStore.setState({ fetchAllSessions, allSessionsDialogOpen: false });
    renderHook(() => useServerEvents());
    const es = FakeEventSource.last!;

    act(() => { es.emit("session_list", { sessions: [] }); });
    expect(fetchAllSessions).not.toHaveBeenCalled();

    useSessionStore.setState({ allSessionsDialogOpen: true });
    act(() => { es.emit("session_list", { sessions: [] }); });
    expect(fetchAllSessions).toHaveBeenCalledTimes(1);
  });

  // Each frame parses into new objects; the store keeps the rows that did not change.
  it("keeps the objects of rows a broadcast did not change", () => {
    useSessionStore.setState({ sessions: [], allSessionsDialogOpen: false });
    renderHook(() => useServerEvents());
    const es = FakeEventSource.last!;
    const row = (id: string, lastUsedAt: string) => ({
      id, title: id, createdAt: "2026-01-01T00:00:00.000Z", lastUsedAt, remoteUrl: "",
    });

    act(() => { es.emit("session_list", { sessions: [row("a", "t1"), row("b", "t1")] }); });
    const first = useSessionStore.getState().sessions;

    act(() => { es.emit("session_list", { sessions: [row("a", "t1"), row("b", "t1")] }); });
    expect(useSessionStore.getState().sessions).toBe(first);

    act(() => { es.emit("session_list", { sessions: [row("a", "t1"), row("b", "t2")] }); });
    const third = useSessionStore.getState().sessions;
    expect(third[0]).toBe(first[0]);
    expect(third[1]).not.toBe(first[1]);
    expect(third[1].lastUsedAt).toBe("t2");
  });
});

describe("useServerEvents — pr_status connect snapshot", () => {
  beforeEach(() => {
    vi.stubGlobal("EventSource", FakeEventSource as unknown as typeof EventSource);
    FakeEventSource.last = null;
    usePrStore.getState().reset();
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  // The snapshot covers the sidebar; a session opened from All sessions got its status on its socket.
  it("drops only what its scope covers", () => {
    const pr = (sessionId: string): PrStatusSummary => ({
      sessionId,
      prNumber: 1,
      prUrl: "https://github.com/o/r/pull/1",
      prTitle: "t",
      prBody: "",
      prState: "merged",
      baseBranch: "main",
      headBranch: `shipit/${sessionId}`,
      insertions: 0,
      deletions: 0,
      checks: { state: "success", total: 1, passed: 1, failed: 0, pending: 0 },
      mergeable: "unknown",
      reviewDecision: "none",
      autoMergeEnabled: false,
    });
    usePrStore.getState().applyPrStatusUpdates([pr("in-sidebar"), pr("archived")]);
    renderHook(() => useServerEvents());

    act(() => {
      FakeEventSource.last!.emit("pr_status", { updates: [], isSnapshot: true, scope: ["in-sidebar"] });
    });

    expect(usePrStore.getState().statusBySession["in-sidebar"]).toBeUndefined();
    expect(usePrStore.getState().statusBySession.archived).toBeDefined();
  });
});

describe("useServerEvents — session_attention background work", () => {
  beforeEach(() => {
    vi.stubGlobal("EventSource", FakeEventSource as unknown as typeof EventSource);
    FakeEventSource.last = null;
    useSessionStore.setState({
      sessionId: "s1",
      backgroundTaskSessions: new Map<string, string[]>(),
      awaitingPermissionSessions: new Set<string>(),
    });
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("marks a session busy when background work starts in it, unopened", () => {
    renderHook(() => useServerEvents());
    const es = FakeEventSource.last!;

    act(() => {
      es.emit("session_attention", {
        sessionId: "other",
        backgroundTasks: ["shipit agent run --agent codex"],
      });
    });

    expect(useSessionStore.getState().backgroundTaskSessions.get("other")).toEqual([
      "shipit agent run --agent codex",
    ]);
  });

  it("clears the marker when the list drains", () => {
    renderHook(() => useServerEvents());
    const es = FakeEventSource.last!;

    act(() => {
      es.emit("session_attention", { sessionId: "other", backgroundTasks: ["npm test"] });
      es.emit("session_attention", { sessionId: "other", backgroundTasks: [] });
    });

    expect(useSessionStore.getState().backgroundTaskSessions.has("other")).toBe(false);
  });

  // The two live forms share one event name, so each must apply only its own

  it("leaves the awaiting-permission set alone", () => {
    renderHook(() => useServerEvents());
    const es = FakeEventSource.last!;

    act(() => {
      es.emit("session_attention", { sessionId: "other", awaitingPermission: true });
      es.emit("session_attention", { sessionId: "other", backgroundTasks: ["npm test"] });
    });

    expect(useSessionStore.getState().awaitingPermissionSessions.has("other")).toBe(true);
  });

  it("clears the marker when the session's container is reaped", () => {
    renderHook(() => useServerEvents());
    const es = FakeEventSource.last!;

    act(() => {
      es.emit("session_attention", { sessionId: "other", backgroundTasks: ["Codex consult"] });
      es.emit("session_status", { sessionId: "other", running: false, reason: "idle-disposed" });
    });

    expect(useSessionStore.getState().backgroundTaskSessions.has("other")).toBe(false);
  });

  it("still reconciles both sets wholesale from the connect snapshot", () => {
    renderHook(() => useServerEvents());
    const es = FakeEventSource.last!;

    act(() => {
      es.emit("session_attention", { sessionId: "gone", backgroundTasks: ["npm test"] });
      es.emit("session_attention", {
        awaitingPermissionSessionIds: [],
        backgroundTaskSessionIds: ["fresh"],
      });
    });

    const marker = useSessionStore.getState().backgroundTaskSessions;
    expect(marker.has("gone")).toBe(false);
    expect(marker.has("fresh")).toBe(true);
  });
});

describe("useServerEvents — Claude auth diagnostics", () => {
  beforeEach(() => {
    vi.stubGlobal("EventSource", FakeEventSource as unknown as typeof EventSource);
    FakeEventSource.last = null;
    useSettingsStore.setState({
      authDiagnostics: {},
      providerAccountAuths: {},
      providerAccountAuthErrors: {},
    });
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("stores progress and log events under the account they name, and keeps them after a failure", () => {
    renderHook(() => useServerEvents());
    const es = FakeEventSource.last!;

    act(() => {
      es.emit("agent_auth_progress", {
        loginId: "anthropic-oauth",
        accountId: "acct-a",
        attemptId: "attempt-1",
        phase: "waiting_for_url",
        message: "Waiting for Claude CLI to print an authentication link.",
        elapsedMs: 1200,
      });
      es.emit("agent_auth_log", {
        loginId: "anthropic-oauth",
        accountId: "acct-a",
        attemptId: "attempt-1",
        timestamp: "2026-07-11T00:00:00.000Z",
        level: "info",
        source: "cli_stdout",
        message: "Browser did not open.",
      });
      es.emit("agent_auth_pending", {
        loginId: "anthropic-oauth",
        accountId: "acct-a",
        details: { kind: "code-paste-url", verificationUri: "https://claude.ai/oauth/authorize?code=true" },
      });
      es.emit("agent_auth_failed", {
        loginId: "anthropic-oauth",
        accountId: "acct-a",
        reason: "error",
        message: "Claude sign-in failed.",
      });
    });

    const diagnostics = useSettingsStore.getState().authDiagnostics;
    expect(diagnostics["acct-a"]).toMatchObject({
      attemptId: "attempt-1",
      active: false,
      phase: "failed",
      message: "Claude sign-in failed.",
    });
    expect(diagnostics["acct-a"]?.entries).toHaveLength(1);

    expect(Object.keys(diagnostics)).toEqual(["acct-a"]);
  });

  // docs/150 — a second account's attempt gets its own buffer. It cannot happen

  it("keeps two accounts' diagnostics apart", () => {
    renderHook(() => useServerEvents());
    const es = FakeEventSource.last!;

    act(() => {
      es.emit("agent_auth_log", {
        loginId: "anthropic-oauth",
        accountId: "acct-a",
        attemptId: "attempt-a",
        timestamp: "2026-07-11T00:00:00.000Z",
        level: "info",
        source: "cli_stdout",
        message: "A's output.",
      });
      es.emit("agent_auth_log", {
        loginId: "anthropic-oauth",
        accountId: "acct-b",
        attemptId: "attempt-b",
        timestamp: "2026-07-11T00:00:01.000Z",
        level: "info",
        source: "cli_stdout",
        message: "B's output.",
      });
      es.emit("agent_auth_failed", {
        loginId: "anthropic-oauth",
        accountId: "acct-b",
        reason: "error",
        message: "B failed.",
      });
    });

    const diagnostics = useSettingsStore.getState().authDiagnostics;
    expect(diagnostics["acct-a"]?.entries.map((e) => e.message)).toEqual(["A's output."]);
    expect(diagnostics["acct-b"]?.entries.map((e) => e.message)).toEqual(["B's output."]);

    expect(diagnostics["acct-a"]?.phase).toBeNull();
    expect(diagnostics["acct-b"]?.phase).toBe("failed");
  });

  it("surfaces missing Claude credentials on the exact account", () => {
    renderHook(() => useServerEvents());
    const es = FakeEventSource.last!;

    act(() => {
      es.emit("agent_auth_failed", {
        loginId: "anthropic-oauth",
        accountId: "acct-missing",
        reason: "missing_credentials",
      });
    });

    expect(useSettingsStore.getState().providerAccountAuthErrors["anthropic-oauth:acct-missing"])
      .toBe("Claude credentials are missing. Sign in again.");
    expect(useUiStore.getState().toast?.message).toBe("Claude credentials are missing. Sign in again.");
  });

  it("drops an unscoped diagnostics payload rather than pooling it", () => {
    renderHook(() => useServerEvents());
    const es = FakeEventSource.last!;

    act(() => {
      es.emit("agent_auth_progress", {
        loginId: "anthropic-oauth",
        attemptId: "attempt-unscoped",
        phase: "waiting_for_url",
        message: "Waiting for Claude CLI to print an authentication link.",
      });
      es.emit("agent_auth_log", {
        loginId: "anthropic-oauth",
        attemptId: "attempt-unscoped",
        timestamp: "2026-07-11T00:00:00.000Z",
        level: "info",
        source: "cli_stdout",
        message: "Browser did not open.",
      });
    });

    expect(useSettingsStore.getState().authDiagnostics).toEqual({});

    expect(useSettingsStore.getState().providerAccountAuths).toEqual({});
  });

  it("keeps an account-scoped Claude login attached to its provider-account row", () => {
    renderHook(() => useServerEvents());
    const es = FakeEventSource.last!;

    act(() => {
      es.emit("agent_auth_pending", {
        loginId: "anthropic-oauth",
        accountId: "acct-secondary",
        details: { kind: "code-paste-url", verificationUri: "https://claude.ai/oauth/authorize?secondary=true" },
      });
    });

    expect(useSettingsStore.getState().providerAccountAuths["anthropic-oauth:acct-secondary"]).toEqual({
      loginId: "anthropic-oauth",
      accountId: "acct-secondary",
      verificationUri: "https://claude.ai/oauth/authorize?secondary=true",
    });

    act(() => {
      es.emit("agent_auth_complete", { loginId: "anthropic-oauth", accountId: "acct-secondary" });
    });
    expect(useSettingsStore.getState().providerAccountAuths["anthropic-oauth:acct-secondary"]).toBeUndefined();
  });
});

describe("useServerEvents — SSE reconnect after a failed connection", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("EventSource", FakeEventSource as unknown as typeof EventSource);
    FakeEventSource.last = null;
    FakeEventSource.created = 0;
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("reopens the stream with backoff when the connection is failed (CLOSED)", () => {
    renderHook(() => useServerEvents());
    const first = FakeEventSource.last!;
    expect(FakeEventSource.created).toBe(1);

    act(() => {
      first.failConnection();
    });

    expect(FakeEventSource.created).toBe(1);

    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(FakeEventSource.created).toBe(2);
    expect(FakeEventSource.last).not.toBe(first);
    expect(first.closed).toBe(true);

    act(() => {
      FakeEventSource.last!.failConnection();
      vi.advanceTimersByTime(1000);
    });
    expect(FakeEventSource.created).toBe(2);
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(FakeEventSource.created).toBe(3);
  });

  it("does not schedule a retry while the browser's own auto-reconnect is in flight", () => {
    renderHook(() => useServerEvents());
    const es = FakeEventSource.last!;

    act(() => {
      es.readyState = FakeEventSource.CONNECTING;
      es.onerror?.();
      vi.advanceTimersByTime(30_000);
    });

    expect(FakeEventSource.created).toBe(1);
  });

  it("stops retrying once the hook unmounts", () => {
    const { unmount } = renderHook(() => useServerEvents());

    act(() => {
      FakeEventSource.last!.failConnection();
    });
    unmount();
    act(() => {
      vi.advanceTimersByTime(30_000);
    });

    expect(FakeEventSource.created).toBe(1);
  });

  // Must stay last: the reload guard in the hook is module-level and latches

  it("reloads the page when the reconnected orchestrator advertises a new build id", () => {
    vi.stubGlobal("__SHIPIT_CLIENT_BUILD_ID__", "old-build");
    reloadForUpdate.mockClear();

    renderHook(() => useServerEvents());
    const stranded = FakeEventSource.last!;

    act(() => {
      stranded.failConnection();
      vi.advanceTimersByTime(1000);
    });
    const reconnected = FakeEventSource.last!;

    // there is no second stream and `system_info` is never re-delivered.
    expect(reconnected).not.toBe(stranded);

    act(() => {
      reconnected.emit("system_info", {
        processStartedAt: 1,
        buildId: "new-build",
        updateMode: "managed",
      });
    });

    expect(reloadForUpdate).toHaveBeenCalledOnce();
  });
});

describe("useServerEvents — foreground reconnect", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("EventSource", FakeEventSource as unknown as typeof EventSource);
    FakeEventSource.last = null;
    FakeEventSource.created = 0;
    setHidden(false);
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  function setHidden(hidden: boolean): void {
    Object.defineProperty(document, "hidden", { value: hidden, configurable: true });
  }

  function backgroundAndReturn(): void {
    setHidden(true);
    document.dispatchEvent(new Event("visibilitychange"));
    setHidden(false);
  }

  it.each([
    ["visibilitychange", () => document.dispatchEvent(new Event("visibilitychange"))],

    ["a bfcache pageshow", () => window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }))],
    ["online", () => window.dispatchEvent(new Event("online"))],
  ])("reopens the stream on %s", (_name, fire) => {
    renderHook(() => useServerEvents());
    expect(FakeEventSource.created).toBe(1);

    act(() => {
      fire();
    });

    expect(FakeEventSource.created).toBe(2);
  });

  // Each reopen makes the server send its whole connect snapshot again.
  it("keeps the stream it opened through the first load's pageshow", () => {
    renderHook(() => useServerEvents());

    act(() => {
      window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: false }));
    });

    expect(FakeEventSource.created).toBe(1);
  });

  it("opens one stream per resume, not one per event in the burst", () => {
    renderHook(() => useServerEvents());

    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
      window.dispatchEvent(new Event("focus"));
      window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
    });

    expect(FakeEventSource.created).toBe(2);

    act(() => {
      vi.advanceTimersByTime(1000);
      window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
    });
    expect(FakeEventSource.created).toBe(3);
  });

  it("ignores foreground events fired while the page is still hidden", () => {
    renderHook(() => useServerEvents());
    setHidden(true);

    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
      window.dispatchEvent(new Event("focus"));
    });

    expect(FakeEventSource.created).toBe(1);
  });

  // The two channels must agree on what a resume is, or they drift back apart:

  // bare window `focus` — which the preview iframe fires on every load — cannot

  it("does not tear down a live stream on an iframe focus steal", () => {
    const hasFocus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
    renderHook(() => useServerEvents());

    for (let i = 0; i < 5; i++) {
      act(() => {
        vi.advanceTimersByTime(1000);                             
        window.dispatchEvent(new Event("blur"));
        window.dispatchEvent(new Event("focus"));
      });
    }

    expect(FakeEventSource.created).toBe(1);
    hasFocus.mockRestore();
  });

  it("reopens when focus returns from another window", () => {
    const hasFocus = vi.spyOn(document, "hasFocus").mockReturnValue(false);
    renderHook(() => useServerEvents());

    act(() => {
      window.dispatchEvent(new Event("blur"));
      window.dispatchEvent(new Event("focus"));
    });

    expect(FakeEventSource.created).toBe(2);
    hasFocus.mockRestore();
  });

  it("still reopens on focus after the page was actually backgrounded", () => {
    renderHook(() => useServerEvents());

    act(() => {
      backgroundAndReturn();
      window.dispatchEvent(new Event("focus"));
    });

    expect(FakeEventSource.created).toBe(2);
  });

  it("still reopens on focus after pagehide", () => {
    renderHook(() => useServerEvents());

    act(() => {
      window.dispatchEvent(new Event("pagehide"));
      window.dispatchEvent(new Event("focus"));
    });

    expect(FakeEventSource.created).toBe(2);
  });

  it("reopens on focus when the stream is already closed", () => {
    renderHook(() => useServerEvents());

    act(() => {
      FakeEventSource.last!.failConnection();
    });
    expect(FakeEventSource.created).toBe(1);

    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(FakeEventSource.created).toBe(2);
  });
});

/**
 * The auth redirect, in BOTH directions.
 *
 * `resolveAuthedSelection` moves the picker off a harness with no usable
 * credential and persists the move, because the seed is what the next session is
 * created from. It was also permanent: a Claude account that went `auth_failed`
 * for a few minutes — which the OAuth refresher classifies optimistically and
 * `markProviderAccountReauthenticated` exists to undo — silently moved every
 * future session to Codex, with nothing on screen ever saying so.
 */
describe("useServerEvents — agent_list auth redirect and its undo", () => {
  const model = (modelId: string, serviceId: string) => ({
    modelId,
    serviceId,
    serviceName: serviceId,
    billingMode: "sub" as const,
    label: modelId,
    canonicalModelKey: modelId,
  });
  const agentPayload = (id: string, runnable: boolean) =>
    id === "claude"
      ? {
          id,
          name: "Claude Code",
          installed: true,
          hasRunnableModels: runnable,
          models: ["claude-opus-5"],
          eligibleModels: [model("claude-opus-5", "anthropic")],
        }
      : {
          id,
          name: "Codex",
          installed: true,
          hasRunnableModels: runnable,
          models: ["gpt-5.6-sol"],
          eligibleModels: [model("gpt-5.6-sol", "openai")],
        };
  const emitAgents = (es: FakeEventSource, claudeRunnable: boolean) => {
    act(() => {
      es.emit("agent_list", {
        agents: [agentPayload("claude", claudeRunnable), agentPayload("codex", true)],
      });
    });
  };

  beforeEach(() => {
    vi.stubGlobal("EventSource", FakeEventSource as unknown as typeof EventSource);
    FakeEventSource.last = null;
    localStorage.clear();
    useUiStore.setState({ activeAgentId: "claude", toast: null, agentList: [] });
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("redirects, parks the displaced selection, and says so", () => {
    localStorage.setItem("vibe-agent-id", "claude");
    localStorage.setItem("vibe-model-id", "claude-opus-5");
    renderHook(() => useServerEvents());

    emitAgents(FakeEventSource.last!, false);

    expect(useUiStore.getState().activeAgentId).toBe("codex");
    expect(localStorage.getItem("vibe-agent-id")).toBe("codex");
    expect(getParkedHarness()).toEqual({
      agentId: "claude",
      model: { modelId: "claude-opus-5", serviceId: "anthropic", billingMode: "sub" },
    });
    expect(useUiStore.getState().toast?.message).toContain("Claude Code");
  });

  it("hands the harness back — with its model — once the credential returns", () => {
    localStorage.setItem("vibe-agent-id", "claude");
    localStorage.setItem("vibe-model-id", "claude-opus-5");
    renderHook(() => useServerEvents());
    const es = FakeEventSource.last!;

    emitAgents(es, false);
    expect(useUiStore.getState().activeAgentId).toBe("codex");

    emitAgents(es, true);

    expect(useUiStore.getState().activeAgentId).toBe("claude");
    expect(localStorage.getItem("vibe-agent-id")).toBe("claude");
    expect(getSavedModelId()).toBe("claude-opus-5");
    expect(getParkedHarness()).toBeUndefined();
    expect(useUiStore.getState().toast?.message).toContain("available again");
  });

  it("does not re-park on a second redirect, so the user's own choice survives", () => {
    localStorage.setItem("vibe-agent-id", "claude");
    localStorage.setItem("vibe-model-id", "claude-opus-5");
    renderHook(() => useServerEvents());
    const es = FakeEventSource.last!;

    emitAgents(es, false);
    // A second event while still down must not overwrite the park with "codex".
    emitAgents(es, false);

    expect(getParkedHarness()?.agentId).toBe("claude");
  });

  it("leaves a deliberate pick made while the harness was down alone", () => {
    // Choosing Codex while Claude is unreachable means it — the restore must not

    localStorage.setItem("vibe-agent-id", "claude");
    localStorage.setItem("vibe-model-id", "claude-opus-5");
    renderHook(() => useServerEvents());
    const es = FakeEventSource.last!;

    emitAgents(es, false);
    persistHarnessPick({ agentId: "codex", agents: useUiStore.getState().agentList });
    emitAgents(es, true);

    expect(localStorage.getItem("vibe-agent-id")).toBe("codex");
    expect(getSavedModelId()).toBe("gpt-5.6-sol");
  });
});

/**
 * The park describes the SEED, never the session being viewed.
 *
 * `activeAgentId` is synced to whichever session is open (`useConnectionSync`),
 * on purpose. Reading it as "the harness the user chose for new sessions" made
 * the redirect park a pair the user never picked, and made it re-announce itself
 * on every reconnect. Both were found by cross-backend review.
 */
describe("useServerEvents — the redirect acts on the seed, not the viewed session", () => {
  const model = (modelId: string, serviceId: string) => ({
    modelId,
    serviceId,
    serviceName: serviceId,
    billingMode: "sub" as const,
    label: modelId,
    canonicalModelKey: modelId,
  });
  const agentPayload = (id: string, runnable: boolean) =>
    id === "claude"
      ? {
          id,
          name: "Claude Code",
          installed: true,
          hasRunnableModels: runnable,
          models: ["claude-opus-5"],
          eligibleModels: [model("claude-opus-5", "anthropic")],
        }
      : {
          id,
          name: "Codex",
          installed: true,
          hasRunnableModels: runnable,
          models: ["gpt-5.6-sol"],
          eligibleModels: [model("gpt-5.6-sol", "openai")],
        };
  const emit = (es: FakeEventSource, claudeRunnable: boolean, codexRunnable = true) => {
    act(() => {
      es.emit("agent_list", {
        agents: [agentPayload("claude", claudeRunnable), agentPayload("codex", codexRunnable)],
      });
    });
  };

  beforeEach(() => {
    vi.stubGlobal("EventSource", FakeEventSource as unknown as typeof EventSource);
    FakeEventSource.last = null;
    localStorage.clear();
    useUiStore.setState({ activeAgentId: "claude", toast: null, agentList: [] });
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("parks nothing when the viewed session's harness dies but the seed is untouched", () => {

    localStorage.setItem("vibe-agent-id", "claude");
    localStorage.setItem("vibe-model-id", "claude-opus-5");
    useUiStore.setState({ activeAgentId: "codex" });
    renderHook(() => useServerEvents());

    emit(FakeEventSource.last!, true, false);

    expect(getParkedHarness()).toBeUndefined();
    expect(useUiStore.getState().toast).toBeNull();
    expect(getSavedModelId()).toBe("claude-opus-5");
  });

  it("does not re-announce the redirect when a reconnect re-syncs the dead harness", () => {

    localStorage.setItem("vibe-agent-id", "claude");
    localStorage.setItem("vibe-model-id", "claude-opus-5");
    renderHook(() => useServerEvents());
    const es = FakeEventSource.last!;

    emit(es, false);
    expect(useUiStore.getState().toast?.message).toContain("no usable credential");

    useUiStore.setState({ toast: null, activeAgentId: "claude" });
    emit(es, false);

    expect(useUiStore.getState().toast).toBeNull();
    expect(getParkedHarness()?.agentId).toBe("claude");
  });
});

describe("useServerEvents — update_notice (docs/304)", () => {
  beforeEach(() => {
    vi.stubGlobal("EventSource", FakeEventSource as unknown as typeof EventSource);
    FakeEventSource.last = null;
    useUiStore.setState({ updateNotice: null });
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("puts what the check found into the store", () => {
    renderHook(() => useServerEvents());

    act(() => {
      FakeEventSource.last!.emit("update_notice", {
        available: true, latestVersion: "v1.5.0", dismissed: false,
      });
    });

    expect(useUiStore.getState().updateNotice).toEqual({
      available: true, latestVersion: "v1.5.0", dismissed: false,
    });
  });

  it("takes a dismissal made on another device", () => {
    renderHook(() => useServerEvents());

    act(() => {
      FakeEventSource.last!.emit("update_notice", {
        available: true, latestVersion: "v1.5.0", dismissed: false,
      });
      FakeEventSource.last!.emit("update_notice", {
        available: true, latestVersion: "v1.5.0", dismissed: true,
      });
    });

    expect(useUiStore.getState().updateNotice?.dismissed).toBe(true);
  });

  it("clears on null, which is how a reconnect says the update was installed", () => {
    renderHook(() => useServerEvents());

    act(() => {
      FakeEventSource.last!.emit("update_notice", {
        available: true, latestVersion: "v1.5.0", dismissed: false,
      });
      FakeEventSource.last!.emit("update_notice", null);
    });

    expect(useUiStore.getState().updateNotice).toBeNull();
  });
});

describe("useServerEvents — host_cpu", () => {
  beforeEach(() => {
    vi.stubGlobal("EventSource", FakeEventSource as unknown as typeof EventSource);
    FakeEventSource.last = null;
    useUiStore.setState({ hostCpu: null });
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("keeps the newest reading", () => {
    renderHook(() => useServerEvents());

    act(() => {
      FakeEventSource.last!.emit("host_cpu", { usedPercent: 15, cores: 16 });
      FakeEventSource.last!.emit("host_cpu", { usedPercent: 72.5, cores: 16 });
    });

    expect(useUiStore.getState().hostCpu).toEqual({ usedPercent: 72.5, cores: 16 });
  });
});

describe("useServerEvents — agent_list carries the model list (docs/318)", () => {
  const opus6 = { serviceId: "anthropic", billingMode: "sub", modelId: "claude-opus-6" } as const;

  beforeEach(() => {
    vi.stubGlobal("EventSource", FakeEventSource as unknown as typeof EventSource);
    FakeEventSource.last = null;
    useUiStore.setState({ agentList: [] });
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    applyModelList(undefined);
  });

  it("applies the list before it stores the agents, so the re-render sees the new model", () => {
    const doc = exportModelList();
    doc.services.anthropic?.sub?.models.push({
      id: "claude-opus-6",
      label: "Opus 6",
      canonicalModelKey: "claude-opus-6",
      family: "claude",
      styles: ["anthropic-messages"],
      price: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
      contextWindow: { default: 1_000_000 },
    });
    let labelAtStore: string | undefined;
    const unsubscribe = useUiStore.subscribe((state, prev) => {
      if (state.agentList !== prev.agentList) labelAtStore = getModel(opus6)?.label;
    });
    renderHook(() => useServerEvents());

    act(() => {
      FakeEventSource.last!.emit("agent_list", { agents: [], modelList: JSON.parse(serializeModelList(doc)) });
    });
    unsubscribe();

    expect(labelAtStore).toBe("Opus 6");
  });
});
