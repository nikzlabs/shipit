import { describe, it, expect, vi } from "vitest";
import { EventEmitter } from "node:events";
import {
  queuedMessageToDispatchOptions,
  releaseQueuedTurn,
  startQueuedMessage,
  takeRunnableQueuedTurn,
  withdrawWaitingTurns,
} from "./queue-drain.js";
import { isFromShipIt } from "./prepared-dispatch.js";
import { toQueuedMessage } from "./session-runner.js";
import type { AgentDispatchOptions, AnswerHoldStore, QueuedMessage, SessionRunnerInterface } from "./session-runner.js";
import { testDispatch } from "./integration_tests/dispatch-test-helpers.js";
import { TURN_COMPLETED } from "./turn-settlement.js";
import { nextSendOrder } from "./queue-identity.js";
import { returnQueueOnStop, returnedMessages } from "./queue-return.js";

function fakeRunner(opts: { canRunDispatchedTurn?: boolean } = {}) {
  const ran: AgentDispatchOptions[] = [];
  const events = new EventEmitter();
  const runner = Object.assign(events, {
    sessionId: "s1",
    canRunDispatchedTurn: opts.canRunDispatchedTurn ?? true,
    runDispatchedTurn: async (o: AgentDispatchOptions) => { ran.push(o); },
  }) as unknown as SessionRunnerInterface;
  return { runner, ran, events };
}

describe("queue drain routing (planning#257)", () => {
  it("routes a dispatched entry back through runDispatchedTurn — never the interactive re-entry", async () => {
    const { runner, ran } = fakeRunner();
    const runInteractive = vi.fn(async () => {});
    const onTurnComplete = vi.fn();
    const next: QueuedMessage = {
      text: "child PR merged",
      execution: "dispatched",
      activity: "Resuming after child PR merged…",
      automatic: true,
      onTurnComplete,
      deliveryId: "watch-1:1",
    };

    await startQueuedMessage(runner, next, runInteractive);

    expect(runInteractive).not.toHaveBeenCalled();
    expect(ran).toHaveLength(1);
    expect(ran[0]).toMatchObject({
      text: "child PR merged",
      activity: "Resuming after child PR merged…",
      automatic: true,
    });
    ran[0]!.onTurnComplete?.(TURN_COMPLETED);
    expect(onTurnComplete).toHaveBeenCalledWith(TURN_COMPLETED);
  });

  // docs/329-user-steers-every-turn — a turn that a drain starts has no `dispatch` to watch the runner for it.
  it("tells the sender of a drained turn when the runner is disposed under it, once", async () => {
    const { runner, ran, events } = fakeRunner();
    const onTurnComplete = vi.fn();
    await startQueuedMessage(
      runner,
      { text: "continue after the restart", execution: "dispatched", onTurnComplete },
      vi.fn(async () => {}),
    );

    events.emit("disposed");
    ran[0]!.onTurnComplete?.(TURN_COMPLETED);

    expect(onTurnComplete).toHaveBeenCalledTimes(1);
    expect(onTurnComplete.mock.calls[0]![0]).toMatchObject({ status: "dropped" });
    expect(events.listenerCount("disposed")).toBe(0);
  });

  // planning#695 — the drain's own catch only logged, so the sender of a drained turn whose
  // setup threw never heard of it.
  describe("a drained turn whose setup throws", () => {
    function failingRunner(requeueFirst: boolean) {
      const events = new EventEmitter();
      const forgetHeldTurn = vi.fn();
      const messageQueue: QueuedMessage[] = [];
      const runner = Object.assign(events, {
        sessionId: "s1",
        canRunDispatchedTurn: true,
        messageQueue,
        answerHoldStore: { forgetHeldTurn } as unknown as AnswerHoldStore,
        runDispatchedTurn: (o: AgentDispatchOptions) => {
          if (requeueFirst) messageQueue.unshift({ ...toQueuedMessage(o as never), compactContext: false });
          return Promise.reject(new Error("the branch reset failed"));
        },
      }) as unknown as SessionRunnerInterface;
      return { runner, forgetHeldTurn, messageQueue };
    }

    it("tells its sender that it failed to start, once", async () => {
      const { runner, forgetHeldTurn } = failingRunner(false);
      const onTurnComplete = vi.fn();

      await expect(startQueuedMessage(
        runner,
        { text: "a wake", execution: "dispatched", heldId: 4, onTurnComplete },
        vi.fn(async () => {}),
      )).rejects.toThrow("the branch reset failed");
      (runner as unknown as EventEmitter).emit("disposed");

      expect(onTurnComplete).toHaveBeenCalledTimes(1);
      expect(onTurnComplete.mock.calls[0]![0]).toEqual({
        status: "errored",
        errored: true,
        detail: "dispatched turn failed to start: the branch reset failed",
      });
      expect(forgetHeldTurn).toHaveBeenCalledWith(4);
    });

    it("leaves one that a failed compaction put back in the queue to settle when it runs", async () => {
      const { runner, messageQueue } = failingRunner(true);
      const onTurnComplete = vi.fn();

      await expect(startQueuedMessage(
        runner,
        { text: "a wake", execution: "dispatched", onTurnComplete },
        vi.fn(async () => {}),
      )).rejects.toThrow();

      expect(messageQueue.map((m) => m.text)).toEqual(["a wake"]);
      expect(onTurnComplete).not.toHaveBeenCalled();
    });

    // A held turn restored after a restart has no callback.
    it("keeps the saved copy of a held turn with no callback that went back in the queue", async () => {
      const { runner, forgetHeldTurn, messageQueue } = failingRunner(true);

      await expect(startQueuedMessage(
        runner,
        { text: "a wake", execution: "dispatched", heldId: 4 },
        vi.fn(async () => {}),
      )).rejects.toThrow();

      expect(messageQueue.map((m) => m.heldId)).toEqual([4]);
      expect(forgetHeldTurn).not.toHaveBeenCalled();
    });
  });

  it("routes an interactive entry to the transport's own re-entry", async () => {
    const { runner, ran } = fakeRunner();
    const runInteractive = vi.fn(async () => {});
    const next: QueuedMessage = { text: "typed by the user", execution: "interactive" };

    await startQueuedMessage(runner, next, runInteractive);

    expect(runInteractive).toHaveBeenCalledWith(next);
    expect(ran).toEqual([]);
  });

  it("falls back to the interactive re-entry when the runner has no system-turn deps (rather than dropping the entry)", async () => {
    const { runner, ran } = fakeRunner({ canRunDispatchedTurn: false });
    const runInteractive = vi.fn(async () => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    await startQueuedMessage(runner, { text: "x", execution: "dispatched", automatic: true }, runInteractive);

    expect(runInteractive).toHaveBeenCalled();
    expect(ran).toEqual([]);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it("round-trips every per-turn field through enqueue → drain (a new field can't be silently narrowed)", () => {
    const onTurnComplete = vi.fn();
    const opts: Required<Omit<AgentDispatchOptions, "execution">> & { execution?: AgentDispatchOptions["execution"] } = {
      text: "everything",
      agentInterface: { source: "agent_interface_sdk", surface: "present" },
      messageOrigin: { sessionId: "parent", sessionTitle: "Parent", relation: "parent" },
      activity: "Working…",
      images: [{ data: "abc", mediaType: "image/png" }],
      files: [{ path: "src/a.ts" }],
      uploads: [{ path: "/uploads/a.png", type: "upload" }],
      permissionMode: "plan",
      resetMergedBranch: false,
      silent: false,
      compactContext: false,
      postTurn: "none",
      automatic: true,
      fromShipIt: true,
      ciAutoFix: true,
      heldId: 7,
      onTurnComplete,
      deliveryId: "watch-1:1",
      dictated: true,
      bestEffortSteer: true,
      unattended: true,
      promptShown: true,
      clientRequestId: "request-1",
      sendOrder: 12,
      steeredDispatch: true,
      uploadPaths: ["/uploads/a.png"],
    };

    const restored = queuedMessageToDispatchOptions(toQueuedMessage(testDispatch(opts)));

    for (const key of Object.keys(opts) as (keyof AgentDispatchOptions)[]) {
      expect(restored[key], `field "${key}" was dropped by the queue round-trip`).toEqual(opts[key]);
    }
    expect(restored.execution).toBe("dispatched");
  });
});

describe("isFromShipIt (docs/322 req 10)", () => {
  it.each([
    ["an automatic turn held before the mark existed", { automatic: true }, true],
    ["a turn that is not automatic, such as a due schedule", { fromShipIt: true }, true],
    ["a click", {}, false],
    ["a page", { automatic: true, agentInterface: { source: "agent_interface_sdk", surface: "present" } }, false],
    ["a parent's words, held before the inbox existed",
      { automatic: true, messageOrigin: { sessionId: "p", sessionTitle: "P", relation: "parent" } }, false],
  ] as [string, Partial<QueuedMessage>, boolean][])("%s", (_name, fields, expected) => {
    const entry: QueuedMessage = { text: "x", execution: "interactive", ...fields };
    expect(isFromShipIt(entry)).toBe(expected);
    expect(queuedMessageToDispatchOptions(entry).fromShipIt).toBe(expected || undefined);
  });
});

describe("takeRunnableQueuedTurn (planning#562)", () => {
  function fakeQueueRunner(opts: {
    queue: QueuedMessage[];
    resident?: boolean;
    work?: string[];
  }) {
    const state = { work: opts.work ?? [] };
    const runner = {
      sessionId: "s1",
      messageQueue: opts.queue,
      dequeue: () => opts.queue.shift(),
      getAgent: () => ((opts.resident ?? true) ? ({} as never) : null),
      get backgroundWorkDescriptions() { return state.work; },
    } as unknown as SessionRunnerInterface;
    return { runner, state };
  }

  // docs/329-user-steers-every-turn — an entry enters the resident, so its work is no reason to wait.
  it("takes an entry from another source while the resident agent has background work", () => {
    const queue: QueuedMessage[] = [{ text: "Child PR #42 merged", execution: "dispatched", automatic: true }];
    const { runner } = fakeQueueRunner({ queue, work: ["Codex consult"] });

    expect(takeRunnableQueuedTurn(runner)?.text).toBe("Child PR #42 merged");
    expect(queue).toHaveLength(0);
  });

  it("reports an empty queue without touching it", () => {
    const queue: QueuedMessage[] = [];
    const { runner } = fakeQueueRunner({ queue });

    expect(takeRunnableQueuedTurn(runner)).toBeUndefined();
  });

  // docs/330-stop-returns-queued-messages — it came back into the queue after the Stop.
  it("does not take an entry that was sent before the last Stop", () => {
    const queue: QueuedMessage[] = [];
    const emitted: unknown[] = [];
    const runner = {
      sessionId: "s1",
      messageQueue: queue,
      dequeue: () => queue.shift(),
      getAgent: () => null,
      backgroundWorkDescriptions: [],
      emitMessage: (m: unknown) => { emitted.push(m); },
      getQueueSnapshot: () => [],
    } as unknown as SessionRunnerInterface;
    const old: QueuedMessage = { text: "a steer that was not taken", execution: "interactive", sendOrder: nextSendOrder() };
    returnQueueOnStop(runner);
    queue.push(old, { text: "the redirect", execution: "interactive", sendOrder: nextSendOrder() });

    expect(takeRunnableQueuedTurn(runner)?.text).toBe("the redirect");
    expect(queue).toEqual([]);
    expect(returnedMessages(runner).map((m) => m.text)).toEqual(["a steer that was not taken"]);
  });

  // docs/329-user-steers-every-turn req 2
  it("takes a message of the user's from behind entries of other sources, and keeps their order", () => {
    const queue: QueuedMessage[] = [
      { text: "PR #7 merged", execution: "dispatched", automatic: true },
      { text: "CI failed", execution: "dispatched", automatic: true },
      { text: "typed first", execution: "interactive" },
      { text: "typed second", execution: "interactive" },
    ];
    const { runner } = fakeQueueRunner({ queue, resident: false });

    expect(takeRunnableQueuedTurn(runner)?.text).toBe("typed first");
    expect(takeRunnableQueuedTurn(runner)?.text).toBe("typed second");
    expect(takeRunnableQueuedTurn(runner)?.text).toBe("PR #7 merged");
    expect(queue.map((m) => m.text)).toEqual(["CI failed"]);
  });

  it("takes what the user wrote before what a page or a button sent", () => {
    const queue: QueuedMessage[] = [
      { text: "PR #7 merged", execution: "dispatched", automatic: true },
      { text: "from a page", execution: "dispatched" },
      { text: "typed", execution: "interactive" },
    ];
    const { runner } = fakeQueueRunner({ queue, resident: false });

    expect([1, 2, 3].map(() => takeRunnableQueuedTurn(runner)?.text)).toEqual(["typed", "from a page", "PR #7 merged"]);
  });
});

describe("a question holds automatic entries (docs/322)", () => {
  function fakeHeldRunner(queue: QueuedMessage[], held: boolean) {
    return {
      sessionId: "s1",
      messageQueue: queue,
      answerHold: held,
      dequeue: () => queue.shift(),
      getAgent: () => null,
      backgroundWorkDescriptions: [],
    } as unknown as SessionRunnerInterface;
  }

  const automaticEntry = (text = "[ci-fix] CI failed"): QueuedMessage => ({
    text,
    execution: "dispatched",
    automatic: true,
  });

  it("leaves automatic entries queued while the agent waits for the answer", () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const queue = [automaticEntry(), automaticEntry("Child PR #42 merged")];

    expect(takeRunnableQueuedTurn(fakeHeldRunner(queue, true))).toBeUndefined();
    expect(queue.map((m) => m.text)).toEqual(["[ci-fix] CI failed", "Child PR #42 merged"]);
    vi.restoreAllMocks();
  });

  it("takes the user's entry from behind held automatic ones, and keeps their order (req 6)", () => {
    const queue: QueuedMessage[] = [
      automaticEntry(),
      { text: "typed by the user", execution: "interactive" },
      automaticEntry("Child PR #42 merged"),
    ];

    expect(takeRunnableQueuedTurn(fakeHeldRunner(queue, true))?.text).toBe("typed by the user");
    expect(queue.map((m) => m.text)).toEqual(["[ci-fix] CI failed", "Child PR #42 merged"]);
  });

  it("moves held automatic entries into the saved hold, and forgets a saved one once it runs (req 8)", () => {
    const saved: string[] = [];
    const forgotten: number[] = [];
    const store = {
      holdTurn: (_id: string, entry: QueuedMessage) => { saved.push(entry.text); return saved.length; },
      forgetHeldTurn: (heldId: number) => { forgotten.push(heldId); },
    };
    const withStore = (queue: QueuedMessage[], held: boolean) => Object.assign(fakeHeldRunner(queue, held), {
      answerHoldStore: store,
      emitMessage: vi.fn(),
      getQueueSnapshot: () => [],
    }) as unknown as SessionRunnerInterface;
    vi.spyOn(console, "log").mockImplementation(() => {});

    const queue: QueuedMessage[] = [automaticEntry(), { text: "typed by the user", execution: "interactive" }];
    expect(takeRunnableQueuedTurn(withStore(queue, true))?.text).toBe("typed by the user");
    expect(saved).toEqual(["[ci-fix] CI failed"]);
    expect(queue).toHaveLength(0);

    // The row stays until the turn starts: a compaction or a failed setup can put it back.
    const restored: QueuedMessage[] = [{ ...automaticEntry(), heldId: 7 }];
    expect(takeRunnableQueuedTurn(withStore(restored, false))?.heldId).toBe(7);
    expect(forgotten).toEqual([]);
    vi.restoreAllMocks();
  });

  it("a released held turn still lets a message the user queued go first (req 6)", () => {
    const queue: QueuedMessage[] = [
      { ...automaticEntry(), heldId: 7 },
      { text: "queued during the reply", execution: "interactive" },
    ];

    expect(takeRunnableQueuedTurn(fakeHeldRunner(queue, false))?.text).toBe("queued during the reply");
    expect(queue.map((m) => m.heldId)).toEqual([7]);
  });

  it("takes the automatic head once the user has answered (req 4)", () => {
    const queue = [automaticEntry()];

    expect(takeRunnableQueuedTurn(fakeHeldRunner(queue, false))?.text).toBe("[ci-fix] CI failed");
    expect(queue).toHaveLength(0);
  });
});

describe("withdrawWaitingTurns", () => {
  const isFix = (m: QueuedMessage): boolean => m.ciAutoFix === true;
  const fix = (extra: Partial<QueuedMessage> = {}): QueuedMessage => ({
    text: "[ci-fix] CI failed",
    execution: "dispatched",
    automatic: true,
    ciAutoFix: true,
    ...extra,
  });

  function fakeQueueOwner(queue: QueuedMessage[]) {
    const emitted: unknown[] = [];
    const runner = {
      messageQueue: queue,
      emitMessage: (m: unknown) => { emitted.push(m); },
      getQueueSnapshot: () => queue.map((m, i) => ({ text: m.text, position: i + 1 })),
    } as unknown as SessionRunnerInterface;
    return { runner, emitted };
  }

  function fakeHoldStore(held: QueuedMessage[]) {
    const forgotten: number[] = [];
    const store = {
      heldTurns: () => held.filter((m) => m.heldId === undefined || !forgotten.includes(m.heldId)),
      forgetHeldTurn: (heldId: number) => { forgotten.push(heldId); },
    } as unknown as AnswerHoldStore;
    return { store, forgotten };
  }

  it("removes a queued match, settles it as dropped, and leaves the user's turns — a manual Fix CI too", () => {
    const onTurnComplete = vi.fn();
    const queue: QueuedMessage[] = [
      { text: "typed by the user", execution: "interactive" },
      fix({ onTurnComplete }),
      { text: "[ci-fix] CI failed", execution: "dispatched", activity: "Fixing CI…" },
    ];
    const { runner, emitted } = fakeQueueOwner(queue);

    expect(withdrawWaitingTurns("s1", runner, undefined, isFix, "auto-fix paused")).toBe(1);

    expect(queue.map((m) => m.activity ?? m.text)).toEqual(["typed by the user", "Fixing CI…"]);
    expect(onTurnComplete).toHaveBeenCalledWith(expect.objectContaining({ status: "dropped", detail: "auto-fix paused" }));
    expect(emitted).toEqual([{
      type: "queue_updated",
      sessionId: "s1",
      queue: [{ text: "typed by the user", position: 1 }, { text: "[ci-fix] CI failed", position: 2 }],
    }]);
  });

  it("forgets a match saved behind a question and settles it once, even when it is also queued", () => {
    const savedOnly = vi.fn();
    const restored = vi.fn();
    const queue: QueuedMessage[] = [fix({ heldId: 3, onTurnComplete: restored })];
    const { runner } = fakeQueueOwner(queue);
    const { store, forgotten } = fakeHoldStore([
      fix({ heldId: 3, onTurnComplete: restored }),
      fix({ heldId: 4, onTurnComplete: savedOnly }),
      { text: "Child PR #42 merged", execution: "dispatched", automatic: true, heldId: 5 },
    ]);

    expect(withdrawWaitingTurns("s1", runner, store, isFix, "auto-fix paused")).toBe(2);

    expect(queue).toEqual([]);
    expect(forgotten.sort()).toEqual([3, 4]);
    expect(restored).toHaveBeenCalledTimes(1);
    expect(savedOnly).toHaveBeenCalledTimes(1);
  });

  it("withdraws a saved match with no runner and no callback, as after a restart", () => {
    const { store, forgotten } = fakeHoldStore([fix({ heldId: 9 })]);

    expect(withdrawWaitingTurns("s1", undefined, store, isFix, "auto-fix paused")).toBe(1);

    expect(forgotten).toEqual([9]);
  });

  it("touches nothing when no turn waits", () => {
    const queue: QueuedMessage[] = [{ text: "typed by the user", execution: "interactive" }];
    const { runner, emitted } = fakeQueueOwner(queue);
    const { store, forgotten } = fakeHoldStore([]);

    expect(withdrawWaitingTurns("s1", runner, store, isFix, "auto-fix paused")).toBe(0);

    expect(queue).toHaveLength(1);
    expect(emitted).toEqual([]);
    expect(forgotten).toEqual([]);
  });
});

describe("releaseQueuedTurn (planning#338)", () => {
  function fakeReleaseRunner(opts: {
    running?: boolean;
    sessionHold?: boolean;
    mergeHold?: boolean;
    queueLength?: number;
    head?: QueuedMessage;
    work?: string[];
    turnCommitPending?: boolean;
  }) {
    const dispatched: AgentDispatchOptions[] = [];
    let dequeues = 0;
    // A real array: the release shares the drain's take, which reads the head before claiming it.
    const queue: QueuedMessage[] = Array.from(
      { length: opts.queueLength ?? 0 },
      () => opts.head ?? toQueuedMessage(testDispatch({ text: "queued user msg", execution: "dispatched" })),
    );
    const runner = {
      sessionId: "s1",
      running: opts.running ?? false,
      sessionHold: opts.sessionHold ? { release: () => {} } : null,
      mergeHold: opts.mergeHold ?? false,
      turnCommitPending: opts.turnCommitPending ?? false,
      get queueLength() { return queue.length; },
      messageQueue: queue,
      canRunDispatchedTurn: true,
      getAgent: () => ({} as never),
      backgroundWorkDescriptions: opts.work ?? [],
      dequeue: () => {
        dequeues++;
        return queue.shift();
      },
      getQueueSnapshot: () => [],
      emitMessage: () => {},
      dispatch: (o: AgentDispatchOptions) => { dispatched.push(o); },
    } as unknown as SessionRunnerInterface;
    return { runner, dispatched, queue, dequeueCount: () => dequeues };
  }

  it("refuses to release while a flow holds the session between its own turns", () => {
    const { runner, dispatched, dequeueCount } = fakeReleaseRunner({
      running: false,
      sessionHold: true,
      queueLength: 1,
    });
    expect(releaseQueuedTurn(runner)).toBe(false);
    expect(dispatched).toEqual([]);
    expect(dequeueCount()).toBe(0);
  });

  it("refuses to release while ShipIt is merging this session's pull request", () => {
    const { runner, dispatched, dequeueCount } = fakeReleaseRunner({
      running: false,
      mergeHold: true,
      queueLength: 1,
    });
    expect(releaseQueuedTurn(runner)).toBe(false);
    expect(dispatched).toEqual([]);
    expect(dequeueCount()).toBe(0);
  });


  it("releases the head of the queue once the flow has released its hold", () => {
    const { runner, dispatched } = fakeReleaseRunner({
      running: false,
      sessionHold: false,
      queueLength: 1,
    });
    expect(releaseQueuedTurn(runner)).toBe(true);
    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]?.text).toBe("queued user msg");
  });

  // docs/240-unlosable-turn-dispatch Fix G — dispatch would re-queue it at the tail.
  // A flow's step is never queued, so no queued entry is exempt: `postTurn: "none"` proves nothing.
  it("leaves the head queued while the finished turn's commit is pending, whatever the entry says", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const held = fakeReleaseRunner({ queueLength: 2, turnCommitPending: true });
    expect(releaseQueuedTurn(held.runner)).toBe(false);
    expect(held.dispatched).toEqual([]);
    expect(held.dequeueCount()).toBe(0);

    const step = fakeReleaseRunner({
      queueLength: 1,
      turnCommitPending: true,
      head: { text: "resolve the conflicts", execution: "dispatched", postTurn: "none" },
      work: [],
    });
    expect(releaseQueuedTurn(step.runner)).toBe(false);
    expect(step.dispatched).toEqual([]);
    warn.mockRestore();
  });
});
