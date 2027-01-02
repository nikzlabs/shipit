import { describe, it, expect, vi } from "vitest";
import { nextSendOrder } from "./queue-identity.js";
import { buildTurnMessages, emitChatCard, recordChatCard, recordedCardsFromRows, updateRecordedCard, persistCardTransition, persistTurnInProgress, finalizeTurnRows, emitNoticeInTurn, emitNoticePostTurn, steersFromRows } from "./chat-card-persistence.js";
import type { SessionRunnerInterface } from "./session-runner.js";
import { ChatHistoryManager, type PersistedMessage } from "./chat-history.js";
import { DatabaseManager } from "../shared/database.js";
import type { WsServerMessage } from "../shared/types.js";
import { createCommittedBodyIds } from "./transcript-projection.js";
import { recordSteeredMessage } from "./ws-handlers/agent-message-builder.js";

function fakeRunner(groups: { text: string; toolUse: unknown[] }[] = []): {
  runner: SessionRunnerInterface;
  emitted: WsServerMessage[];
  persisted: { sessionId: string; messages: PersistedMessage[] }[];
  appended: { sessionId: string; message: PersistedMessage }[];
  chatHistoryManager: {
    replaceInProgress(sessionId: string, messages: PersistedMessage[]): void;
    append(sessionId: string, message: PersistedMessage): void;
    hasInProgress(sessionId: string): boolean;
    inProgressRows: boolean;
  };
} {
  const emitted: WsServerMessage[] = [];
  const persisted: { sessionId: string; messages: PersistedMessage[] }[] = [];
  const appended: { sessionId: string; message: PersistedMessage }[] = [];
  const chatHistoryManager = {
    replaceInProgress: (sessionId: string, messages: PersistedMessage[]) =>
      persisted.push({ sessionId, messages }),
    append: (sessionId: string, message: PersistedMessage) => appended.push({ sessionId, message }),
    inProgressRows: true,
    hasInProgress(): boolean { return this.inProgressRows; },
  };
  const turnEventBuffer: WsServerMessage[] = [];
  const runner = {
    emitMessage: (m: WsServerMessage) => { emitted.push(m); turnEventBuffer.push(m); },
    running: true,
    chatMessageGroups: groups,
    recordedCards: [],
    steeredMessages: [],
    getTurnEventBuffer: () => [...turnEventBuffer],
    lastPersistedBufferIndex: 0,
    committedBodyIds: createCommittedBodyIds(),
  } as unknown as SessionRunnerInterface;
  return { runner, emitted, persisted, appended, chatHistoryManager };
}

describe("chat-card-persistence", () => {
  // planning#691 — a reload or a replayed steer event finds the steer's bubble by this id.
  it("keeps a steer's bubble id on its row, through the database", () => {
    const rows = buildTurnMessages(
      [{ text: "working", toolUse: [] }],
      [{ afterGroupIndex: 1, text: "also this", clientRequestId: "r1" }],
      [],
      { inProgress: false },
    );
    const history = new ChatHistoryManager(new DatabaseManager(":memory:"));
    for (const row of rows) history.append("s1", row);

    expect(history.load("s1").map((m) => [m.role, m.text, m.clientRequestId])).toEqual([
      ["assistant", "working", undefined],
      ["user", "also this", "r1"],
    ]);
  });

  it("keeps on a steer that ShipIt put it in, also in a turn that a restart rebuilds from its rows", () => {
    const history = new ChatHistoryManager(new DatabaseManager(":memory:"));
    const save = (steers: Parameters<typeof buildTurnMessages>[1]) => {
      const rows = buildTurnMessages([{ text: "working", toolUse: [] }], steers, [], { inProgress: true });
      history.replaceInProgress("s1", rows);
      return history.load("s1").filter((m) => m.role === "user").map((m) => [m.text, m.fromShipIt]);
    };
    const expected = [["a timer is due", true], ["typed", undefined]];

    expect(save([
      { afterGroupIndex: 1, text: "a timer is due", fromShipIt: true },
      { afterGroupIndex: 1, text: "typed" },
    ])).toEqual(expected);
    expect(save(steersFromRows(history.load("s1")))).toEqual(expected);
  });

  it("orders cards and steers behind the same group as they entered the turn, not as they were sent", () => {
    const { runner } = fakeRunner([{ text: "working", toolUse: [] }]);
    const sentEarly = nextSendOrder();
    const card = (id: string): PersistedMessage =>
      ({ role: "assistant", text: "", voiceNote: { id, headline: id, kind: "authored", createdAt: "t" } });
    recordChatCard(runner, card("c1"));
    recordSteeredMessage(runner, "s1", { sendOrder: sentEarly });
    recordChatCard(runner, card("c2"));
    recordSteeredMessage(runner, "s2");

    const rows = buildTurnMessages(runner.chatMessageGroups, runner.steeredMessages, runner.recordedCards, { inProgress: false });
    expect(rows.map((m) => m.voiceNote?.id ?? m.text)).toEqual(["working", "c1", "s1", "c2", "s2"]);
  });

  it("keeps two cards emitted back to back as two rows, in order, through the database", () => {
    const { runner } = fakeRunner([{ text: "", toolUse: [{ type: "tool_use", id: "bash-1", name: "Bash", input: {} }] }]);
    const history = new ChatHistoryManager(new DatabaseManager(":memory:"));
    const card = (cardId: string, item: string) => ({
      cardId,
      target: { key: "roles[].harness", item },
      label: "Harness",
      description: "d",
      path: "Settings › Roles",
      from: "claude",
      to: "opencode2",
      phase: "pending" as const,
      createdAt: "2026-11-10T09:31:12.502Z",
    });
    for (const [cardId, item] of [["set-a", "AstraOpenCode"], ["set-b", "DeepSeek Flash Max"]]) {
      const c = card(cardId, item);
      emitChatCard(
        runner,
        { type: "settings_proposal_card", sessionId: "s1", card: c },
        { role: "assistant", text: "", settingsProposal: c },
        { chatHistoryManager: history, sessionId: "s1" },
      );
    }
    const cardIds = () => history.load("s1").map((m) => m.settingsProposal?.cardId ?? "row");

    expect(cardIds()).toEqual(["row", "set-a", "set-b"]);
    finalizeTurnRows(history, runner, "s1");
    expect(cardIds()).toEqual(["row", "set-a", "set-b"]);
  });

  it("reads back the cards of saved turn rows at the anchors they were written with", () => {
    const cards = [
      { afterGroupIndex: 0, message: { role: "assistant" as const, text: "", voiceNote: { id: "v0", headline: "h", kind: "authored" as const, createdAt: "t" } } },
      { afterGroupIndex: 1, message: { role: "assistant" as const, text: "failover", notice: true, noticeId: "n1" } },
      { afterGroupIndex: 1, message: { role: "assistant" as const, text: "Error: boom", isError: true } },
      { afterGroupIndex: 2, message: { role: "assistant" as const, text: "", voiceNote: { id: "v2", headline: "h", kind: "authored" as const, createdAt: "t" } } },
    ];
    const rows = buildTurnMessages(
      [{ text: "first", toolUse: [] }, { text: "", toolUse: [{ type: "tool_use", id: "b", name: "Bash", input: {} }] }],
      [{ afterGroupIndex: 1, text: "a steer" }],
      cards,
      { inProgress: true },
    );

    expect(recordedCardsFromRows(rows)).toEqual(cards);
  });

  it("emitChatCard emits the WS message, records it, AND persists the turn immediately", () => {
    const { runner, emitted, persisted, chatHistoryManager } = fakeRunner([{ text: "did a thing", toolUse: [] }]);

    emitChatCard(
      runner,
      { type: "voice_note", sessionId: "s1", id: "v1", headline: "hi", kind: "authored", createdAt: "t" },
      { role: "assistant", text: "", voiceNote: { id: "v1", headline: "hi", kind: "authored", createdAt: "t" } },
      { chatHistoryManager, sessionId: "s1" },
    );

    expect(emitted).toHaveLength(1);
    expect(emitted[0]).toMatchObject({ type: "voice_note", id: "v1" });
    expect(runner.recordedCards).toHaveLength(1);
    expect(runner.recordedCards[0].message).toMatchObject({ role: "assistant", voiceNote: { id: "v1" } });
    expect(persisted).toHaveLength(1);
    expect(persisted[0].sessionId).toBe("s1");
    expect(persisted[0].messages.find((m) => (m as { voiceNote?: unknown }).voiceNote)).toMatchObject({
      voiceNote: { id: "v1" },
    });
  });

  it("advances lastPersistedBufferIndex past the buffer so a later switch/reconnect doesn't replay pre-card events onto the snapshot", () => {
    const { runner, emitted, chatHistoryManager } = fakeRunner([{ text: "I'll run a command", toolUse: [{}] }]);
    runner.emitMessage({ type: "agent_event" } as unknown as WsServerMessage);
    expect(runner.lastPersistedBufferIndex).toBe(0);

    emitChatCard(
      runner,
      { type: "permission_request_card", sessionId: "s1", requestId: "p1", toolName: "Bash" } as unknown as WsServerMessage,
      { role: "assistant", text: "", permissionPrompt: { requestId: "p1", phase: "pending", toolName: "Bash" } } as unknown as PersistedMessage,
      { chatHistoryManager, sessionId: "s1" },
    );

    expect(runner.getTurnEventBuffer()).toHaveLength(emitted.length);
    expect(runner.lastPersistedBufferIndex).toBe(runner.getTurnEventBuffer().length);
  });

  it("persistTurnInProgress records what it wrote as committed (docs/244, planning#299)", () => {
    const { runner, chatHistoryManager } = fakeRunner([
      {
        text: "writing",
        toolUse: [{ type: "tool_use", id: "w1", name: "Write", input: { content: "x" } }],
      },
    ]);
    (runner.chatMessageGroups[0] as { toolResults?: unknown[] }).toolResults = [
      { toolUseId: "w1", content: "ok" },
    ];
    runner.committedBodyIds.toolInputs.clear();

    persistTurnInProgress(chatHistoryManager, runner, "s1");

    expect(runner.committedBodyIds.toolInputs.has("w1")).toBe(true);
    expect(runner.committedBodyIds.toolResults.has("w1")).toBe(true);
  });

  describe("emitChatCard — a card that lands AFTER its turn finalized", () => {
    const card: PersistedMessage = {
      role: "assistant",
      text: "",
      subAgentConsult: {
        cardId: "c1",
        spawnId: "ecb1fc11",
        subAgentId: "codex",
        status: "success",
        outputMarkdown: "## Findings\n- a real bug",
        createdAt: "2026-08-03T00:00:00.000Z",
      },
    } as unknown as PersistedMessage;

    it("appends it as a finalized row instead of reviving the finished turn as in-progress", () => {
      const { runner, emitted, persisted, appended, chatHistoryManager } = fakeRunner([
        { text: "launching codex in the background", toolUse: [{}] },
      ]);
      runner.running = false;

      emitChatCard(
        runner,
        { type: "sub_agent_consult_card", sessionId: "s1" } as unknown as WsServerMessage,
        card,
        { chatHistoryManager, sessionId: "s1" },
      );

      expect(emitted).toHaveLength(1);
      expect(appended).toEqual([{ sessionId: "s1", message: card }]);
      expect(persisted).toHaveLength(0);
      expect(runner.recordedCards).toHaveLength(0);
    });

    it("still takes the in-progress path while a turn IS running", () => {
      const { runner, persisted, appended, chatHistoryManager } = fakeRunner([{ text: "x", toolUse: [{}] }]);
      runner.running = true;

      emitChatCard(
        runner,
        { type: "sub_agent_consult_card", sessionId: "s1" } as unknown as WsServerMessage,
        card,
        { chatHistoryManager, sessionId: "s1" },
      );

      expect(appended).toHaveLength(0);
      expect(persisted).toHaveLength(1);
      expect(runner.recordedCards).toHaveLength(1);
    });
  });

  it("anchors the card after the persistable assistant groups produced so far", () => {
    const { runner } = fakeRunner([
      { text: "one", toolUse: [] },
      { text: "", toolUse: [] },
      { text: "two", toolUse: [] },
    ]);

    recordChatCard(runner, { role: "assistant", text: "", voiceNote: { id: "v1", headline: "h", kind: "authored", createdAt: "t" } });

    expect(runner.recordedCards[0].afterGroupIndex).toBe(2);
  });

  describe("updateRecordedCard — mid-turn lifecycle transition (docs/193 permission clobber)", () => {
    interface PermMsg { permissionPrompt?: { requestId?: string; phase?: string; remembered?: boolean } }
    const findCard = (messages: PersistedMessage[], requestId: string) =>
      messages.find((m) => (m as PermMsg).permissionPrompt?.requestId === requestId) as PermMsg | undefined;

    it("patches a recorded card in place so a LATER in-turn rebuild keeps the terminal state", () => {
      const { runner, persisted, chatHistoryManager } = fakeRunner([{ text: "I'll edit .npmrc", toolUse: [{}] }]);

      recordChatCard(runner, {
        role: "assistant",
        text: "",
        permissionPrompt: { requestId: "p1", phase: "pending", toolName: "Write", path: ".npmrc" },
      } as unknown as PersistedMessage);
      persistTurnInProgress(chatHistoryManager, runner, "s1");
      expect(findCard(persisted[persisted.length - 1].messages, "p1")?.permissionPrompt?.phase).toBe("pending");

      const patched = updateRecordedCard(
        runner,
        (m) => (m as PermMsg).permissionPrompt?.requestId === "p1",
        (m) => ({
          ...m,
          permissionPrompt: { ...(m as Required<PermMsg>).permissionPrompt, phase: "approved", remembered: true },
        }) as unknown as PersistedMessage,
      );
      expect(patched).toBe(true);
      persistTurnInProgress(chatHistoryManager, runner, "s1");

      persistTurnInProgress(chatHistoryManager, runner, "s1");
      const finalCard = findCard(persisted[persisted.length - 1].messages, "p1");
      expect(finalCard?.permissionPrompt?.phase).toBe("approved");
      expect(finalCard?.permissionPrompt?.remembered).toBe(true);
    });

    it("returns false when no recorded card matches (caller falls back to the DB-row patch)", () => {
      const { runner } = fakeRunner();
      expect(updateRecordedCard(runner, () => true, (m) => m)).toBe(false);
    });
  });

  describe("persistCardTransition — running-gated recorded-vs-DB patch (docs/164/172/177)", () => {
    interface BugMsg { bugReport?: { cardId?: string; phase?: string } }
    const recordDraft = (
      runner: SessionRunnerInterface,
      chatHistoryManager: { replaceInProgress(s: string, m: PersistedMessage[]): void },
    ) => {
      recordChatCard(runner, { role: "assistant", text: "", bugReport: { cardId: "c1", phase: "draft" } } as unknown as PersistedMessage);
      persistTurnInProgress(chatHistoryManager, runner, "s1");
    };
    const findCard = (messages: PersistedMessage[]) =>
      messages.find((m) => (m as BugMsg).bugReport?.cardId === "c1") as BugMsg | undefined;
    const toFiled = (m: PersistedMessage) =>
      ({ ...m, bugReport: { ...(m as Required<BugMsg>).bugReport, phase: "filed" } }) as unknown as PersistedMessage;
    /** Returns whether the DB-row fallback ran. */
    const transition = (
      runner: SessionRunnerInterface,
      chatHistoryManager: ReturnType<typeof fakeRunner>["chatHistoryManager"],
    ) => {
      let dbPatched = false;
      persistCardTransition(
        runner,
        { chatHistoryManager, sessionId: "s1" },
        (m) => (m as BugMsg).bugReport?.cardId === "c1",
        toFiled,
        () => { dbPatched = true; },
      );
      return dbPatched;
    };

    it("patches the recorded card (not the DB) while the turn is in flight, surviving a later rebuild", () => {
      const { runner, persisted, chatHistoryManager } = fakeRunner([{ text: "filing a bug", toolUse: [{}] }]);
      runner.running = true;
      recordDraft(runner, chatHistoryManager);

      expect(transition(runner, chatHistoryManager)).toBe(false);
      persistTurnInProgress(chatHistoryManager, runner, "s1");
      expect(findCard(persisted[persisted.length - 1].messages)?.bugReport?.phase).toBe("filed");
    });

    it("uses the DB-row fallback when `running` is true but no turn owns the in-progress rows", () => {
      const { runner, chatHistoryManager } = fakeRunner([{ text: "a finished turn", toolUse: [{}] }]);
      runner.running = true;
      recordDraft(runner, chatHistoryManager);
      chatHistoryManager.inProgressRows = false;

      expect(transition(runner, chatHistoryManager)).toBe(true);
      expect(findCard([runner.recordedCards[0].message])?.bugReport?.phase).toBe("draft");
    });

    it("uses the DB-row fallback once the proposing turn has finalized (running=false)", () => {
      const { runner, chatHistoryManager } = fakeRunner([{ text: "filing a bug", toolUse: [{}] }]);
      runner.running = false;
      recordDraft(runner, chatHistoryManager);

      expect(transition(runner, chatHistoryManager)).toBe(true);
      expect((runner.recordedCards[0].message as BugMsg).bugReport?.phase).toBe("draft");
    });

    it("uses the DB-row fallback once the turn's rows are final, even while it still reads running (planning#645)", () => {
      const { runner, chatHistoryManager } = fakeRunner([{ text: "filing a bug", toolUse: [{}] }]);
      runner.running = true;
      recordDraft(runner, chatHistoryManager);
      finalizeTurnRows({ replaceInProgress: () => {}, finalizeInProgress: () => {} }, runner, "s1");

      expect(transition(runner, chatHistoryManager)).toBe(true);
    });

    it("falls back to the DB patch when the card isn't in this turn's recorded set", () => {
      const { runner, chatHistoryManager } = fakeRunner();
      runner.running = true;
      expect(transition(runner, chatHistoryManager)).toBe(true);
    });
  });

  describe("finalizeTurnRows — a turn's rows are made final once (planning#645)", () => {
    const card: PersistedMessage = {
      role: "assistant",
      text: "",
      voiceNote: { id: "v1", headline: "hi", kind: "authored", createdAt: "t" },
    };
    const wsCard = { type: "voice_note", sessionId: "s1", id: "v1", headline: "hi", kind: "authored", createdAt: "t" } as const;

    function turnWithCard() {
      const history = new ChatHistoryManager(new DatabaseManager(":memory:"));
      const { runner } = fakeRunner([{ text: "partial output", toolUse: [] }]);
      runner.turnEpoch = 1;
      emitChatCard(runner, wsCard, card, { chatHistoryManager: history, sessionId: "s1" });
      return { history, runner };
    }
    const count = (history: ChatHistoryManager, match: (m: PersistedMessage) => boolean) =>
      history.load("s1").filter(match).length;

    it("a second terminal write in the same turn saves nothing again", () => {
      const { history, runner } = turnWithCard();

      finalizeTurnRows(history, runner, "s1");
      finalizeTurnRows(history, runner, "s1");
      persistTurnInProgress(history, runner, "s1");

      expect(count(history, (m) => m.voiceNote?.id === "v1")).toBe(1);
      expect(count(history, (m) => m.text === "partial output")).toBe(1);
      expect(history.load("s1").every((m) => !m.inProgress)).toBe(true);
    });

    it("a card posted after the rows are final, while the turn still reads running, is appended once", () => {
      const { history, runner } = turnWithCard();
      finalizeTurnRows(history, runner, "s1");

      const late: PersistedMessage = { ...card, voiceNote: { ...card.voiceNote!, id: "v2" } };
      emitChatCard(runner, { ...wsCard, id: "v2" }, late, { chatHistoryManager: history, sessionId: "s1" });
      finalizeTurnRows(history, runner, "s1");

      expect(runner.recordedCards).toHaveLength(1);
      expect(history.load("s1").map((m) => m.voiceNote?.id ?? m.text)).toEqual(["partial output", "v1", "v2"]);
    });

    it("the next turn writes its own rows", () => {
      const { history, runner } = turnWithCard();
      finalizeTurnRows(history, runner, "s1");

      runner.turnEpoch = 2;
      runner.chatMessageGroups = [{ text: "next turn", toolUse: [] }];
      runner.recordedCards = [];
      finalizeTurnRows(history, runner, "s1");

      expect(count(history, (m) => m.text === "next turn")).toBe(1);
      expect(count(history, (m) => m.voiceNote?.id === "v1")).toBe(1);
    });
  });

  it("emitNoticeInTurn emits + records a notice with a shared id (docs/138)", () => {
    const { runner, emitted, persisted, chatHistoryManager } = fakeRunner([{ text: "x", toolUse: [] }]);
    emitNoticeInTurn(runner, "s1", "Guarded mode unavailable.", chatHistoryManager, "warn");
    expect(persisted).toHaveLength(1);

    expect(emitted).toHaveLength(1);
    const ws = emitted[0] as { type: string; id?: string; message?: string; level?: string };
    expect(ws).toMatchObject({ type: "system_notice", message: "Guarded mode unavailable.", level: "warn" });
    expect(ws.id).toMatch(/^notice-/);
    expect(runner.recordedCards).toHaveLength(1);
    const recorded = runner.recordedCards[0].message;
    expect(recorded).toMatchObject({ role: "assistant", notice: true, noticeLevel: "warn", noticeId: ws.id });
  });

  it("emitNoticePostTurn emits AND appends to history with a shared id", () => {
    const { runner, emitted } = fakeRunner();
    const appended: { sessionId: string; message: PersistedMessage }[] = [];
    const chatHistory = { append: (sessionId: string, message: PersistedMessage) => appended.push({ sessionId, message }) };

    emitNoticePostTurn((m) => runner.emitMessage(m), chatHistory, "s1", "Unresolved merge conflict.", "warn");

    expect(emitted).toHaveLength(1);
    const ws = emitted[0] as { type: string; id?: string };
    expect(ws).toMatchObject({ type: "system_notice", id: expect.stringMatching(/^notice-/) });
    expect(runner.recordedCards).toHaveLength(0);
    expect(appended).toHaveLength(1);
    expect(appended[0].message).toMatchObject({ notice: true, noticeLevel: "warn", noticeId: ws.id, text: "Unresolved merge conflict." });
  });
});

describe("saving a running turn writes only what changed", () => {
  type Group = SessionRunnerInterface["chatMessageGroups"][number];
  const bash = (id: string) => ({ type: "tool_use" as const, id, name: "Bash", input: { command: id } });
  const group = (id: string): Group => ({ text: `step ${id}`, toolUse: [bash(id)], toolResults: [{ toolUseId: id, content: `out ${id}` }] });
  const consult = (cardId: string, status: "pending" | "success"): PersistedMessage => ({
    role: "assistant",
    text: "",
    subAgentConsult: { cardId, spawnId: cardId, subAgentId: "codex", status, createdAt: "2026-12-25T00:00:00.000Z" },
  });
  const notice = (noticeId: string): PersistedMessage => ({ role: "assistant", text: noticeId, notice: true, noticeLevel: "info", noticeId });
  const savedTexts = (history: ChatHistoryManager) => history.load("s1").map((m) => m.text);

  it("writes one row per tool result, and one more to finalize it", () => {
    const { runner } = fakeRunner();
    const history = new ChatHistoryManager(new DatabaseManager(":memory:"));
    const results = 1500;
    // SQL triggers advance the revision once per row written.
    for (let i = 0; i < results; i++) {
      runner.chatMessageGroups.push(group(`t${i}`));
      persistTurnInProgress(history, runner, "s1");
    }
    expect(history.transcriptRevision("s1")).toBe(results);

    finalizeTurnRows(history, runner, "s1");
    expect(history.transcriptRevision("s1")).toBe(2 * results);
    expect(history.hasInProgress("s1")).toBe(false);
    expect(history.load("s1").map((m) => m.toolResults?.[0].content)).toEqual(
      Array.from({ length: results }, (_, i) => `out t${i}`),
    );
  }, 30_000);

  it("saves a tool call added in place to a group that is already saved", () => {
    const { runner } = fakeRunner([group("t1")]);
    const history = new ChatHistoryManager(new DatabaseManager(":memory:"));
    persistTurnInProgress(history, runner, "s1");
    runner.chatMessageGroups[0].toolUse.push(bash("t2"));
    persistTurnInProgress(history, runner, "s1");
    expect(history.load("s1")[0].toolUse?.map((use) => use.id)).toEqual(["t1", "t2"]);
  });

  it("undoes a write that went around the turn, and keeps the turn after a row added meanwhile", () => {
    const { runner } = fakeRunner([group("t1")]);
    const db = new DatabaseManager(":memory:");
    const history = new ChatHistoryManager(db);
    persistTurnInProgress(history, runner, "s1");
    db.db.prepare("UPDATE messages SET content = 'patched' WHERE session_id = 's1'").run();
    history.append("s1", { role: "user", text: "final row" });
    persistTurnInProgress(history, runner, "s1");
    expect(savedTexts(history)).toEqual(["final row", "step t1"]);
  });

  it("writes the same rows again after a failed save", () => {
    const { runner } = fakeRunner([group("t1")]);
    const db = new DatabaseManager(":memory:");
    const history = new ChatHistoryManager(db);
    persistTurnInProgress(history, runner, "s1");
    db.db.exec("CREATE TRIGGER refuse BEFORE INSERT ON messages WHEN NEW.content = 'step t3' BEGIN SELECT RAISE(ABORT, 'refused'); END");
    runner.chatMessageGroups[0].text = "step t1, more";
    runner.chatMessageGroups.push(group("t2"), group("t3"));
    expect(() => { persistTurnInProgress(history, runner, "s1"); }).toThrow("refused");
    expect(savedTexts(history)).toEqual(["step t1"]);
    expect(runner.committedBodyIds.toolInputs.has("t2")).toBe(false);

    db.db.exec("DROP TRIGGER refuse");
    persistTurnInProgress(history, runner, "s1");
    expect(savedTexts(history)).toEqual(["step t1, more", "step t2", "step t3"]);
  });

  it("counts a card's event as saved only when the card was saved", () => {
    const { runner } = fakeRunner([group("t1")]);
    const history = new ChatHistoryManager(new DatabaseManager(":memory:"));
    const setPhase = (status: "success" | "error") => persistCardTransition(
      runner, { chatHistoryManager: history, sessionId: "s1" },
      (m) => m.subAgentConsult?.cardId === "c1",
      (m) => ({ ...m, subAgentConsult: { ...m.subAgentConsult!, status } }),
      () => undefined,
    );
    emitNoticeInTurn(runner, "s1", "before", history);
    expect(runner.lastPersistedBufferIndex).toBe(1);
    runner.replaying = true;
    emitChatCard(runner, { type: "error", message: "event" }, consult("c1", "pending"), { chatHistoryManager: history, sessionId: "s1" });
    setPhase("error");
    expect(runner.lastPersistedBufferIndex).toBe(1);

    runner.replaying = false;
    setPhase("success");
    expect(runner.lastPersistedBufferIndex).toBe(2);
    expect(history.listSubAgentConsultCards("s1").map((c) => c.status)).toEqual(["success"]);
  });

  it("saves the turn after a transaction around a save rolled back", () => {
    const { runner } = fakeRunner([group("t1")]);
    const db = new DatabaseManager(":memory:");
    const history = new ChatHistoryManager(db);
    persistTurnInProgress(history, runner, "s1");
    runner.chatMessageGroups.push(group("t2"));
    expect(() => {
      db.db.transaction(() => {
        persistTurnInProgress(history, runner, "s1");
        throw new Error("outer");
      })();
    }).toThrow("outer");
    // Brings the revision back to the one the lost save reached.
    history.append("s1", { role: "user", text: "final row" });
    persistTurnInProgress(history, runner, "s1");
    expect(savedTexts(history)).toEqual(["final row", "step t1", "step t2"]);
  });

  it("leaves the transcript that a full rewrite of the turn leaves", () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    let seed = 1;
    const random = (n: number) => {
      seed = (seed * 48271) % 2147483647;
      return seed % n;
    };
    for (let round = 0; round < 30; round++) {
      const { runner } = fakeRunner();
      const turn = runner as unknown as { turnEpoch: number };
      turn.turnEpoch = 0;
      const incremental = new ChatHistoryManager(new DatabaseManager(":memory:"));
      const rewrittenDb = new DatabaseManager(":memory:");
      // A new manager has no memory of an earlier save, so it rewrites the turn whole.
      const rewritten = () => new ChatHistoryManager(rewrittenDb);
      const both = (write: (history: ChatHistoryManager) => void) => { write(incremental); write(rewritten()); };
      // An earlier turn can have saved the same card; one turn never holds it twice.
      const recordOnce = (card: PersistedMessage) => {
        const idOf = (m: PersistedMessage) => m.noticeId ?? m.subAgentConsult?.cardId;
        if (!runner.recordedCards.some((c) => idOf(c.message) === idOf(card))) recordChatCard(runner, card);
      };
      const steps: ((n: number) => void)[] = [
        (n) => { runner.chatMessageGroups.push(group(`t${n}`)); },
        (n) => { runner.chatMessageGroups.at(-1)?.toolUse.push(bash(`t${n}`)); },
        (n) => {
          const last = runner.chatMessageGroups.at(-1);
          if (last) last.toolResults = [...(last.toolResults ?? []), { toolUseId: `t${n}`, content: "late" }];
        },
        (n) => {
          const parent = runner.chatMessageGroups.at(random(3));
          if (parent) parent.subagentEvents = [...(parent.subagentEvents ?? []), { kind: "assistant", parentToolUseId: "p", text: `sub ${n}`, toolUse: [] }];
        },
        (n) => { recordSteeredMessage(runner, `steer ${n}`); },
        () => { runner.steeredMessages = runner.steeredMessages.slice(0, -1); },
        () => { recordOnce(notice(`notice-${random(4)}`)); },
        () => { recordOnce(consult(`consult-${random(4)}`, "pending")); },
        () => { updateRecordedCard(runner, (m) => m.subAgentConsult?.status === "pending", (m) => consult(m.subAgentConsult!.cardId, "success")); },
        () => { runner.recordedCards = runner.recordedCards.filter((_, i) => i !== random(3)); },
        (n) => { both((history) => { history.append("s1", { role: "assistant", text: `final ${n}` }); }); },
        () => { const id = `consult-${random(4)}`; both((history) => { history.updateSubAgentConsultCard("s1", id, { status: "success" }); }); },
        () => {
          const epoch = turn.turnEpoch;
          both((history) => {
            turn.turnEpoch = epoch + 1;
            finalizeTurnRows(history, runner, "s1");
            (runner as unknown as { finalizedTurnEpoch?: number }).finalizedTurnEpoch = undefined;
          });
          runner.chatMessageGroups = [];
          runner.steeredMessages = [];
          runner.recordedCards = [];
        },
      ];
      for (let n = 0; n < 60; n++) {
        const step = random(steps.length);
        steps[step](n);
        both((history) => { persistTurnInProgress(history, runner, "s1"); });
        expect(incremental.load("s1"), `round ${round}, step ${n} (${step})`).toEqual(rewritten().load("s1"));
      }
    }
    vi.restoreAllMocks();
  }, 30_000);
});
