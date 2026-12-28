import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { loadSessionHistory, __resetHistoryCache } from "./session-data.js";
import { handleArmedItems } from "../hooks/message-handlers/armed.js";
import { handlePresentCleared } from "../hooks/message-handlers/present-cleared.js";
import { handlePresentContent } from "../hooks/message-handlers/present-content.js";
import { handlePresentState } from "../hooks/message-handlers/present-state.js";
import { useUiStore } from "../stores/ui-store.js";
import { useSessionStore } from "../stores/session-store.js";
import { useGitStore } from "../stores/git-store.js";
import { useFileStore } from "../stores/file-store.js";
import { usePreviewStore } from "../stores/preview-store.js";
import { usePermissionStore } from "../stores/permission-store.js";
import { usePresentStore } from "../stores/present-store.js";
import { useBugReportStore } from "../stores/bug-report-store.js";
import { useEgressPromptStore } from "../stores/egress-prompt-store.js";
import { useIssueWriteStore } from "../stores/issue-write-store.js";
import type { IssueWriteCard } from "../../server/shared/types.js";
import { buildVisualElements } from "../components/visual-elements.js";
import { pendingAnswerElementIndex } from "../components/MessageList/pending-answer.js";
import { createElement } from "react";
import { cleanup, render, screen } from "@testing-library/react";
import { MessageList } from "../components/MessageList.js";

const historyBody = (over: Record<string, unknown>): Record<string, unknown> =>
  ({ messages: [], commits: [], agentRunning: false, ...over });

const historyResponse = (over: Record<string, unknown>) =>
  ({ ok: true, json: () => Promise.resolve(historyBody(over)) });

function stubHistory(fetchSpy: ReturnType<typeof vi.fn>, over: Record<string, unknown>): void {
  fetchSpy.mockImplementation((url: string) =>
    Promise.resolve(url.includes("/history") ? historyResponse(over) : { ok: false, status: 404 }));
}

interface HistoryServer {
  requests: { headers: Record<string, string>; cache?: string }[];
  etag: string;
  body: Record<string, unknown>;
}

function installHistoryServer(etag: string, body: Record<string, unknown>): HistoryServer {
  const server: HistoryServer = { requests: [], etag, body };
  globalThis.fetch = vi.fn((url: string, init?: RequestInit) => {
    if (!url.includes("/history")) return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ tree: [] }) });
    const requestHeaders = (init?.headers ?? {}) as Record<string, string>;
    server.requests.push({ headers: requestHeaders, cache: init?.cache });
    const headers = new Headers({ etag: server.etag });
    if (requestHeaders["If-None-Match"] === server.etag) {
      return Promise.resolve({ ok: true, status: 304, headers, json: () => { throw new Error("must not parse a 304"); } });
    }
    return Promise.resolve({ ok: true, status: 200, headers, json: () => Promise.resolve(server.body) });
  }) as unknown as typeof fetch;
  return server;
}

describe("loadSessionHistory — modelInfo seeding", () => {
  let fetchSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    useUiStore.getState().reset();
    useSessionStore.getState().reset();
    useGitStore.getState().reset();
    useFileStore.getState().reset();

    fetchSpy = vi.fn();

    stubHistory(fetchSpy, {
      turnUsage: [
        {
          inputTokens: 100,
          outputTokens: 50,
          costUsd: 0.001,
          timestamp: "2026-05-19T00:00:00Z",
          model: "claude-sonnet-4-20250514",
        },
      ],
      sessionUsage: null,
      cumulativeInputTokens: 100,
      cumulativeOutputTokens: 50,
    });
    globalThis.fetch = fetchSpy as unknown as typeof fetch;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("seeds modelInfo from the most recent turn's model field", async () => {
    useSessionStore.getState().setSessionId("sess-1");
    expect(useUiStore.getState().modelInfo).toBeNull();
    await loadSessionHistory("sess-1");
    const info = useUiStore.getState().modelInfo;
    expect(info).not.toBeNull();
    expect(info?.model).toBe("claude-sonnet-4-20250514");

    expect(info?.contextWindowTokens).toBe(200_000);
  });

  it("walks backward to find the most recent turn that recorded a model", async () => {
    useSessionStore.getState().setSessionId("sess-2");
    stubHistory(fetchSpy, {
      turnUsage: [
        {
          inputTokens: 100,
          outputTokens: 50,
          costUsd: 0.001,
          timestamp: "2026-05-18T00:00:00Z",
          model: "claude-opus-4-8",
        },
        {
          inputTokens: 200,
          outputTokens: 80,
          costUsd: 0.002,
          timestamp: "2026-05-19T00:00:00Z",
        },
      ],
      cumulativeInputTokens: 300,
      cumulativeOutputTokens: 130,
    });

    await loadSessionHistory("sess-2");
    const info = useUiStore.getState().modelInfo;
    expect(info?.model).toBe("claude-opus-4-8");

    expect(info?.contextWindowTokens).toBe(1_000_000);
  });

  it("prefers the window the server sends for a capped route", async () => {
    useSessionStore.getState().setSessionId("sess-capped");
    stubHistory(fetchSpy, {
      turnUsage: [{ inputTokens: 1, outputTokens: 1, costUsd: 0, timestamp: "2026-12-11T00:00:00Z", model: "gpt-6.3-astra" }],
      contextWindowTokens: 272_000,
    });

    await loadSessionHistory("sess-capped");
    expect(useUiStore.getState().modelInfo).toEqual({ model: "gpt-6.3-astra", contextWindowTokens: 272_000 });
  });

  it("leaves modelInfo null when no turn recorded a model", async () => {
    useSessionStore.getState().setSessionId("sess-3");
    stubHistory(fetchSpy, {
      turnUsage: [
        {
          inputTokens: 100,
          outputTokens: 50,
          costUsd: 0.001,
          timestamp: "2026-05-19T00:00:00Z",
        },
      ],
      cumulativeInputTokens: 100,
      cumulativeOutputTokens: 50,
    });

    await loadSessionHistory("sess-3");
    expect(useUiStore.getState().modelInfo).toBeNull();
  });

  it("clears a previous session's context reading when this session has no turns", async () => {
    useUiStore.getState().setContextTokens(64_000);
    useSessionStore.getState().setSessionId("fresh-session");
    stubHistory(fetchSpy, {
      turnUsage: [],
      sessionUsage: null,
      cumulativeInputTokens: 0,
      cumulativeOutputTokens: 0,
    });

    await loadSessionHistory("fresh-session");

    expect(useUiStore.getState().contextTokens).toBe(0);
  });

  it("ignores history responses for sessions that are no longer active", async () => {
    useSessionStore.getState().setSessionId("old-session");
    let resolveHistory!: (value: {
      messages: { role: string; text: string }[];
      commits: never[];
      fileTree: never[];
      agentRunning: boolean;
    }) => void;
    const historyPromise = new Promise<{
      messages: { role: string; text: string }[];
      commits: never[];
      fileTree: never[];
      agentRunning: boolean;
    }>((resolve) => {
      resolveHistory = resolve;
    });
    fetchSpy.mockImplementation((url: string) => {
      if (url.includes("/history")) {
        return Promise.resolve({
          ok: true,
          json: () => historyPromise,
        });
      }
      return Promise.resolve({ ok: false, status: 404 });
    });

    const load = loadSessionHistory("old-session");
    useSessionStore.getState().setSessionId("new-session");
    resolveHistory({
      messages: [{ role: "assistant", text: "stale" }],
      commits: [],
      fileTree: [],
      agentRunning: false,
    });
    await load;

    expect(useSessionStore.getState().messages).toEqual([]);
    expect(useSessionStore.getState().historyLoaded).toBe(false);
    expect(useGitStore.getState().commits).toEqual([]);
    expect(useFileStore.getState().tree).toEqual([]);
  });

  it("takes the armed list of the response, unless the socket brought a newer one meanwhile (docs/354-session-timers)", async () => {
    const item = (id: string) => ({ id, kind: "timer" as const, title: id, armedAt: "2026-12-24T12:00:00.000Z" });
    let answer!: (value: unknown) => void;
    fetchSpy.mockImplementation((url: string) => (url.includes("/history")
      ? Promise.resolve({ ok: true, json: () => new Promise((resolve) => { answer = resolve; }) })
      : Promise.resolve({ ok: false, status: 404 })));
    const response = historyBody({ armedItems: [item("from-history")] });
    const ids = () => useSessionStore.getState().armedItems.map((i) => i.id);
    useSessionStore.getState().setSessionId("s1");

    let load = loadSessionHistory("s1");
    await vi.waitFor(() => expect(answer).toBeTypeOf("function"));
    answer(response);
    await load;
    expect(ids()).toEqual(["from-history"]);

    answer = undefined!;
    load = loadSessionHistory("s1");
    await vi.waitFor(() => expect(answer).toBeTypeOf("function"));
    handleArmedItems({} as never, { type: "armed_items", sessionId: "s1", items: [item("live")] });
    answer(response);
    await load;
    expect(ids()).toEqual(["live"]);
  });

  /**
   * The outgoing load is past the `isStillActiveSession()` check and suspended
   * on its file-tree fetch, which by then has no in-flight entry left to abort.
   * Everything it writes after that suspension point would land on whatever
   * session the user has since switched to.
   */
  it("a file tree still in flight cannot let the outgoing session reclaim the dial", async () => {
    // Every moved field differs per session and is asserted, so moving any one
    // of them back below the await fails this test rather than a subset.
    const usageFor = (sessionId: string, costUsd: number) => ({
      sessionId,
      totalDurationMs: 1000,
      turnCount: 1,
      totals: {
        meteredCostUsd: costUsd, meteredTurns: 1, meteredTokens: 10,
        atApiRatesUsd: costUsd, includedTurns: 0, includedTokens: 0,
        legacyCostUsd: 0, legacyTurns: 0, legacyTokens: 0,
      },
    });
    let resolveOutgoingTree!: (value: unknown) => void;
    const outgoingTree = new Promise<unknown>((resolve) => {
      resolveOutgoingTree = resolve;
    });
    fetchSpy.mockImplementation((url: string) => {
      const outgoing = url.includes("sess-outgoing");
      if (url.includes("/history")) {
        return Promise.resolve(historyResponse({
          turnUsage: [
            {
              inputTokens: outgoing ? 100 : 400,
              outputTokens: 50,
              costUsd: 0.001,
              timestamp: "2026-09-17T00:00:00Z",
              model: outgoing ? "claude-opus-4-8" : "claude-sonnet-4-20250514",
            },
          ],
          sessionUsage: usageFor(outgoing ? "sess-outgoing" : "sess-incoming", outgoing ? 9 : 1),
          cumulativeInputTokens: outgoing ? 9000 : 1000,
          cumulativeOutputTokens: outgoing ? 900 : 100,
        }));
      }
      // The outgoing tree resolves late AND successfully, so a write confined
      // to the success branch is covered too.
      if (outgoing && url.includes("/files")) return outgoingTree;
      return Promise.resolve({ ok: false, status: 404 });
    });

    useSessionStore.getState().setSessionId("sess-outgoing");
    const outgoing = loadSessionHistory("sess-outgoing");

    // `historyLoaded` is the last write before the tree is awaited, so it marks
    // the outgoing load as past the guard and suspended — in either ordering.
    await vi.waitFor(() =>
      expect(useSessionStore.getState().historyLoaded).toBe(true),
    );

    // The switch: `resumeSessionInternal` clears the dial, then the incoming
    // session's own load seeds it.
    useUiStore.getState().reset();
    useSessionStore.getState().setHistoryLoaded(false);
    useSessionStore.getState().setSessionId("sess-incoming");
    await loadSessionHistory("sess-incoming");
    expect(useUiStore.getState().modelInfo?.model).toBe("claude-sonnet-4-20250514");

    resolveOutgoingTree({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ tree: [{ name: "stale.ts", path: "stale.ts", type: "file" }] }),
    });
    await outgoing;

    const ui = useUiStore.getState();
    expect(ui.modelInfo).toEqual({
      model: "claude-sonnet-4-20250514",
      contextWindowTokens: 200_000,
    });
    expect(ui.contextTokens).toBe(400);
    expect(ui.currentSessionUsage?.sessionId).toBe("sess-incoming");
    expect(ui.cumulativeInputTokens).toBe(1000);
    expect(ui.cumulativeOutputTokens).toBe(100);
    expect(useFileStore.getState().tree).toEqual([]);
  });

  it("rehydrates the permission store from a persisted card on reload", async () => {
    usePermissionStore.getState().reset();
    useSessionStore.getState().setSessionId("perm-sess");
    stubHistory(fetchSpy, {
      messages: [
        {
          role: "assistant",
          text: "",
          permissionPrompt: {
            requestId: "perm-abc",
            phase: "approved",
            toolName: "Write",
            path: ".npmrc",
            summary: "Write .npmrc",
            agentId: "claude",
            createdAt: "2026-06-11T00:00:00.000Z",
            remembered: true,
          },
        },
        {
          role: "assistant",
          text: "",
          permissionPrompt: {
            requestId: "perm-unanswered",
            phase: "denied",
            toolName: "Bash",
            summary: "Bash: rm -f ~/.gitconfig",
            createdAt: "2026-06-11T00:00:00.000Z",
            unanswered: { waitedMs: 1_800_000 },
          },
        },
      ],
    });

    await loadSessionHistory("perm-sess");

    const card = usePermissionStore.getState().cards["perm-abc"];
    expect(card).toBeDefined();
    expect(card?.phase).toBe("approved");
    expect(card?.remembered).toBe(true);
    expect(card?.path).toBe(".npmrc");
    expect(usePermissionStore.getState().cards["perm-unanswered"]?.unanswered).toEqual({ waitedMs: 1_800_000 });
  });
});

describe("loadSessionHistory — present messages while the request is in flight", () => {
  const entry = (presentId: string, minute = 0) => ({
    presentId,
    mimeType: "text/html",
    filePath: `${presentId}.html`,
    createdAt: `2026-12-01T00:0${minute}:00.000Z`,
  });
  const content = (presentId: string, minute = 0) =>
    { handlePresentContent({} as never, { type: "present_content", sessionId: "s1", ...entry(presentId, minute) }); };
  const cleared = (presentId?: string) =>
    { handlePresentCleared({} as never, { type: "present_cleared", sessionId: "s1", ...(presentId ? { presentId } : {}) }); };
  const state = (...presentations: ReturnType<typeof entry>[]) =>
    { handlePresentState({} as never, { type: "present_state", sessionId: "s1", presentations }); };
  const shown = () => usePresentStore.getState().presentations.map((p) => p.presentId);

  async function load(presentations: ReturnType<typeof entry>[], meanwhile: () => void): Promise<void> {
    let answer: ((value: unknown) => void) | undefined;
    globalThis.fetch = vi.fn((url: string) => (url.includes("/history")
      ? Promise.resolve({ ok: true, json: () => new Promise((resolve) => { answer = resolve; }) })
      : Promise.resolve({ ok: false, status: 404 }))) as unknown as typeof fetch;
    const loading = loadSessionHistory("s1");
    await vi.waitFor(() => expect(answer).toBeTypeOf("function"));
    meanwhile();
    answer!(historyBody({ presentations }));
    await loading;
  }

  beforeEach(() => {
    __resetHistoryCache();
    useUiStore.getState().reset();
    useSessionStore.getState().reset();
    usePresentStore.getState().reset();
    useSessionStore.getState().setSessionId("s1");
  });

  it("adds a file presented meanwhile to the older list, and keeps it selected", async () => {
    await load([entry("a"), entry("b")], () => content("c", 1));
    expect(shown()).toEqual(["a", "b", "c"]);
    expect(usePresentStore.getState().activePresentIndex).toBe(2);
  });

  it("keeps the newer revision, whichever side brought it", async () => {
    await load([entry("a", 1), entry("b", 3)], () => { content("a", 2); content("b", 2); });
    expect(usePresentStore.getState().presentations.map((p) => p.createdAt))
      .toEqual([entry("a", 2).createdAt, entry("b", 3).createdAt]);
  });

  it("does not bring back a file cleared meanwhile, although it was not in the list yet", async () => {
    await load([entry("a"), entry("b")], () => cleared("a"));
    expect(shown()).toEqual(["b"]);
  });

  it("does not bring back anything after a clear of all", async () => {
    await load([entry("a"), entry("b")], () => { cleared(); content("c", 1); });
    expect(shown()).toEqual(["c"]);
  });

  it("prefers a present_state that arrived meanwhile, with the changes after it", async () => {
    await load([entry("old")], () => { state(entry("a"), entry("b")); cleared("a"); content("c", 1); });
    expect(shown()).toEqual(["b", "c"]);
  });

  it("ignores what another session presented while the request was in flight", async () => {
    await load([entry("a")], () => {
      useSessionStore.getState().setSessionId("s2");
      handlePresentContent({} as never, { type: "present_content", sessionId: "s2", ...entry("foreign", 1) });
      useSessionStore.getState().setSessionId("s1");
    });
    expect(shown()).toEqual(["a"]);
  });

  it("lets the response correct an entry that did not come from the socket", async () => {
    await load([entry("a")], () => usePresentStore.getState().addOrReplace(entry("removed")));
    expect(shown()).toEqual(["a"]);
  });

  it("takes a present_state that arrives after the response", async () => {
    await load([entry("old")], () => undefined);
    state(entry("a"));
    expect(shown()).toEqual(["a"]);
  });

  it("takes the response over a list from before the request", async () => {
    content("gone");
    await load([entry("a")], () => undefined);
    expect(shown()).toEqual(["a"]);
    await load([entry("b")], () => undefined);
    expect(shown()).toEqual(["b"]);
  });
});

describe("loadSessionHistory — background-task hydration", () => {
  let fetchSpy: ReturnType<typeof vi.fn>;

  const historyWith = (backgroundTasks?: string[], agentRunning = false) => {
    stubHistory(fetchSpy, {
      agentRunning,
      ...(backgroundTasks ? { backgroundTasks } : {}),
    });
  };

  beforeEach(() => {
    useUiStore.getState().reset();
    useSessionStore.getState().reset();
    useGitStore.getState().reset();
    useFileStore.getState().reset();
    fetchSpy = vi.fn();
    globalThis.fetch = fetchSpy as unknown as typeof fetch;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("keeps the status line up for a between-turns session with outstanding work", async () => {
    useSessionStore.getState().setSessionId("bg-sess");
    historyWith(["npm test"]);

    await loadSessionHistory("bg-sess");

    const state = useSessionStore.getState();
    expect(state.isLoading).toBe(true);
    expect(state.activity?.label).toBe("Waiting for: npm test");
    expect(state.backgroundTaskSessions.get("bg-sess")).toEqual(["npm test"]);
  });

  it("upgrades the unnamed SSE-snapshot marker to the named label", async () => {
    useSessionStore.getState().setSessionId("bg-sess");

    useSessionStore.getState().setBackgroundTaskSessions(() => new Map([["bg-sess", []]]));
    historyWith(["build the docs site"]);

    await loadSessionHistory("bg-sess");

    expect(useSessionStore.getState().activity?.label).toBe("Waiting for: build the docs site");
  });

  it("clears the marker and the status line when nothing is outstanding", async () => {
    useSessionStore.getState().setSessionId("bg-sess");
    useSessionStore.getState().setBackgroundTaskSessions(() => new Map([["bg-sess", ["stale"]]]));
    historyWith([]);

    await loadSessionHistory("bg-sess");

    const state = useSessionStore.getState();
    expect(state.isLoading).toBe(false);
    expect(state.activity).toBeUndefined();
    expect(state.backgroundTaskSessions.has("bg-sess")).toBe(false);
  });

  it("leaves other sessions' markers alone", async () => {
    useSessionStore.getState().setSessionId("bg-sess");
    useSessionStore.getState().setBackgroundTaskSessions(() => new Map([["other-sess", ["theirs"]]]));
    historyWith([]);

    await loadSessionHistory("bg-sess");

    expect(useSessionStore.getState().backgroundTaskSessions.get("other-sess")).toEqual(["theirs"]);
  });

  it("a running turn still wins — the turn owns the status line", async () => {
    useSessionStore.getState().setSessionId("bg-sess");
    historyWith(["npm test"], true);

    await loadSessionHistory("bg-sess");

    const state = useSessionStore.getState();
    expect(state.isLoading).toBe(true);

    expect(state.activity).toBeUndefined();
    expect(state.backgroundTaskSessions.get("bg-sess")).toEqual(["npm test"]);
  });
});

describe("loadSessionHistory — a superseded load must not clobber the transcript", () => {
  let resolvers: ((value: unknown) => void)[];

  const historyPayload = (texts: string[]) => historyResponse({
    messages: texts.map((text) => ({ role: "assistant", text, inProgress: true })),
    agentRunning: true,
  });

  beforeEach(() => {
    useUiStore.getState().reset();
    useSessionStore.getState().reset();
    useGitStore.getState().reset();
    useFileStore.getState().reset();
    useSessionStore.getState().setSessionId("s1");
    resolvers = [];
    globalThis.fetch = vi.fn((url: string) => {
      if (url.includes("/history")) {
        return new Promise((resolve) => resolvers.push(resolve));
      }
      return Promise.resolve({ ok: false, status: 404 });
    }) as unknown as typeof fetch;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("ignores the older response when two loads for the same session overlap", async () => {

    const first = loadSessionHistory("s1");

    const second = loadSessionHistory("s1");
    await vi.waitFor(() => expect(resolvers.length).toBe(2));

    resolvers[1](historyPayload(["GROUP-ONE", "GROUP-TWO"]));
    await second;
    expect(useSessionStore.getState().messages.map((m) => m.text))
      .toEqual(["GROUP-ONE", "GROUP-TWO"]);

    resolvers[0](historyPayload(["GROUP-ONE"]));
    await first;
    expect(useSessionStore.getState().messages.map((m) => m.text))
      .toEqual(["GROUP-ONE", "GROUP-TWO"]);
  });

  it("does not let a superseded load flip historyLoaded mid-reconnect", async () => {
    const first = loadSessionHistory("s1");
    await vi.waitFor(() => expect(resolvers.length).toBe(1));

    useSessionStore.getState().setHistoryLoaded(false);
    const second = loadSessionHistory("s1");
    await vi.waitFor(() => expect(resolvers.length).toBe(2));

    resolvers[0](historyPayload(["GROUP-ONE"]));
    await first;
    expect(useSessionStore.getState().historyLoaded).toBe(false);

    resolvers[1](historyPayload(["GROUP-ONE", "GROUP-TWO"]));
    await second;
    expect(useSessionStore.getState().historyLoaded).toBe(true);
  });
});

describe("loadSessionHistory — a superseded load is cancelled, not just discarded", () => {
  let calls: { url: string; signal: AbortSignal; resolve: (v: unknown) => void }[];

  const historyPayload = (texts: string[]) => historyResponse({
    messages: texts.map((text) => ({ role: "assistant", text })),
  });

  beforeEach(() => {
    useUiStore.getState().reset();
    useSessionStore.getState().reset();
    useGitStore.getState().reset();
    useFileStore.getState().reset();
    useSessionStore.getState().setSessionId("s1");
    calls = [];
    globalThis.fetch = vi.fn((url: string, init?: RequestInit) => {
      if (!url.includes("/history")) return Promise.resolve({ ok: false, status: 404 });
      const signal = init!.signal!;
      return new Promise((resolve, reject) => {
        calls.push({ url, signal, resolve });

        signal.addEventListener("abort", () => {
          reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
        });
      });
    }) as unknown as typeof fetch;
  });

  afterEach(() => { vi.restoreAllMocks(); });

  it("aborts the in-flight request when a second load is issued", async () => {
    const first = loadSessionHistory("s1");
    await vi.waitFor(() => expect(calls.length).toBe(1));
    expect(calls[0].signal.aborted).toBe(false);

    const second = loadSessionHistory("s1");
    await vi.waitFor(() => expect(calls.length).toBe(2));

    // The older request is cancelled — its body is never downloaded or parsed.
    expect(calls[0].signal.aborted).toBe(true);
    expect(calls[1].signal.aborted).toBe(false);

    await expect(first).resolves.toBeUndefined();

    calls[1].resolve(historyPayload(["GROUP-ONE", "GROUP-TWO"]));
    await second;
    expect(useSessionStore.getState().messages.map((m) => m.text))
      .toEqual(["GROUP-ONE", "GROUP-TWO"]);
  });

  it("does not abort a load that already settled", async () => {
    const first = loadSessionHistory("s1");
    await vi.waitFor(() => expect(calls.length).toBe(1));
    calls[0].resolve(historyPayload(["ONE"]));
    await first;

    const second = loadSessionHistory("s1");
    await vi.waitFor(() => expect(calls.length).toBe(2));
    expect(calls[1].signal.aborted).toBe(false);
    calls[1].resolve(historyPayload(["ONE", "TWO"]));
    await second;
    expect(useSessionStore.getState().messages.map((m) => m.text)).toEqual(["ONE", "TWO"]);
  });

  it("propagates a genuine network failure", async () => {
    globalThis.fetch = vi.fn(() => Promise.reject(new Error("offline"))) as unknown as typeof fetch;
    await expect(loadSessionHistory("s1")).rejects.toThrow("offline");
  });
});

describe("loadSessionHistory — revalidates instead of re-downloading", () => {
  let server: HistoryServer;

  beforeEach(() => {
    useUiStore.getState().reset();
    useSessionStore.getState().reset();
    useGitStore.getState().reset();
    useFileStore.getState().reset();
    __resetHistoryCache();
    server = installHistoryServer('"v1"', historyBody({ messages: [{ role: "assistant", text: "ONE" }] }));
  });

  afterEach(() => { vi.restoreAllMocks(); __resetHistoryCache(); });

  it("sends no validator on the first load and caches what comes back", async () => {
    useSessionStore.getState().setSessionId("s1");
    await loadSessionHistory("s1");
    expect(server.requests[0].headers["If-None-Match"]).toBeUndefined();
    expect(useSessionStore.getState().messages.map((m) => m.text)).toEqual(["ONE"]);
  });

  it("revalidates on the next load and applies the cached transcript on a 304", async () => {
    useSessionStore.getState().setSessionId("s1");
    await loadSessionHistory("s1");
    useSessionStore.getState().setMessages([]);

    await loadSessionHistory("s1");
    expect(server.requests[1].headers["If-None-Match"]).toBe('"v1"');

    expect(useSessionStore.getState().messages.map((m) => m.text)).toEqual(["ONE"]);
  });

  it("takes the new body when the server's tag moved", async () => {
    useSessionStore.getState().setSessionId("s1");
    await loadSessionHistory("s1");

    server.etag = '"v2"';
    server.body = historyBody({ messages: [{ role: "assistant", text: "ONE" }, { role: "assistant", text: "TWO" }] });
    await loadSessionHistory("s1");
    expect(useSessionStore.getState().messages.map((m) => m.text)).toEqual(["ONE", "TWO"]);

    await loadSessionHistory("s1");
    expect(server.requests[2].headers["If-None-Match"]).toBe('"v2"');
    expect(useSessionStore.getState().messages.map((m) => m.text)).toEqual(["ONE", "TWO"]);
  });

  it("bypasses the browser's own HTTP cache so the 304 is visible to us", async () => {
    useSessionStore.getState().setSessionId("s1");
    await loadSessionHistory("s1");

    expect(server.requests[0].cache).toBe("no-store");
  });

  it("keeps the cache bounded", async () => {
    for (let i = 0; i < 9; i++) {
      useSessionStore.getState().setSessionId(`s${i}`);
      await loadSessionHistory(`s${i}`);
    }

    useSessionStore.getState().setSessionId("s0");
    await loadSessionHistory("s0");
    expect(server.requests[server.requests.length - 1].headers["If-None-Match"]).toBeUndefined();

    useSessionStore.getState().setSessionId("s8");
    await loadSessionHistory("s8");
    expect(server.requests[server.requests.length - 1].headers["If-None-Match"]).toBe('"v1"');
  });

  it("does not evict the session the user keeps coming back to", async () => {

    useSessionStore.getState().setSessionId("favourite");
    await loadSessionHistory("favourite");

    for (let i = 0; i < 5; i++) {
      useSessionStore.getState().setSessionId(`other${i}`);
      await loadSessionHistory(`other${i}`);

      useSessionStore.getState().setSessionId("favourite");
      await loadSessionHistory("favourite");
    }

    expect(server.requests[server.requests.length - 1].headers["If-None-Match"]).toBe('"v1"');
  });
});

function issueWriteCard(cardId: string, undoState: IssueWriteCard["undoState"]): IssueWriteCard {
  return {
    cardId,
    tracker: "github",
    issueId: "42",
    identifier: "octocat/hello#42",
    title: "Bug",
    verb: "comment",
    summary: "commented on octocat/hello#42",
    attribution: "user",
    undo: { kind: "comment", commentId: "c-9" },
    undoState,
    createdAt: "2026-06-05T00:00:00.000Z",
  };
}

// These tests assert identity, not render counts: the memoized transcript rows compare message
// objects (planning#467).
describe("loadSessionHistory — a validated 304 re-installs the same rows, not copies of them", () => {
  let server: HistoryServer;

  beforeEach(() => {
    useUiStore.getState().reset();
    useSessionStore.getState().reset();
    useGitStore.getState().reset();
    useFileStore.getState().reset();
    usePermissionStore.getState().reset();
    useBugReportStore.getState().reset();
    useEgressPromptStore.getState().reset();
    useIssueWriteStore.getState().reset();
    __resetHistoryCache();
    server = installHistoryServer('"v1"', historyBody({
      messages: [{ role: "assistant", text: "ONE" }, { role: "assistant", text: "TWO" }],
    }));
  });

  afterEach(() => { vi.restoreAllMocks(); __resetHistoryCache(); });

  it("hands the store the identical array, so no subscriber re-renders", async () => {
    useSessionStore.getState().setSessionId("s1");
    await loadSessionHistory("s1");
    const first = useSessionStore.getState().messages;

    await loadSessionHistory("s1");

    expect(useSessionStore.getState().messages).toBe(first);
  });

  it("restores a cleared transcript from the same row objects", async () => {
    useSessionStore.getState().setSessionId("s1");
    await loadSessionHistory("s1");
    const rows = [...useSessionStore.getState().messages];

    useSessionStore.getState().setMessages([]);
    await loadSessionHistory("s1");

    const restored = useSessionStore.getState().messages;
    expect(restored.map((m) => m.text)).toEqual(["ONE", "TWO"]);
    expect(restored[0]).toBe(rows[0]);
    expect(restored[1]).toBe(rows[1]);
  });

  it("materializes fresh rows once the server's tag moves", async () => {
    useSessionStore.getState().setSessionId("s1");
    await loadSessionHistory("s1");
    const stale = useSessionStore.getState().messages[0];

    server.etag = '"v2"';
    server.body = historyBody({ messages: [{ role: "assistant", text: "EDITED" }] });
    await loadSessionHistory("s1");

    expect(useSessionStore.getState().messages[0]).not.toBe(stale);
    expect(useSessionStore.getState().messages.map((m) => m.text)).toEqual(["EDITED"]);
  });

  it("keeps each session's rows to itself", async () => {
    useSessionStore.getState().setSessionId("s1");
    await loadSessionHistory("s1");
    const s1Rows = useSessionStore.getState().messages;

    server.body = historyBody({ messages: [{ role: "assistant", text: "OTHER" }] });
    server.etag = '"s2"';
    useSessionStore.getState().setSessionId("s2");
    await loadSessionHistory("s2");
    expect(useSessionStore.getState().messages.map((m) => m.text)).toEqual(["OTHER"]);
    expect(useSessionStore.getState().messages[0]).not.toBe(s1Rows[0]);
  });

  it("still seeds ALL FOUR card stores on a 304, over replay-created drafts", async () => {

    server.etag = '"cards"';
    server.body = historyBody({
      messages: [{
        role: "assistant",
        text: "ONE",
        permissionPrompt: { requestId: "r1", phase: "approved", toolName: "bash" },
        bugReport: { cardId: "b1", phase: "filed", title: "t", body: "b", stage2Ran: true, producer: "session", issueNumber: 7 },
        egressPrompt: { cardId: "e1", phase: "approved", host: "example.com" },
        issueWrite: issueWriteCard("w1", "undone"),
      }],
    });
    useSessionStore.getState().setSessionId("s1");
    await loadSessionHistory("s1");
    expect(usePermissionStore.getState().cards.r1?.phase).toBe("approved");
    expect(useBugReportStore.getState().cards.b1?.phase).toBe("filed");
    expect(useEgressPromptStore.getState().cards.e1?.phase).toBe("approved");
    expect(useIssueWriteStore.getState().cards.w1?.undoState).toBe("undone");

    // Clear first: `upsertCard` never overwrites a card that is still in memory.
    usePermissionStore.getState().reset();
    useBugReportStore.getState().reset();
    useEgressPromptStore.getState().reset();
    useIssueWriteStore.getState().reset();
    usePermissionStore.getState().upsertCard({ requestId: "r1", toolName: "bash" });
    useBugReportStore.getState().upsertCard({ cardId: "b1", title: "t", body: "b", stage2Ran: true, producer: "session" });
    useEgressPromptStore.getState().upsertCard({ cardId: "e1", host: "example.com" });
    useIssueWriteStore.getState().upsertCard(issueWriteCard("w1", "available"));
    expect(usePermissionStore.getState().cards.r1?.phase).toBe("pending");
    expect(useBugReportStore.getState().cards.b1?.phase).toBe("draft");
    expect(useEgressPromptStore.getState().cards.e1?.phase).toBe("pending");
    expect(useIssueWriteStore.getState().cards.w1?.undoState).toBe("available");

    await loadSessionHistory("s1");
    expect(server.requests[1].headers["If-None-Match"]).toBe('"cards"');
    expect(usePermissionStore.getState().cards.r1?.phase).toBe("approved");
    expect(useBugReportStore.getState().cards.b1?.phase).toBe("filed");
    expect(useEgressPromptStore.getState().cards.e1?.phase).toBe("approved");
    expect(useIssueWriteStore.getState().cards.w1?.undoState).toBe("undone");
  });
});

describe("loadSessionHistory — the file tree is session-scoped", () => {
  let treeResolvers: Record<string, (v: unknown) => void>;

  const ok = (json: unknown) => ({ ok: true, status: 200, headers: new Headers(), json: () => Promise.resolve(json) });

  beforeEach(() => {
    useUiStore.getState().reset();
    useSessionStore.getState().reset();
    useGitStore.getState().reset();
    useFileStore.getState().reset();
    __resetHistoryCache();
    treeResolvers = {};
    globalThis.fetch = vi.fn((url: string) => {
      const id = /sessions\/([^/]+)\//.exec(url)?.[1] ?? "";
      if (url.endsWith("/files")) {
        return new Promise((resolve) => { treeResolvers[id] = resolve; });
      }
      return Promise.resolve(ok(historyBody({ messages: [{ role: "assistant", text: id }] })));
    }) as unknown as typeof fetch;
  });

  afterEach(() => { vi.restoreAllMocks(); __resetHistoryCache(); });

  it("drops a tree that arrives for a session the user has left", async () => {
    useSessionStore.getState().setSessionId("A");
    const loadA = loadSessionHistory("A");
    await vi.waitFor(() => expect(treeResolvers.A).toBeDefined());

    useSessionStore.getState().setSessionId("B");
    const loadB = loadSessionHistory("B");
    await vi.waitFor(() => expect(treeResolvers.B).toBeDefined());

    treeResolvers.B(ok({ tree: [{ name: "b.txt", path: "b.txt", type: "file" }] }));
    await loadB;
    expect(useFileStore.getState().tree.map((n) => n.name)).toEqual(["b.txt"]);

    // A's tree finally answers. It must not replace B's.
    treeResolvers.A(ok({ tree: [{ name: "a.txt", path: "a.txt", type: "file" }] }));
    await loadA;
    expect(useFileStore.getState().tree.map((n) => n.name)).toEqual(["b.txt"]);
  });

  it("applies the tree for the session that is still active", async () => {
    useSessionStore.getState().setSessionId("A");
    const loadA = loadSessionHistory("A");
    await vi.waitFor(() => expect(treeResolvers.A).toBeDefined());
    treeResolvers.A(ok({
      tree: [{ name: "a.txt", path: "a.txt", type: "file" }],
      persist: [{ name: "p.md", path: "/persist/p.md", type: "file" }],
    }));
    await loadA;
    expect(useFileStore.getState().tree.map((n) => n.name)).toEqual(["a.txt"]);
    expect(useFileStore.getState().persistTree.map((n) => n.path)).toEqual(["/persist/p.md"]);
  });

  it("does not lose the transcript when the tree request fails", async () => {
    globalThis.fetch = vi.fn((url: string) => {
      if (url.endsWith("/files")) return Promise.reject(new Error("tree down"));
      return Promise.resolve(ok(historyBody({ messages: [{ role: "assistant", text: "STILL HERE" }] })));
    }) as unknown as typeof fetch;

    useSessionStore.getState().setSessionId("A");
    await loadSessionHistory("A");
    expect(useSessionStore.getState().messages.map((m) => m.text)).toEqual(["STILL HERE"]);
  });
});

describe("loadSessionHistory — a question that waits through an inbox turn", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    __resetHistoryCache();
  });

  it("keeps the waiting card pinned after a reload (docs/337-waiting-card-stays-last req 3)", async () => {
    const messages = [
      { role: "user", text: "decide" },
      {
        role: "assistant",
        text: "",
        toolUse: [{
          type: "tool_use",
          id: "ask-1",
          name: "AskUserQuestion",
          input: { questions: [{ question: "Which?", header: "Q", options: [{ label: "A", description: "a" }], multiSelect: false }] },
        }],
      },
      { role: "user", text: "New messages from other sessions.", whileAnswerWaits: true },
      { role: "assistant", text: "A child reported; the question still waits." },
    ];
    const fetchSpy = vi.fn();
    stubHistory(fetchSpy, { messages, turnUsage: [] });
    globalThis.fetch = fetchSpy as unknown as typeof fetch;
    useSessionStore.getState().reset();
    useSessionStore.getState().setSessionId("sess-337");

    await loadSessionHistory("sess-337");

    const loaded = useSessionStore.getState().messages;
    expect(pendingAnswerElementIndex(buildVisualElements(loaded), loaded)).toBe(1);

    const { container } = render(createElement(MessageList, { messages: loaded, isLoading: false }));
    const content = container.querySelector("[data-chat-transcript]")!.lastElementChild!;
    expect(content.lastElementChild!.contains(screen.getByTestId("option-A"))).toBe(true);
    cleanup();
  });
});

describe("loadSessionHistory — preview status", () => {
  const status = (known: boolean) => ({ known, running: known, port: 3000, url: "/preview/s1", source: "detected", detectedPorts: [] });
  let answers: Record<string, unknown>[];
  let reads: number;

  beforeEach(() => {
    vi.useFakeTimers();
    __resetHistoryCache();
    usePreviewStore.getState().reset();
    useSessionStore.getState().reset();
    useSessionStore.getState().setSessionId("s1");
    reads = 0;
    globalThis.fetch = vi.fn(async (url: string) => {
      if (url.includes("/history")) return historyResponse({});
      if (!url.endsWith("/preview-status")) return { ok: false, status: 404 };
      reads += 1;
      return { ok: true, json: async () => answers.shift() };
    }) as unknown as typeof fetch;
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("applies a known status and does not read it again", async () => {
    answers = [status(true)];
    await loadSessionHistory("s1");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(usePreviewStore.getState().status).toMatchObject({ running: true, port: 3000, source: "detected" });
    expect(reads).toBe(1);
  });

  it("reads an unknown status once more after 3 seconds", async () => {
    answers = [status(false), status(true)];
    await loadSessionHistory("s1");
    expect(usePreviewStore.getState().status).toBeNull();
    await vi.advanceTimersByTimeAsync(2_999);
    expect(reads).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(usePreviewStore.getState().status).toMatchObject({ port: 3000 });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(reads).toBe(2);
  });

  it("does not read again for a session the user left", async () => {
    answers = [status(false), status(true)];
    await loadSessionHistory("s1");
    useSessionStore.getState().setSessionId("s2");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(reads).toBe(1);
  });
});
