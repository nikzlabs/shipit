import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { assertSessionCanDispatch, createRunnerRegistry } from "./runner-registry-factory.js";
import { ContainerSessionRunner, PLACEHOLDER_WORKER_URL } from "./container-session-runner.js";
import { SessionRunner } from "./session-runner.js";
import { createDepCacheDirHelper } from "./session-dir-factory.js";
import { ChatHistoryManager } from "./chat-history.js";
import { emitChatCard, emitNoticeInTurn, recordedCardsFromRows } from "./chat-card-persistence.js";
import { SessionManager } from "./sessions.js";
import { requeueUndeliveredSteers } from "./ws-handlers/agent-message-builder.js";
import { createTestDatabaseManager } from "./integration_tests/test-helpers.js";
import type { DatabaseManager } from "../shared/database.js";

describe("assertSessionCanDispatch", () => {
  it.each(["ops", "sandbox"] as const)(
    "allows %s sessions without consulting repository trust",
    (kind) => {
      const isTrusted = vi.fn(() => false);

      expect(() =>
        assertSessionCanDispatch(
          `${kind}-session`,
          { kind, remoteUrl: "https://github.com/owner/repo.git" },
          isTrusted,
        ),
      ).not.toThrow();
      expect(isTrusted).not.toHaveBeenCalled();
    },
  );

  it("still rejects an ordinary untrusted repository session", () => {
    expect(() =>
      assertSessionCanDispatch(
        "repo-session",
        { kind: undefined, remoteUrl: "https://github.com/owner/repo.git" },
        () => false,
      ),
    ).toThrow(expect.objectContaining({ code: "repository_untrusted" }));
  });
});

describe("createRunnerRegistry — /dep-cache wiring", () => {
  // The cross-session lock in shipit-docs/environment.md relies on one folder per repo.
  it("gives every session of a repo the same folder, another repo a different one, a sandbox none", () => {
    const remoteUrls: Record<string, string | undefined> = {
      a: "https://github.com/acme/app.git",
      b: "https://github.com/acme/app.git",
      other: "https://github.com/acme/other.git",
      sandbox: undefined,
    };
    const seen = new Map<string, string | undefined>();
    const registry = createRunnerRegistry({
      effectiveRunnerFactory: (opts) => {
        seen.set(opts.sessionId, opts.depCacheDir);
        return new SessionRunner(opts);
      },
      sessionManager: {
        get: (id: string) => ({ remoteUrl: remoteUrls[id] }),
        getPrStatus: () => undefined,
      } as never,
      repoStore: { isTrusted: () => true } as never,
      createGitManager: (() => ({})) as never,
      githubAuthManager: { authenticated: false } as never,
      agentFactory: undefined,
      chatHistoryManager: {} as never,
      autoPushScheduler: {
        schedule: () => {}, cancel: () => {}, cancelAll: () => {}, pending: () => false,
      },
      sseBroadcast: () => {},
      enforceIdleContainerLimit: () => {},
      getDepCacheDir: createDepCacheDirHelper("/state"),
      serviceManagers: new Map(),
      composeStopPromises: new Map(),
      composeWarnings: new Map(),
      composeNotConfigured: new Set(),
      containerManager: null,
      serviceEnvDir: "/tmp/service-env",
      runtimeMode: "local",
      broadcastLog: () => {},
      usageManager: {} as never,
    });
    for (const id of Object.keys(remoteUrls)) {
      registry.getOrCreate(id, `/tmp/${id}`, "claude").dispose({ force: true });
    }

    expect(seen.get("a")).toMatch(/^\/state\/dep-cache\/[^/]+$/);
    expect(seen.get("b")).toBe(seen.get("a"));
    expect(seen.get("other")).not.toBe(seen.get("a"));
    expect(seen.get("sandbox")).toBeUndefined();
  });
});

describe("createRunnerRegistry — docs/288 merge-hold seeding", () => {
  function makeRegistry(isAgentMergeInFlight?: (sessionId: string) => boolean) {
    return createRunnerRegistry({
      effectiveRunnerFactory: undefined,
      sessionManager: { get: () => undefined, getPrStatus: () => undefined } as never,
      repoStore: { isTrusted: () => true } as never,
      createGitManager: (() => ({})) as never,
      githubAuthManager: { authenticated: false } as never,
      agentFactory: undefined,
      chatHistoryManager: {} as never,
      autoPushScheduler: {
        schedule: () => {}, cancel: () => {}, cancelAll: () => {}, pending: () => false,
      },
      sseBroadcast: () => {},
      enforceIdleContainerLimit: () => {},
      getDepCacheDir: () => "",
      serviceManagers: new Map(),
      composeStopPromises: new Map(),
      composeWarnings: new Map(),
      composeNotConfigured: new Set(),
      containerManager: null,
      serviceEnvDir: "/tmp/service-env",
      runtimeMode: "local",
      broadcastLog: () => {},
      usageManager: {} as never,
      ...(isAgentMergeInFlight ? { isAgentMergeInFlight } : {}),
    });
  }

  it("creates a runner already held when its session's merge is in flight", () => {
    const registry = makeRegistry((sessionId) => sessionId === "merging-session");
    const runner = registry.getOrCreate("merging-session", "/tmp/s1", "claude");
    expect(runner.mergeHold).toBe(true);
    runner.dispose({ force: true });
  });

  it("also leases the seeded runner against reclamation", () => {
    const registry = makeRegistry(() => true);
    const runner = registry.getOrCreate("merging-session", "/tmp/s1", "claude");
    expect(runner.postTurnWorkInFlight).toBe(true);
    expect(runner.agentBusy).toBe(true);
    runner.dispose({ force: true });
  });

  it("creates an ordinary runner unheld", () => {
    const registry = makeRegistry((sessionId) => sessionId === "merging-session");
    const runner = registry.getOrCreate("other-session", "/tmp/s2", "claude");
    expect(runner.mergeHold).toBe(false);
    expect(runner.postTurnWorkInFlight).toBe(false);
    runner.dispose({ force: true });
  });

  it("creates an unheld runner when no merge executor is wired at all", () => {
    const runner = makeRegistry().getOrCreate("s1", "/tmp/s1", "claude");
    expect(runner.mergeHold).toBe(false);
    runner.dispose({ force: true });
  });
});

describe("createRunnerRegistry — background-work marker wiring", () => {
  function makeRegistry() {
    const sseBroadcast = vi.fn();
    const registry = createRunnerRegistry({
      effectiveRunnerFactory: undefined,
      sessionManager: { get: () => undefined, getPrStatus: () => undefined } as never,
      repoStore: { isTrusted: () => true } as never,
      createGitManager: (() => ({})) as never,
      githubAuthManager: { authenticated: false } as never,
      agentFactory: undefined,
      chatHistoryManager: {} as never,
      autoPushScheduler: {
        schedule: () => {}, cancel: () => {}, cancelAll: () => {}, pending: () => false,
      },
      sseBroadcast,
      enforceIdleContainerLimit: () => {},
      getDepCacheDir: () => "",
      serviceManagers: new Map(),
      composeStopPromises: new Map(),
      composeWarnings: new Map(),
      composeNotConfigured: new Set(),
      containerManager: null,
      serviceEnvDir: "/tmp/service-env",
      runtimeMode: "local",
      broadcastLog: () => {},
      usageManager: {} as never,
    });
    const runner = registry.getOrCreate("s1", "/tmp/s1", "claude");
    const attention = () =>
      sseBroadcast.mock.calls
        .filter(([event]) => event === "session_attention")
        .map(([, payload]) => payload);
    return { runner, attention };
  }

  it("broadcasts the union when a background task appears and when it drains", () => {
    const { runner, attention } = makeRegistry();
    runner.isStreamingActive = true;

    runner.setBackgroundTasks([{ id: "bg-1", description: "npm test" }]);
    expect(attention().at(-1)).toEqual({ sessionId: "s1", backgroundTasks: ["npm test"] });

    runner.setBackgroundTasks([]);
    expect(attention().at(-1)).toEqual({ sessionId: "s1", backgroundTasks: [] });

    runner.dispose({ force: true });
  });

  it("broadcasts the drain on a bare clearBackgroundTasks", () => {
    const { runner, attention } = makeRegistry();
    runner.isStreamingActive = true;
    runner.setBackgroundTasks([{ id: "bg-1", description: "npm test" }]);

    runner.clearBackgroundTasks();

    expect(attention().at(-1)).toEqual({ sessionId: "s1", backgroundTasks: [] });
    runner.dispose({ force: true });
  });

  it("broadcasts the drain when the runner is disposed", () => {
    const { runner, attention } = makeRegistry();
    runner.isStreamingActive = true;
    runner.setBackgroundTasks([{ id: "bg-1", description: "npm test" }]);

    runner.dispose({ force: true });

    expect(attention().at(-1)).toEqual({ sessionId: "s1", backgroundTasks: [] });
  });
});

describe("createRunnerRegistry — a runner with a new container keeps the old turn's rows (docs/240)", () => {
  function runnerFor(workerUrl: string) {
    const finalizeInheritedInProgress = vi.fn();
    const registry = createRunnerRegistry({
      effectiveRunnerFactory: (o) => new ContainerSessionRunner({
        sessionId: o.sessionId, sessionDir: o.sessionDir, defaultAgentId: o.defaultAgentId, workerUrl,
      }),
      sessionManager: { get: () => undefined, getPrStatus: () => undefined } as never,
      repoStore: { isTrusted: () => true } as never,
      createGitManager: (() => ({})) as never,
      githubAuthManager: { authenticated: false } as never,
      agentFactory: undefined,
      chatHistoryManager: {
        finalizeInheritedInProgress, finalizeInProgress: () => {},
      } as never,
      autoPushScheduler: {
        schedule: () => {}, cancel: () => {}, cancelAll: () => {}, pending: () => false,
      },
      sseBroadcast: () => {},
      enforceIdleContainerLimit: () => {},
      getDepCacheDir: () => "",
      serviceManagers: new Map(),
      composeStopPromises: new Map(),
      composeWarnings: new Map(),
      composeNotConfigured: new Set(),
      containerManager: null,
      serviceEnvDir: "/tmp/service-env",
      runtimeMode: "containerized",
      broadcastLog: () => {},
      usageManager: {} as never,
    });
    return { runner: registry.getOrCreate("s1", "/tmp/s1", "claude"), finalizeInheritedInProgress };
  }

  it("finalizes the session's inherited in-progress rows before its first turn", () => {
    const { runner, finalizeInheritedInProgress } = runnerFor(PLACEHOLDER_WORKER_URL);
    expect(finalizeInheritedInProgress).toHaveBeenCalledWith("s1");
    runner.dispose({ force: true });
  });

  it("leaves them to the worker's answer when it reconnects to a running container", () => {
    const { runner, finalizeInheritedInProgress } = runnerFor("http://127.0.0.1:1");
    expect(finalizeInheritedInProgress).not.toHaveBeenCalled();
    runner.dispose({ force: true });
  });
});

describe("createRunnerRegistry — a turn abandoned by its worker denies its permission cards (docs/193)", () => {
  function makeRegistry(chatHistoryManager: Record<string, unknown>) {
    const sseBroadcast = vi.fn();
    const registry = createRunnerRegistry({
      effectiveRunnerFactory: undefined,
      sessionManager: { get: () => undefined, getPrStatus: () => undefined } as never,
      repoStore: { isTrusted: () => true } as never,
      createGitManager: (() => ({})) as never,
      githubAuthManager: { authenticated: false } as never,
      agentFactory: undefined,
      chatHistoryManager: chatHistoryManager as never,
      autoPushScheduler: {
        schedule: () => {}, cancel: () => {}, cancelAll: () => {}, pending: () => false,
      },
      sseBroadcast,
      enforceIdleContainerLimit: () => {},
      getDepCacheDir: () => "",
      serviceManagers: new Map(),
      composeStopPromises: new Map(),
      composeWarnings: new Map(),
      composeNotConfigured: new Set(),
      containerManager: null,
      serviceEnvDir: "/tmp/service-env",
      runtimeMode: "local",
      broadcastLog: () => {},
      usageManager: {} as never,
    });
    return { runner: registry.getOrCreate("s1", "/tmp/s1", "claude"), sseBroadcast };
  }

  it("denies each card still awaiting an answer, keeps its rows past the next turn, and clears attention", () => {
    const updatePermissionCard = vi.fn();
    const finalizeInProgress = vi.fn();
    const { runner, sseBroadcast } = makeRegistry({ updatePermissionCard, finalizeInProgress, hasInProgress: () => true });
    runner.awaitingPermissionIds.add("perm_1");

    runner.emit("turn_abandoning");

    expect(updatePermissionCard).toHaveBeenCalledWith("s1", "perm_1", { phase: "denied" });
    expect(finalizeInProgress).toHaveBeenCalledWith("s1");
    expect(sseBroadcast).toHaveBeenCalledWith("session_attention", { sessionId: "s1", awaitingPermission: false });
    expect(runner.awaitingPermissionIds.size).toBe(0);
    runner.dispose({ force: true });
  });

  it("does not throw into the runner when the card write fails", () => {
    const { runner } = makeRegistry({
      updatePermissionCard: () => { throw new Error("database is locked"); },
      finalizeInProgress: vi.fn(),
    });
    runner.awaitingPermissionIds.add("perm_1");
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});

    expect(() => runner.emit("turn_abandoning")).not.toThrow();
    logged.mockRestore();
    runner.dispose({ force: true });
  });
});

describe("createRunnerRegistry — a forced disposal keeps the turn it cuts off", () => {
  const bg = { type: "tool_use" as const, id: "bg", name: "Agent", input: {} };
  let db: DatabaseManager;
  let history: ChatHistoryManager;

  beforeEach(() => {
    db = createTestDatabaseManager();
    new SessionManager(db).track("s1", "Session", "/tmp/s1");
    history = new ChatHistoryManager(db);
    history.append("s1", { role: "user", text: "question" });
  });
  afterEach(() => { db.close(); });

  function containerRunner() {
    const registry = createRunnerRegistry({
      effectiveRunnerFactory: (o) => new ContainerSessionRunner({
        sessionId: o.sessionId, sessionDir: o.sessionDir, defaultAgentId: o.defaultAgentId, workerUrl: "http://127.0.0.1:1",
      }),
      sessionManager: { get: () => undefined, getPrStatus: () => undefined } as never,
      repoStore: { isTrusted: () => true } as never,
      createGitManager: (() => ({})) as never,
      githubAuthManager: { authenticated: false } as never,
      agentFactory: undefined,
      chatHistoryManager: history,
      autoPushScheduler: {
        schedule: () => {}, cancel: () => {}, cancelAll: () => {}, pending: () => false,
      },
      sseBroadcast: () => {},
      enforceIdleContainerLimit: () => {},
      getDepCacheDir: () => "",
      serviceManagers: new Map(),
      composeStopPromises: new Map(),
      composeWarnings: new Map(),
      composeNotConfigured: new Set(),
      containerManager: null,
      serviceEnvDir: "/tmp/service-env",
      runtimeMode: "local",
      broadcastLog: () => {},
      usageManager: {} as never,
    });
    return registry.getOrCreate("s1", "/tmp/s1", "claude");
  }

  const rowsAfterNextTurn = () => {
    history.replaceInProgress("s1", []);
    return history.load("s1");
  };

  it("saves the turn's unsaved text and denies its waiting card", () => {
    const runner = containerRunner();
    runner.running = true;
    runner.chatMessageGroups = [{ text: "answer so far", toolUse: [] }];
    emitChatCard(
      runner,
      { type: "permission_resolved", sessionId: "s1", requestId: "perm_1", phase: "denied" },
      { role: "assistant", text: "", permissionPrompt: { requestId: "perm_1", phase: "pending" } as never },
      { chatHistoryManager: history, sessionId: "s1" },
    );
    runner.awaitingPermissionIds.add("perm_1");
    runner.chatMessageGroups = [...runner.chatMessageGroups, { text: "last words", toolUse: [] }];

    runner.dispose({ force: true });

    const rows = rowsAfterNextTurn();
    expect(rows.map((m) => m.text)).toEqual(["question", "answer so far", "", "last words"]);
    expect(rows[2]!.permissionPrompt?.phase).toBe("denied");
  });

  // An adopted turn starts with its saved cards; the rest arrives with the replay.
  it.each([
    ["nothing", []],
    ["a tool call without its result", [{ text: "before", toolUse: [{ type: "tool_use", id: "t1", name: "Bash", input: {} }] }]],
  ])("keeps the rows an earlier process saved when the runner has replayed %s", (_label, replayed) => {
    const earlier = new ChatHistoryManager(db);
    earlier.replaceInProgress("s1", [
      {
        role: "assistant", text: "before", inProgress: true,
        toolUse: [{ type: "tool_use", id: "t1", name: "Bash", input: {} }],
        toolResults: [{ toolUseId: "t1", content: "the result" }],
      },
      { role: "user", text: "a steer", inProgress: true },
    ]);
    const runner = containerRunner();
    runner.running = true;
    runner.unreplayedRows = history.loadInProgress("s1");
    runner.chatMessageGroups = replayed as never;

    runner.dispose({ force: true });

    const rows = rowsAfterNextTurn();
    expect(rows.map((m) => m.text)).toEqual(["question", "before", "a steer"]);
    expect(rows[1]!.toolResults).toHaveLength(1);
  });

  it("keeps the rows an earlier process saved when the turn started before the worker was read", () => {
    new ChatHistoryManager(db).replaceInProgress("s1", [{ role: "assistant", text: "before", inProgress: true }]);
    const runner = containerRunner();
    runner.running = true;

    runner.dispose({ force: true });

    expect(rowsAfterNextTurn().map((m) => m.text)).toEqual(["question", "before"]);
  });

  it("saves what the replay added to the last saved row, and keeps a row that it holds less of", () => {
    const toolUse = [{ type: "tool_use" as const, id: "t1", name: "Bash", input: {} }];
    new ChatHistoryManager(db).replaceInProgress("s1", [
      { role: "assistant", text: "step", toolUse, inProgress: true },
      { role: "assistant", text: "a longer text", inProgress: true },
    ]);
    const runner = containerRunner();
    runner.running = true;
    runner.unreplayedRows = history.loadInProgress("s1");
    runner.chatMessageGroups = [
      { text: "step", toolUse, toolResults: [{ toolUseId: "t1", content: "the result" }] },
      { text: "a lon", toolUse: [] },
    ];

    runner.dispose({ force: true });

    const rows = rowsAfterNextTurn();
    expect(rows.map((m) => m.text)).toEqual(["question", "step", "a longer text"]);
    expect(rows[1]!.toolResults).toHaveLength(1);
  });

  it.each([
    ["the saved rows are those of an earlier turn", { text: "old" }, { text: "a new and longer answer" }],
    [
      "a report has replaced the launch result that the replay brings",
      { text: "", toolUse: [bg], toolResults: [{ toolUseId: "bg", content: "report" }] },
      { text: "", toolUse: [bg], toolResults: [{ toolUseId: "bg", content: "launched in the background" }] },
    ],
  ])("keeps a saved row when %s", (_label, saved, replayed) => {
    new ChatHistoryManager(db).replaceInProgress("s1", [{ role: "assistant", ...saved, inProgress: true }]);
    const before = history.load("s1").at(-1)!;
    const runner = containerRunner();
    runner.running = true;
    runner.unreplayedRows = history.loadInProgress("s1");
    runner.chatMessageGroups = [{ toolUse: [], ...replayed }];

    runner.dispose({ force: true });

    expect(rowsAfterNextTurn().at(-1)).toMatchObject({ text: before.text, ...("toolResults" in saved ? { toolResults: saved.toolResults } : {}) });
  });

  it("saves what the replay brought beyond the saved rows", () => {
    new ChatHistoryManager(db).replaceInProgress("s1", [{ role: "assistant", text: "before", inProgress: true }]);
    const runner = containerRunner();
    runner.running = true;
    runner.unreplayedRows = history.loadInProgress("s1");
    runner.chatMessageGroups = [{ text: "before", toolUse: [] }, { text: "recovered", toolUse: [] }];

    runner.dispose({ force: true });

    expect(rowsAfterNextTurn().map((m) => m.text)).toEqual(["question", "before", "recovered"]);
  });

  it.each([
    ["the text it holds", [{ text: "so far", toolUse: [] }], ["question", "so far"]],
    ["an earlier process's rows when it holds nothing", [], ["question", "before"]],
  ])("keeps %s of a turn that the worker abandoned", (_label, groups, expected) => {
    if (groups.length === 0) {
      new ChatHistoryManager(db).replaceInProgress("s1", [{ role: "assistant", text: "before", inProgress: true }]);
    }
    const runner = containerRunner();
    runner.running = true;
    runner.chatMessageGroups = groups;

    runner.emit("turn_abandoning");

    expect(rowsAfterNextTurn().map((m) => m.text)).toEqual(expected);
    runner.dispose({ force: true });
  });

  it("saves a card and a message that came before the replay did, behind the saved rows", () => {
    new ChatHistoryManager(db).replaceInProgress("s1", [
      { role: "assistant", text: "before", inProgress: true },
      { role: "assistant", text: "a notice", notice: true, inProgress: true },
    ]);
    const runner = containerRunner();
    runner.running = true;
    runner.unreplayedRows = history.loadInProgress("s1");
    runner.recordedCards = recordedCardsFromRows(runner.unreplayedRows);
    runner.steeredMessages = [{ text: "a steer", afterGroupIndex: 0 } as never];
    emitNoticeInTurn(runner, "s1", "a later notice", history);
    expect(history.load("s1").map((m) => m.text)).toEqual(["question", "before", "a notice", "a steer", "a later notice"]);

    runner.dispose({ force: true });

    expect(rowsAfterNextTurn().map((m) => m.text)).toEqual(["question", "before", "a notice", "a steer", "a later notice"]);
  });

  it("saves a steer the agent never read once, and leaves none for a late error to queue", () => {
    const runner = containerRunner();
    runner.running = true;
    const steer = { assembledPrompt: "x", afterGroupIndex: 0 };
    runner.steeredMessages = [{ ...steer, text: "read", delivered: true }, { ...steer, text: "unread" }] as never;

    runner.dispose({ force: true });

    expect(requeueUndeliveredSteers(runner, () => {})).toBe(0);
    expect(rowsAfterNextTurn().map((m) => m.text)).toEqual(["question", "read", "unread"]);
  });

  it("does not repeat a finished turn that the idle runner still holds", () => {
    history.append("s1", { role: "assistant", text: "finished" });
    const runner = containerRunner();
    runner.chatMessageGroups = [{ text: "finished", toolUse: [] }];

    runner.dispose({ force: true });

    expect(rowsAfterNextTurn().map((m) => m.text)).toEqual(["question", "finished"]);
  });

  it("leaves the rows in progress when a restart keeps the agent, so the next process adopts them", () => {
    history.append("s1", { role: "assistant", text: "still running", inProgress: true });
    const runner = containerRunner();
    runner.running = true;

    runner.dispose({ force: true, preserveAgent: true });

    expect(history.hasInProgress("s1")).toBe(true);
  });
});
