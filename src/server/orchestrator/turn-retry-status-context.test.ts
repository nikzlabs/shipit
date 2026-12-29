import { describe, it, expect, vi, afterEach } from "vitest";
import { SessionRunner } from "./session-runner.js";
import type { SystemTurnDeps } from "./session-runner.js";
import type { AgentId, SessionStatus } from "../shared/types.js";
import {
  formatSessionStatusContext,
  locateStatusContext,
  recordSessionStatus,
  refreshStatusContextInPrompt,
  takeOfferedActions,
} from "./services/session-status.js";
import type { SessionStatusDeps } from "./services/session-status.js";
import {
  capturePrompts,
  makeDispatchTurnDeps,
  makeListenerDeps,
  testDispatch,
  waitForTurn as waitFor,
  type FakeAgent,
} from "./integration_tests/dispatch-test-helpers.js";
import { buildAccountFailoverNote } from "./account-failover-note.js";

/**
 * docs/303-session-status-card req 35: a quota failover and an auth heal re-enter `executeAgentTurn`
 * with the same prompt string, so the card block in it must be refreshed for each attempt.
 */

const QUOTA_ERROR = "You've hit Claude's 5h usage limit. It resets at 2099-01-01T00:00:00.000Z.";

/** The message the status card composes when the user ticks an offer and submits it. */
const SUBMIT_MESSAGE =
  "[Action card → Submit] I approved this action.\n\n1. Open the follow-up PR for the rate-limit edge case";

const OFFER_PAYLOAD = "Open the follow-up PR for the rate-limit edge case";

function seededCard(): SessionStatus {
  return {
    status: "Routes done; the webhook is not started.",
    actions: [{
      id: "follow-up",
      offerId: "o1",
      label: "Open the follow-up PR",
      description: "Files the rate-limit edge case as its own PR.",
      payload: OFFER_PAYLOAD,
      offeredAt: "2026-09-20T09:00:00.000Z",
      offeredSeq: 0,
    }],
    fresh: true,
    writeSeq: 1,
    turnSeq: 1,
  };
}

function harness(opts: { card?: SessionStatus; statusCardEnabled?: () => boolean; cardsOff?: () => boolean; duringSetup?: () => void } = {}) {
  const cards = new Map<string, SessionStatus | undefined>();
  if (opts.card) cards.set("s1", opts.card);

  const sessionManager = {
    get: (id: string) => ({ id, sessionStatus: cards.get(id) }),
    track: vi.fn(),
    touchUnlessResolved: vi.fn(),
    setSessionStatus: (id: string, status: SessionStatus | null) => {
      cards.set(id, status ?? undefined);
    },
    sessionIdsWithStatus: () => [...cards.keys()],
  };

  const agents: FakeAgent[] = [];
  const runner = new SessionRunner({
    sessionId: "s1",
    sessionDir: "/tmp/turn-retry-status",
    defaultAgentId: "claude" as AgentId,
  });

  const deps: SystemTurnDeps = {
    ...makeDispatchTurnDeps(agents, []).deps,
    prepareAgentEnv: (async () => undefined) as never,
    agentCardMode: () => opts.cardsOff?.() ? "none" : (opts.statusCardEnabled?.() ?? true) ? "status" : "actions",
    sessionStatusContext: () =>
      (opts.statusCardEnabled?.() ?? true)
        ? formatSessionStatusContext(cards.get("s1"))
        : "",
    listenerDeps: makeListenerDeps({ sessionManager }),
  };
  if (opts.duringSetup) deps.prepareAgentEnv = (async () => { opts.duringSetup!(); }) as never;
  const prompts = capturePrompts(deps);
  runner.setSystemTurnDeps(deps);

  const statusDeps: SessionStatusDeps = {
    sessionManager: sessionManager as unknown as SessionStatusDeps["sessionManager"],
  };

  return {
    runner,
    agents,
    prompts,
    sessionManager,
    card: () => cards.get("s1"),
    attemptStarted: (n: number) =>
      waitFor(() => agents.length === n && agents[n - 1]!.run.mock.calls.length === 1, `attempt ${n}`),
    refuseOnQuota: () =>
      agents[0]!.emit("event", { type: "agent_result", error: QUOTA_ERROR, sessionId: "agent-sid" }),
    finish: async () => {
      agents[1]!.emit("event", { type: "agent_result", status: "success", sessionId: "agent-sid" });
      agents[1]!.emit("done", 0);
      await waitFor(() => !runner.running, "the turn finished");
      runner.dispose({ force: true });
    },
    /** What accepting the user's submit does: the offer is taken as the message lands. */
    userSubmitsTheOffer: () => takeOfferedActions(statusDeps, "s1", ["o1"]),
    /** What an accepted `session_status` call does. */
    agentWritesCard: async (status: string, lastTurn: string) => {
      runner.statusUpdated = true;
      await recordSessionStatus(statusDeps, "s1", { status, lastTurn });
    },
  };
}

describe("a retried attempt reads the card as it stands (docs/303 req 35)", () => {
  afterEach(() => vi.restoreAllMocks());

  it("carries the session_status write the failed attempt made, and the offer it took", async () => {
    const h = harness({ card: seededCard() });

    h.runner.dispatch(testDispatch({ text: SUBMIT_MESSAGE }));
    await h.attemptStarted(1);

    // The message was accepted, so the offer is taken; then the agent does the work and
    // writes the card, and the tool answers that the card is up to date.
    await h.userSubmitsTheOffer();
    await h.agentWritesCard("Follow-up PR #212 is open and ready to merge.", "Opened PR #212.");

    // Only then does the provider refuse on quota, and ShipIt re-runs the turn.
    h.refuseOnQuota();
    await h.attemptStarted(2);

    const retried = h.prompts[1]!;
    // The write the tool reported as saved is what the retried attempt reads.
    expect(retried).toContain("Follow-up PR #212 is open and ready to merge.");
    expect(retried).not.toContain("the webhook is not started");
    // And the offer the user submitted is marked sent, so its payload is a record of work
    // done rather than an instruction to do it again.
    expect(retried).toContain("ALREADY SENT to you");

    // The stored card was right all along; only the prompt had rewound.
    expect(h.card()?.status).toBe("Follow-up PR #212 is open and ready to merge.");
    expect(h.card()?.actions[0]?.takenAt).toBeTruthy();

    await h.finish();
  });

  // docs/316-done-sessions-return-memory req 5: a PR that merged during the turn
  // must still resolve the session, so a retry is not new use of it.
  it("records use once at the turn's start, not again for the retry or its end", async () => {
    const h = harness({ card: seededCard() });

    h.runner.dispatch(testDispatch({ text: "do the work" }));
    await h.attemptStarted(1);
    h.refuseOnQuota();
    await h.attemptStarted(2);
    await h.finish();

    expect(h.sessionManager.track).toHaveBeenCalledTimes(1);
    expect(h.sessionManager.touchUnlessResolved).toHaveBeenCalled();
  });

  it("gives no block to a turn composed without one, however many times it is retried", async () => {
    // A compaction, a verbatim command and a driver-owned turn carry no card block on
    // purpose; a retry must not hand them one it composed itself.
    const h = harness({ card: seededCard() });

    h.runner.dispatch(testDispatch({ text: "/compact", compactContext: true }));
    await h.attemptStarted(1);
    expect(h.prompts[0]).not.toContain("<session_status_card>");

    h.refuseOnQuota();
    await h.attemptStarted(2);
    expect(h.prompts[1]).not.toContain("<session_status_card>");

    await h.finish();
  });

  it("leaves the prompt alone when the setting goes off mid-turn (req 21)", async () => {
    let on = true;
    const h = harness({ card: seededCard(), statusCardEnabled: () => on });

    h.runner.dispatch(testDispatch({ text: SUBMIT_MESSAGE }));
    await h.attemptStarted(1);
    expect(h.prompts[0]).toContain("<session_status_card>");

    on = false;
    h.refuseOnQuota();
    await h.attemptStarted(2);
    // With the card off it is not ShipIt's to edit, so the attempt keeps what it had,
    // behind the failover note (planning#712).
    expect(h.prompts[1]).toBe(`${buildAccountFailoverNote([])}\n\n${h.prompts[0]}`);

    await h.finish();
  });
});

describe("a prompt composed before the session's agent cards went off (docs/359)", () => {
  it("loses the block when they go off during the turn's setup", async () => {
    let off = false;
    const h = harness({ card: seededCard(), cardsOff: () => off, duringSetup: () => { off = true; } });

    h.runner.dispatch(testDispatch({ text: SUBMIT_MESSAGE }));
    await h.attemptStarted(1);
    expect(h.prompts[0]).toBe(SUBMIT_MESSAGE);

    h.runner.dispose({ force: true });
  });

  it("loses the block on a retry, and keeps the message", async () => {
    let off = false;
    const h = harness({ card: seededCard(), cardsOff: () => off });

    h.runner.dispatch(testDispatch({ text: SUBMIT_MESSAGE }));
    await h.attemptStarted(1);
    expect(h.prompts[0]).toContain("<session_status_card>");

    off = true;
    h.refuseOnQuota();
    await h.attemptStarted(2);
    expect(h.prompts[1]).not.toContain("session_status");
    expect(h.prompts[1]).toBe(`${buildAccountFailoverNote([])}\n\n${SUBMIT_MESSAGE}`);

    await h.finish();
  });
});

describe("locateStatusContext / refreshStatusContextInPrompt", () => {
  const PREVIOUS = "<session_status_card>\nold\n</session_status_card>";
  const CURRENT = "<session_status_card>\nnew\n</session_status_card>";

  /** What both composition sites build: a prefix of notices, the block last, then the body. */
  const compose = (notices: string[], block: string, body: string) => {
    const agentPrefix = [...notices, block].filter(Boolean).join("\n\n");
    return {
      prompt: (agentPrefix ? `${agentPrefix}\n\n` : "") + body,
      inserted: locateStatusContext(agentPrefix, block),
    };
  };

  it("swaps the composition site's own rendering in place", () => {
    const { prompt, inserted } = compose(["A notice."], PREVIOUS, "Do the thing.");
    expect(refreshStatusContextInPrompt(prompt, inserted, CURRENT))
      .toBe(`A notice.\n\n${CURRENT}\n\nDo the thing.`);
  });

  it("leaves a prompt that carries no block alone", () => {
    const { prompt, inserted } = compose([], "", "Summarise the conversation.");
    expect(inserted).toBeUndefined();
    expect(refreshStatusContextInPrompt(prompt, inserted, CURRENT)).toBe(prompt);
  });

  it("leaves the prompt alone when there is no current rendering", () => {
    const { prompt, inserted } = compose([], PREVIOUS, "Do the thing.");
    expect(refreshStatusContextInPrompt(prompt, inserted, "")).toBe(prompt);
  });

  /**
   * Both halves of `inserted` are load-bearing. A parked rebase follow-up carries arbitrary
   * agent prose (`services/rebase-followup.ts`), and a user message is arbitrary too — so
   * the same text can appear BEFORE and AFTER the block ShipIt inserted. A search for the
   * text would rewrite the wrong copy and leave the real block stale.
   */
  it("rewrites the block it inserted, not an earlier notice that quotes it", () => {
    const { prompt, inserted } = compose(
      [`Picking up where the rebase left off. The card then said:\n${PREVIOUS}`],
      PREVIOUS,
      "Do the thing.",
    );
    expect(refreshStatusContextInPrompt(prompt, inserted, CURRENT)).toBe(
      `Picking up where the rebase left off. The card then said:\n${PREVIOUS}\n\n${CURRENT}\n\nDo the thing.`,
    );
  });

  it("does not touch a quoted block in the user's own message", () => {
    const { prompt, inserted } = compose([], PREVIOUS, `Why does ${PREVIOUS} say that?`);
    expect(refreshStatusContextInPrompt(prompt, inserted, CURRENT))
      .toBe(`${CURRENT}\n\nWhy does ${PREVIOUS} say that?`);
  });

  it("leaves a prompt whose block is no longer where it was put alone", () => {
    const { inserted } = compose([], PREVIOUS, "Do the thing.");
    const rewritten = `Something else entirely.\n\n${PREVIOUS}\n\nDo the thing.`;
    expect(refreshStatusContextInPrompt(rewritten, inserted, CURRENT)).toBe(rewritten);
  });
});
