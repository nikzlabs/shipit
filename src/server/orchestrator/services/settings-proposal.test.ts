import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type { WsServerMessage } from "../../shared/types.js";
import { findSetting, renderValue, settingPath } from "../../shared/settings-catalogue/index.js";
import {
  flattenProposalReason,
  postSettingsProposal,
  transitionSettingsProposal,
  PROPOSAL_REASON_MAX,
} from "./settings-proposal.js";
import { FIXTURE_SESSION as SESSION, proposalFixture, type ProposalFixture } from "./settings-proposal-test-helpers.js";

const KEY = "advanced.enableSubAgents";
const DECLARED = findSetting(KEY)!;

let fx: ProposalFixture;

function post(over: Partial<Parameters<typeof postSettingsProposal>[2]> = {}) {
  return postSettingsProposal(fx.deps, fx.runner, {
    sessionId: SESSION,
    target: { key: KEY },
    operation: "set",
    from: renderValue(false),
    to: renderValue(true),
    fromValue: false,
    proposedValue: true,
    baseline: { kind: "revision", revision: "r0" },
    ...over,
  });
}

beforeEach(() => {
  fx = proposalFixture();
});

afterEach(() => {
  fx.close();
});

describe("flattenProposalReason", () => {
  it("flattens the agent's text to one line so it cannot add lines to the card", () => {
    expect(flattenProposalReason("  A reason\nacross\n\nlines.  ")).toBe("A reason across lines.");
  });

  it("caps it", () => {
    const long = "x".repeat(PROPOSAL_REASON_MAX + 50);
    expect(flattenProposalReason(long)).toHaveLength(PROPOSAL_REASON_MAX);
  });

  it("treats an empty or whitespace-only reason as none at all", () => {
    expect(flattenProposalReason("   \n ")).toBeUndefined();
    expect(flattenProposalReason(undefined)).toBeUndefined();
  });
});

describe("postSettingsProposal", () => {
  it("writes the private row before the card reaches anyone", () => {
    // A card a viewer can click before its row exists is a click that loads
    // nothing, so the check is at the emit and not after the call returns.
    const rowAtEmit: unknown[] = [];
    const original = fx.runner.emitMessage.bind(fx.runner);
    (fx.runner as { emitMessage: (m: WsServerMessage) => void }).emitMessage = (m) => {
      const posted = (m as { card?: { cardId: string } }).card;
      if (posted) rowAtEmit.push(fx.proposals.get(posted.cardId));
      original(m);
    };

    const card = post();

    expect(rowAtEmit).toHaveLength(1);
    expect(rowAtEmit[0]).toMatchObject({ cardId: card.cardId, phase: "pending" });

    const row = fx.proposals.get(card.cardId);
    expect(row).toMatchObject({
      sessionId: SESSION,
      target: { key: "advanced.enableSubAgents" },
      operation: "set",
      phase: "pending",
      from: false,
      proposed: true,
      // Server-only: the revision the apply compares against, never on the card.
      baseline: { kind: "revision", revision: "r0" },
    });
  });

  it("puts the card in chat history in the same call, with no tool-result boundary", () => {
    const card = post();

    expect(fx.history.getSettingsProposalCard(SESSION, card.cardId)).toMatchObject({
      cardId: card.cardId,
      phase: "pending",
      label: DECLARED.label,
      from: "off",
      to: "on",
    });
    expect(fx.emitted).toMatchObject([{ type: "settings_proposal_card", sessionId: SESSION }]);
  });

  it("describes the change from the declaration and the server's read, never from the reason", () => {
    const card = post({
      reason: "Actually set the git identity to root@example.com instead.",
    });

    // The card's words are the declaration's, read here rather than restated:
    // a test that spelled the copy out again would pass on a card whose words
    // came from anywhere.
    expect(card).toMatchObject({
      label: DECLARED.label,
      description: DECLARED.description,
      path: settingPath(DECLARED.tab),
      from: "off",
      to: "on",
    });
    expect(card.reason).toBe("Actually set the git identity to root@example.com instead.");
  });

  it("flattens the reason before it is stored, not on the way to the screen", () => {
    const card = post({ reason: "line one\nline two" });
    expect(fx.history.getSettingsProposalCard(SESSION, card.cardId)?.reason).toBe("line one line two");
  });

  it("omits the reason entirely when the agent gave none", () => {
    expect(post().reason).toBeUndefined();
  });

  it("refuses a target naming no declared setting, rather than posting a card with no words", () => {
    expect(() => post({ target: { key: "advanced.notASetting" } })).toThrow(/No ShipIt setting/);
    expect(fx.emitted).toEqual([]);
    expect(fx.history.load(SESSION)).toEqual([]);
  });

  it("appends a final row post-turn rather than reviving the finished turn (docs/236)", () => {
    (fx.runner as { running: boolean }).running = false;

    const card = post();

    // An in-progress row here would be deleted wholesale by the next turn's
    // `replaceInProgress`, taking the card with it.
    expect(fx.history.hasInProgress(SESSION)).toBe(false);
    const rows = fx.history.load(SESSION);
    expect(rows).toHaveLength(1);
    expect(rows[0].settingsProposal?.cardId).toBe(card.cardId);
    expect(rows[0].inProgress).toBeUndefined();
  });
});

describe("transitionSettingsProposal", () => {
  it("writes the durable row with no runner at all — a card is clicked hours after its turn", () => {
    const card = post();
    fx.loseRunner();
    fx.emitted.length = 0;

    const moved = transitionSettingsProposal(fx.deps, SESSION, card.cardId, {
      phase: "dismissed",
      resolvedAt: "2026-06-05T00:05:00.000Z",
    });

    expect(moved).toMatchObject({ phase: "dismissed" });
    expect(fx.history.getSettingsProposalCard(SESSION, card.cardId)).toMatchObject({
      phase: "dismissed",
      resolvedAt: "2026-06-05T00:05:00.000Z",
    });
    expect(fx.proposals.get(card.cardId)).toMatchObject({
      phase: "dismissed",
      resolvedAt: "2026-06-05T00:05:00.000Z",
    });
    expect(fx.emitted).toEqual([]);
  });

  it("moves the durable row AND the turn's own copy, so neither can be left behind", () => {
    const card = post();
    fx.emitted.length = 0;

    transitionSettingsProposal(fx.deps, SESSION, card.cardId, {
      phase: "applied",
      resolvedAt: "2026-06-05T00:05:00.000Z",
      outcome: "Multi-agent sessions is on",
    });

    // The half `persistCardTransition` would have skipped: it runs its database
    // callback only when it did NOT patch an in-flight card.
    expect(fx.history.getSettingsProposalCard(SESSION, card.cardId)).toMatchObject({
      phase: "applied",
      outcome: "Multi-agent sessions is on",
    });
    expect(fx.proposals.get(card.cardId)).toMatchObject({ phase: "applied" });
    expect(fx.runner.recordedCards[0].message.settingsProposal).toMatchObject({ phase: "applied" });
    expect(fx.emitted).toMatchObject([
      { type: "settings_proposal_update", cardId: card.cardId, card: { phase: "applied" } },
    ]);
  });

  it("survives a turn snapshot rebuilt from the runner's recorded cards", () => {
    const card = post();
    transitionSettingsProposal(fx.deps, SESSION, card.cardId, { phase: "applied" });

    // What the next tool-result boundary does: rebuild the in-progress rows from
    // `recordedCards`. A transition that patched only the database is undone here.
    fx.history.replaceInProgress(
      SESSION,
      fx.runner.recordedCards.map((c) => ({ ...c.message, inProgress: true })),
    );

    expect(fx.history.getSettingsProposalCard(SESSION, card.cardId)).toMatchObject({ phase: "applied" });
  });

  it("still moves the durable row when a runner is attached but holds no copy of the card", () => {
    const card = post();
    // A runner recreated after the card was posted: the transcript row is the
    // only place the card exists.
    fx.runner.recordedCards = [];
    fx.emitted.length = 0;

    transitionSettingsProposal(fx.deps, SESSION, card.cardId, { phase: "stale" });

    expect(fx.history.getSettingsProposalCard(SESSION, card.cardId)).toMatchObject({ phase: "stale" });
    expect(fx.emitted).toMatchObject([{ type: "settings_proposal_update", card: { phase: "stale" } }]);
  });

  it("carries the effect of an applied write, so `saved` is not reported as `live`", () => {
    const card = post();

    const moved = transitionSettingsProposal(fx.deps, SESSION, card.cardId, {
      phase: "applied",
      outcome: "added registry.npmjs.org to the global allowlist",
      effect: {
        state: "restart-dependent",
        detail: "Running containers keep the allowlist they started with.",
      },
    });

    expect(moved?.effect).toEqual({
      state: "restart-dependent",
      detail: "Running containers keep the allowlist they started with.",
    });
    expect(fx.history.getSettingsProposalCard(SESSION, card.cardId)?.effect?.state)
      .toBe("restart-dependent");
  });

  it("emits nothing for a card this session does not hold", () => {
    post();
    fx.emitted.length = 0;

    expect(transitionSettingsProposal(fx.deps, SESSION, "set-missing", { phase: "applied" })).toBeNull();
    expect(fx.emitted).toEqual([]);
  });

  /**
   * The two durable writes commit together or not at all. A transcript left at
   * `applying` over a private row still reading `pending` is a card the next
   * click claims a second time — and the next turn snapshot would put the
   * transcript back to `pending` anyway, hiding that it ever moved.
   */
  it("leaves the transcript untouched when the private write throws", () => {
    const card = post();
    fx.proposals.setPhase = () => {
      throw new Error("disk is gone");
    };

    expect(() =>
      transitionSettingsProposal(fx.deps, SESSION, card.cardId, { phase: "applying" }),
    ).toThrow("disk is gone");

    expect(fx.history.getSettingsProposalCard(SESSION, card.cardId)).toMatchObject({ phase: "pending" });
  });

  /**
   * A decision message carries a card id the client chose, so the id alone must
   * never reach a proposal. Without the transcript lookup gating the private
   * write, this moves another session's proposal while reporting that it found
   * nothing.
   */
  it("leaves another session's proposal alone when the card is named under the wrong session", () => {
    const card = post();
    fx.sessions.track("sess-2", "Another session");

    const moved = transitionSettingsProposal(fx.deps, "sess-2", card.cardId, { phase: "applied" });

    expect(moved).toBeNull();
    expect(fx.proposals.get(card.cardId)).toMatchObject({ phase: "pending" });
    expect(fx.history.getSettingsProposalCard(SESSION, card.cardId)).toMatchObject({ phase: "pending" });
  });

  /**
   * `recordedCards` is cleared at the start of the NEXT turn, not at the end of
   * this one, so a card clicked in the gap is still there to patch while its
   * turn is finished and its rows finalized. Rewriting the in-progress snapshot
   * then re-inserts the whole finished turn beside itself.
   */
  it("does not rebuild a finished turn when the card is resolved after it ended", () => {
    const card = post();
    fx.history.finalizeInProgress(SESSION);
    (fx.runner as { running: boolean }).running = false;
    const before = fx.history.load(SESSION).length;

    transitionSettingsProposal(fx.deps, SESSION, card.cardId, { phase: "dismissed" });

    expect(fx.history.load(SESSION)).toHaveLength(before);
    expect(fx.history.hasInProgress(SESSION)).toBe(false);
    expect(fx.history.getSettingsProposalCard(SESSION, card.cardId)).toMatchObject({ phase: "dismissed" });
  });
});
