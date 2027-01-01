import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { DatabaseManager } from "../../shared/database.js";
import type { PrStatusSummary } from "../../shared/types/github-types.js";
import type { WsServerMessage } from "../../shared/types.js";
import { AgentMergeClaimStore } from "../agent-merge-claims.js";
import { ChatHistoryManager } from "../chat-history.js";
import { DisarmNoticeStore } from "../disarm-notice.js";
import { MergeWatchManager } from "../merge-watch.js";
import { storeOnlyInbox } from "../session-inbox-test-helpers.js";
import { SessionTimerStore } from "../session-timer-store.js";
import type { SessionRunnerRegistry } from "../session-runner.js";
import { SessionManager } from "../sessions.js";
import { registerMergeWatch } from "./child-sessions.js";
import { ArmedItems } from "./armed-items.js";
import {
  cancelSessionTimer, disarmAllSessionTimers, readSessionTimers, setSessionTimer, timerTitle, type SessionTimersDeps,
} from "./session-timers.js";

const NO_RUNNERS = { get: () => undefined };

const S = "s1";
const CHILD = "c1";
const REPO = "github:acme/shipit";
const NOW = new Date("2026-12-24T12:00:00.000Z");

describe("what the agent armed (docs/354-session-timers)", () => {
  let dbManager: DatabaseManager;
  let sessionManager: SessionManager;
  let claims: AgentMergeClaimStore;
  let timers: SessionTimerStore;
  let history: ChatHistoryManager;
  let notices: DisarmNoticeStore;
  let service: SessionTimersDeps;
  let armed: ArmedItems;
  let manager: MergeWatchManager;
  let inbox: ReturnType<typeof storeOnlyInbox>;
  let emitted: WsServerMessage[];

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"], now: NOW });
    dbManager = new DatabaseManager(":memory:");
    sessionManager = new SessionManager(dbManager);
    sessionManager.track(S, "Main", "/tmp/s1");
    sessionManager.track(CHILD, "Parser slice", "/tmp/c1");
    sessionManager.setParentSession(CHILD, S);
    claims = new AgentMergeClaimStore(dbManager);
    timers = new SessionTimerStore(dbManager);
    history = new ChatHistoryManager(dbManager);
    notices = new DisarmNoticeStore(dbManager);
    emitted = [];
    const runner = {
      sessionId: S, running: false, recordedCards: [], chatMessageGroups: [], steeredMessages: [],
      emitMessage: (m: WsServerMessage) => emitted.push(m),
    };
    const runnerRegistry = { get: (id: string) => (id === S ? runner : undefined) } as unknown as SessionRunnerRegistry;
    inbox = storeOnlyInbox(dbManager);
    manager = new MergeWatchManager({
      sessionManager, runnerRegistry, chatHistoryManager: history, defaultAgentId: "claude", sessionInbox: inbox.sessionInbox,
    });
    manager.setPrStatusLookup((id) => sessionManager.getPrStatus(id) ?? undefined);
    service = { timers, disarmNotices: notices, sessionManager, chatHistoryManager: history, runnerRegistry };
    armed = new ArmedItems({ ...service, runnerRegistry, claims, mergeWatchManager: manager });
    sessionManager.setArmedListener((id) => armed.changed(id));
    claims.setChangeListener((id) => armed.changed(id));
    timers.setChangeListener((id) => armed.changed(id));
  });

  afterEach(() => {
    vi.useRealTimers();
    dbManager.close();
  });

  const timerCards = () => history.load(S).flatMap((m) => (m.timerCard ? [m.timerCard] : []));
  const status = (prNumber: number, prState: PrStatusSummary["prState"]): PrStatusSummary =>
    ({ sessionId: CHILD, prNumber, prState, prUrl: `https://github.com/acme/shipit/pull/${prNumber}`, prTitle: `PR ${prNumber}`, headBranch: "b" }) as PrStatusSummary;
  const ended = (prNumber: number, outcome: "merged" | "closed") =>
    ({ sessionId: CHILD, outcome, prNumber, prUrl: "u", prTitle: "t", branch: "b" });

  function armAll(): void {
    sessionManager.setSelfMergeWatch(S, {
      parentSessionId: S, kind: "self", watchId: "w-self", prNumber: 41, state: "armed", registeredAt: NOW.toISOString(),
    });
    registerMergeWatch(sessionManager, NO_RUNNERS, S, CHILD);
    claims.arm({ sessionId: S, repoId: REPO, prNumber: 41, expectedSha: "sha", method: "squash" });
    setSessionTimer(service, S, { in: "2h", note: "Second." });
    setSessionTimer(service, S, { in: "45m", note: "Check the staging deploy. If it is healthy, run the tests." });
  }

  it("lists every kind in one shape, the timers first and the next due on top (reqs 3 to 6)", () => {
    armAll();
    expect(armed.list(S).map(({ kind, title, detail, dueAt }) => ({ kind, title, detail, dueAt }))).toEqual([
      { kind: "timer", title: "Check the staging deploy", detail: undefined, dueAt: "2026-12-24T12:45:00.000Z" },
      { kind: "timer", title: "Second", detail: undefined, dueAt: "2026-12-24T14:00:00.000Z" },
      { kind: "self-merge", title: "PR #41 merges", detail: "then this session continues", dueAt: undefined },
      { kind: "child-merge", title: "Next PR of “Parser slice”", detail: "no PR yet", dueAt: undefined },
      { kind: "auto-merge", title: "Merge PR #41", detail: "when its checks pass", dueAt: undefined },
    ]);
    expect(armed.list(S).at(-2)?.session).toEqual({ id: CHILD, title: "Parser slice" });
    // The status is not known yet, but the repository is (req 21). A merge request keeps its own.
    sessionManager.setRemoteUrl(S, "https://github.com/acme/other.git");
    expect(armed.list(S).at(-1)?.pr).toEqual({ number: 41, url: "https://github.com/acme/shipit/pull/41" });
    expect(armed.list(S).at(-3)?.pr).toEqual({ number: 41, url: "https://github.com/acme/other/pull/41" });
    // The watch is the parent's; the child armed nothing.
    expect(armed.list(CHILD)).toEqual([]);
  });

  it("disarms each kind one time, and tells the agent with its next turn only (req 7, req 20)", () => {
    armAll();
    const items = armed.list(S);
    for (const { kind, id } of items) {
      expect(armed.disarm(S, kind, id)).toEqual({ disarmed: true });
      expect(armed.disarm(S, kind, id)).toEqual({ disarmed: false });
    }
    expect(armed.list(S)).toEqual([]);

    const notice = notices.prepare(S)!;
    expect(notice.notice.split("\n")).toHaveLength(items.length + 2);
    expect(notice.notice).toContain("Check the staging deploy");
    expect(notice.notice).toContain("own pull request #41");
    expect(notice.notice).toContain('child session "Parser slice"');
    expect(notice.notice).toContain("gh pr merge 41 --auto");
    // No inbox message: that one would start a turn.
    expect(inbox.store.unread(S)).toEqual([]);
    expect(inbox.told).toEqual([]);

    // One that is disarmed after the prompt was built rides the next prompt.
    setSessionTimer(service, S, { in: "1h", note: "Third" });
    armed.disarm(S, "timer", armed.list(S)[0].id);
    notice.delivered();
    const next = notices.prepare(S)!;
    expect(next.notice).toContain("Third");
    expect(next.notice).not.toContain("staging");
    next.delivered();
    expect(notices.prepare(S)).toBeNull();
  });

  it("keeps the transcript notice of a disarmed merge (docs/343-agent-merge-cancel-notice req 4)", () => {
    claims.arm({ sessionId: S, repoId: REPO, prNumber: 41, expectedSha: "sha", method: "squash" });
    armed.disarm(S, "auto-merge", armed.list(S)[0].id);
    expect(claims.get(S)).toBeNull();
    expect(history.load(S).map((m) => m.text)).toEqual(["You disarmed the merge of pull request #41. Nothing was merged."]);
  });

  it("does not end a new merge request through the line of an equal earlier one", () => {
    const request = { sessionId: S, repoId: REPO, prNumber: 41, expectedSha: "sha", method: "squash" as const };
    claims.arm(request);
    const [old] = armed.list(S);
    claims.arm(request);
    expect(armed.disarm(S, "auto-merge", old.id)).toEqual({ disarmed: false });
    expect(armed.list(S)).toHaveLength(1);
  });

  it("does not disarm a merge that has started, and does not list it", () => {
    claims.arm({ sessionId: S, repoId: REPO, prNumber: 41, expectedSha: "sha", method: "squash" });
    const [item] = armed.list(S);
    claims.beginMerging(claims.get(S)!);
    expect(armed.list(S)).toEqual([]);
    expect(armed.disarm(S, "auto-merge", item.id)).toEqual({ disarmed: false });
    expect(claims.get(S)?.state).toBe("merging");
  });

  it("leaves everything as it was when the notice cannot be stored", () => {
    armAll();
    const before = armed.list(S);
    vi.spyOn(notices, "add").mockImplementation(() => { throw new Error("disk full"); });
    for (const { kind, id } of before) expect(() => armed.disarm(S, kind, id)).toThrow("disk full");
    expect(armed.list(S)).toEqual(before);
  });

  it("refuses an unknown kind and an unknown session", () => {
    expect(() => armed.disarm(S, "cron", "x")).toThrow(/Unknown kind/);
    expect(() => armed.disarm("nobody", "timer", "x")).toThrow(/not found/);
  });

  it("names the open PR of a watched child, or says that it waits for the child's next one", () => {
    registerMergeWatch(sessionManager, NO_RUNNERS, S, CHILD);
    expect(armed.list(S)[0]).toMatchObject({ title: "Next PR of “Parser slice”", detail: "no PR yet", nextPr: true });
    expect(armed.list(S)[0].pr).toBeUndefined();

    sessionManager.setPrStatus(CHILD, status(7, "open"));
    const open = armed.list(S)[0];
    expect(open).toMatchObject({ title: "PR #7 of “Parser slice”", detail: "merges or closes", pr: { number: 7 } });
    expect(open.nextPr).toBeUndefined();
  });

  it("sends the whole list once for all the writes of one step", () => {
    armAll();
    armed.flush();
    const sent = emitted.filter((m) => m.type === "armed_items");
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ sessionId: S, items: armed.list(S) });

    sessionManager.setPrStatus(CHILD, status(7, "open"));
    armed.flush();
    expect(emitted.at(-1)).toMatchObject({ items: expect.arrayContaining([expect.objectContaining({ pr: { number: 7, title: "PR 7", url: "https://github.com/acme/shipit/pull/7" } })]) });
    const count = emitted.length;
    sessionManager.setPrStatus(CHILD, { ...status(7, "open"), insertions: 5 });
    armed.flush();
    expect(emitted).toHaveLength(count);

    sessionManager.rename(CHILD, "Lexer slice");
    armed.flush();
    expect(emitted.at(-1)).toMatchObject({ type: "armed_items", items: expect.arrayContaining([expect.objectContaining({ title: "PR #7 of “Lexer slice”" })]) });
  });

  describe("a disarmed watch on a child", () => {
    const disarmChild = () => armed.disarm(S, "child-merge", armed.list(S)[0].id);

    beforeEach(() => registerMergeWatch(sessionManager, NO_RUNNERS, S, CHILD));

    it.each([
      ["its saved status", () => sessionManager.setPrStatus(CHILD, status(7, "merged"))],
      ["the child's previous merge", () => dbManager.db
        .prepare("UPDATE sessions SET previous_merged_pr = ? WHERE id = ?")
        .run(JSON.stringify({ number: 7, url: "u", title: "t", baseBranch: "main" }), CHILD)],
    ] as [string, () => unknown][])("is not told, at the next arm, of a pull request that ended before that arm (%s)", async (_where, remember) => {
      disarmChild();
      await manager.handleChildPrTerminal(ended(7, "merged"));
      remember();
      expect(inbox.store.unread(S)).toEqual([]);

      registerMergeWatch(sessionManager, NO_RUNNERS, S, CHILD);
      await manager.checkAndFireNow(CHILD);
      expect(inbox.store.unread(S)).toEqual([]);
      expect(armed.list(S)).toHaveLength(1);

      await manager.handleChildPrTerminal(ended(8, "merged"));
      expect(inbox.store.unread(S).map((m) => m.body)).toEqual([expect.stringContaining("Child PR #8 merged")]);
    });

    it("is not told of a pull request that ended before that arm and that ShipIt learns of later", async () => {
      disarmChild();
      vi.setSystemTime(NOW.getTime() + 60_000);
      registerMergeWatch(sessionManager, NO_RUNNERS, S, CHILD);
      await manager.handleChildPrTerminal({ ...ended(7, "merged"), endedAt: new Date(NOW.getTime() + 30_000).toISOString() });
      expect(inbox.store.unread(S)).toEqual([]);
      expect(armed.list(S)).toHaveLength(1);

      await manager.handleChildPrTerminal({ ...ended(8, "merged"), endedAt: new Date(NOW.getTime() + 90_000).toISOString() });
      expect(inbox.store.unread(S).map((m) => m.body)).toEqual([expect.stringContaining("Child PR #8 merged")]);
    });

    it("still knows when that pull request ended after a restart of ShipIt between the two", async () => {
      disarmChild();
      vi.setSystemTime(NOW.getTime() + 60_000);
      registerMergeWatch(sessionManager, NO_RUNNERS, S, CHILD);
      sessionManager.setPrStatus(CHILD, { ...status(7, "merged"), prEndedAt: new Date(NOW.getTime() + 30_000).toISOString() });
      await manager.reconcilePending();
      expect(inbox.store.unread(S)).toEqual([]);
      expect(armed.list(S)).toHaveLength(1);
    });

    it("is told of one that ended in the second of that arm, which GitHub rounds down", async () => {
      disarmChild();
      vi.setSystemTime(NOW.getTime() + 60_200);
      registerMergeWatch(sessionManager, NO_RUNNERS, S, CHILD);
      await manager.handleChildPrTerminal({ ...ended(7, "merged"), endedAt: new Date(NOW.getTime() + 60_000).toISOString() });
      expect(inbox.store.unread(S)).toHaveLength(1);
    });

    it("keeps what the parent was told before the disarm (docs/196-session-notify-on-merge req 4)", async () => {
      await manager.handleChildPrTerminal(ended(7, "merged"));
      sessionManager.setPrStatus(CHILD, status(7, "merged"));
      expect(inbox.store.takeUnread(S)).toHaveLength(1);
      registerMergeWatch(sessionManager, NO_RUNNERS, S, CHILD);
      disarmChild();
      registerMergeWatch(sessionManager, NO_RUNNERS, S, CHILD);
      await manager.checkAndFireNow(CHILD);
      expect(inbox.store.unread(S)).toEqual([]);
    });
  });

  describe("an arm on a resolved child (docs/196-session-notify-on-merge req 5)", () => {
    beforeEach(() => {
      sessionManager.setPrStatus(CHILD, status(7, "merged"));
      sessionManager.markMerged(CHILD);
    });

    it("is refused once the parent was told of its last pull request, and lists nothing", async () => {
      registerMergeWatch(sessionManager, NO_RUNNERS, S, CHILD);
      await manager.checkAndFireNow(CHILD);
      expect(inbox.store.takeUnread(S)).toHaveLength(1);

      expect(() => registerMergeWatch(sessionManager, NO_RUNNERS, S, CHILD)).toThrow(/#7, merged.*already told/);
      expect(armed.list(S)).toEqual([]);
    });

    it("reports at once a pull request the parent was not told of, and lists nothing after", async () => {
      registerMergeWatch(sessionManager, NO_RUNNERS, S, CHILD);
      await manager.checkAndFireNow(CHILD);
      expect(inbox.store.unread(S).map((m) => m.body)).toEqual([expect.stringContaining("Child PR #7 merged")]);
      expect(armed.list(S)).toEqual([]);
    });

    it("is refused on a first arm that only the child's previous merge could report, which an arm does not", () => {
      sessionManager.setPrStatus(CHILD, null);
      dbManager.db
        .prepare("UPDATE sessions SET previous_merged_pr = ? WHERE id = ?")
        .run(JSON.stringify({ number: 7, url: "u", title: "t", baseBranch: "main" }), CHILD);
      let message = "";
      try {
        registerMergeWatch(sessionManager, NO_RUNNERS, S, CHILD);
      } catch (err) {
        message = (err as Error).message;
      }
      expect(message).toContain("#7, merged and it has no newer work, so there is nothing to watch");
      expect(armed.list(S)).toEqual([]);
    });
  });

  describe("the timer's card and its ends (req 9)", () => {
    it("shows one card, which records how the timer ended", () => {
      setSessionTimer(service, S, { in: "10m", note: "a" });
      const b = setSessionTimer(service, S, { in: "20m", note: "b" });
      const c = setSessionTimer(service, S, { in: "30m", note: "c" });
      cancelSessionTimer(service, S, b.id);
      armed.disarm(S, "timer", c.id);
      vi.setSystemTime(NOW.getTime() + 10 * 60_000);
      expect(readSessionTimers(service, S).timers.map((t) => t.note)).toEqual(["a"]);

      expect(timerCards().map((card) => [card.note, card.ended])).toEqual([["a", "fired"], ["b", "cancelled"], ["c", "disarmed"]]);
      const sent = emitted.flatMap((m) => (m.type === "timer_card" ? [m.card] : []));
      expect(sent).toHaveLength(6);
      // The agent did this one itself, so it is not told.
      expect(notices.prepare(S)?.notice).not.toContain('"b"');
    });

    it("says how late a note is, and prints it again for a reader that lost the reply (req 16)", () => {
      setSessionTimer(service, S, { in: "10m", note: "a" });
      vi.setSystemTime(NOW.getTime() + 85 * 60_000);
      expect(readSessionTimers(service, S).timers).toMatchObject([{ note: "a", late: "1 h 15 min" }]);
      expect(readSessionTimers(service, S).timers).toEqual([]);
      expect(readSessionTimers(service, S, { all: true }).timers).toMatchObject([{ note: "a", late: "1 h 15 min" }]);
    });

    it("needs a note", () => {
      expect(() => setSessionTimer(service, S, { in: "10m", note: "  " })).toThrow(/note is required/);
      expect(armed.list(S)).toEqual([]);
    });

    it("ends with the session's archive (req 18)", () => {
      sessionManager.setArchiveWrites((id) => disarmAllSessionTimers(service, id));
      setSessionTimer(service, S, { in: "10m", note: "a" });
      expect(sessionManager.get(S)?.timerDueAt).toBe("2026-12-24T12:10:00.000Z");
      sessionManager.archive(S);
      expect(timers.armed(S)).toEqual([]);
      expect(sessionManager.get(S)?.timerDueAt).toBeUndefined();
      expect(timerCards()[0].ended).toBe("disarmed");
    });

    it("is not archived in part when its timers cannot be ended", () => {
      sessionManager.setArchiveWrites((id) => disarmAllSessionTimers(service, id));
      setSessionTimer(service, S, { in: "10m", note: "a" });
      vi.spyOn(notices, "add").mockImplementation(() => { throw new Error("disk full"); });
      expect(() => sessionManager.archive(S)).toThrow("disk full");
      expect(sessionManager.get(S)?.userArchived).toBeFalsy();
      expect(timers.armed(S)).toHaveLength(1);
    });

    it("names the timer that is gone, so that an equal one is told apart (req 20)", () => {
      const one = setSessionTimer(service, S, { in: "10m", note: "Check CI. Build 1." });
      const two = setSessionTimer(service, S, { in: "10m", note: "Check CI. Build 2." });
      armed.disarm(S, "timer", one.id);
      const text = notices.prepare(S)!.notice;
      expect(text).toContain(one.id);
      expect(text).toContain("disarmed 2026-12-24 12:00");
      expect(text).not.toContain(two.id);
    });

    it("keeps the next due time on the session's row (req 19)", () => {
      const changes: boolean[] = [];
      timers.setChangeListener((_id, nextDueChanged) => changes.push(nextDueChanged));
      const a = setSessionTimer(service, S, { in: "10m", note: "a" });
      setSessionTimer(service, S, { in: "20m", note: "b" });
      expect(sessionManager.get(S)?.timerDueAt).toBe("2026-12-24T12:10:00.000Z");
      cancelSessionTimer(service, S, a.id);
      expect(sessionManager.get(S)?.timerDueAt).toBe("2026-12-24T12:20:00.000Z");
      expect(changes).toEqual([true, false, true]);
    });
  });

  it.each([
    ["Check the deploy. Then test.", "Check the deploy"],
    ["# Plan\n\nmore", "Plan"],
    ["- look at v1.2 again", "look at v1.2 again"],
    ["Did it finish? If not, wait.", "Did it finish?"],
  ])("names the timer after the first sentence of its note: %j", (note, title) => {
    expect(timerTitle(note)).toBe(title);
  });
});
