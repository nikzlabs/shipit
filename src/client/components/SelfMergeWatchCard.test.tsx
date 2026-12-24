import { describe, it, expect, afterEach, vi, beforeEach } from "vitest";
import { render, screen, cleanup, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useSessionStore } from "../stores/session-store.js";
import { SelfMergeWatchCard } from "./SelfMergeWatchCard.js";

/**
 * The arm card (docs/239). Static payload, one action.
 *
 * The test that matters is the last one: Disarm must send the card's OWN
 * `watchId`, because a chained session leaves older arm cards in the scrollback
 * and clicking one of those must not cancel the watch armed for the CURRENT PR.
 * The server answers `{ disarmed: false }` for a stale id, which the card
 * renders as "no longer armed" rather than an error.
 */

const CARD = {
  cardId: "self-merge-watch-1",
  watchId: "watch-abc",
  prNumber: 43,
  prUrl: "https://github.com/o/r/pull/43",
  prTitle: "Step two",
  branch: "shipit/s1",
  createdAt: "2026-07-31T00:00:00.000Z",
};

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  fetchMock = vi.fn().mockResolvedValue({
    ok: true,
    json: async () => ({ disarmed: true }),
  });
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("SelfMergeWatchCard", () => {
  it("says what will happen when the PR merges", () => {
    render(<SelfMergeWatchCard card={CARD} sessionId="s1" />);
    expect(screen.getByText("Will continue when this PR merges")).toBeTruthy();
    expect(screen.getByText("Waiting on PR #43")).toBeTruthy();
    expect(screen.getByText(/resets this branch to the latest base/)).toBeTruthy();
  });

  it("Disarm names the card's own watchId and says that it is disarmed", async () => {
    render(<SelfMergeWatchCard card={CARD} sessionId="s1" />);
    await userEvent.click(screen.getByRole("button", { name: /disarm the merge watch/i }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(fetchMock.mock.calls[0]?.[0]).toBe("/api/sessions/s1/armed/self-merge/watch-abc/disarm");

    await screen.findByText(/Disarmed/);

    expect(screen.getByText(/already running will still finish/)).toBeTruthy();
  });

  it("ends the card in the transcript itself, for a session that has no socket message yet", async () => {
    const card = (over: object) => ({ role: "assistant" as const, text: "", selfMergeWatch: { ...CARD, ...over } });
    useSessionStore.setState({ sessionId: "s1", messages: [card({ watchId: "older", ended: "merged" }), card({})] });
    render(<SelfMergeWatchCard card={CARD} sessionId="s1" />);
    await userEvent.click(screen.getByRole("button", { name: /disarm the merge watch/i }));
    await waitFor(() => expect(useSessionStore.getState().messages.map((m) => m.selfMergeWatch?.ended)).toEqual(["merged", "cancelled"]));
  });

  it("a stale card's Disarm reports 'no longer armed', not success", async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({ disarmed: false }),
    });
    render(<SelfMergeWatchCard card={CARD} sessionId="s1" />);
    await userEvent.click(screen.getByRole("button", { name: /disarm the merge watch/i }));

    await screen.findByText(/No longer armed/);
    expect(screen.getByTestId("self-merge-watch-card").getAttribute("data-phase")).toBe("stale");
  });

  it.each([
    ["merged", "This PR merged", /wakes this session/],
    ["closed", "PR closed — not merged", /closed without merging/],
    ["cancelled", "Merge watch disarmed", /will not be woken when the PR merges/],
    ["replaced", "Merge watch replaced", /newer watch replaced this one/],
    ["other-pr-merged", "Merge watch cleared", /different PR merged first/],
    ["wake-failed", "Couldn't continue after the merge", /Send a message to continue/],
  ] as const)("an ended card (%s) says so and offers no Disarm", (ended, label, text) => {
    render(<SelfMergeWatchCard card={{ ...CARD, ended }} sessionId="s1" />);

    expect(screen.getByText(label)).toBeTruthy();
    expect(screen.getByText(text)).toBeTruthy();
    expect(screen.getByText("PR #43")).toBeTruthy();
    expect(screen.queryByText("Waiting on PR #43")).toBeNull();
    expect(screen.queryByRole("button", { name: /disarm the merge watch/i })).toBeNull();
    expect(screen.getByTestId("self-merge-watch-card").getAttribute("data-ended")).toBe(ended);
  });

  it("a card that ends while it is on screen drops its Disarm", () => {
    const { rerender } = render(<SelfMergeWatchCard card={CARD} sessionId="s1" />);
    expect(screen.getByRole("button", { name: /disarm the merge watch/i })).toBeTruthy();

    rerender(<SelfMergeWatchCard card={{ ...CARD, ended: "merged" }} sessionId="s1" />);
    expect(screen.queryByRole("button", { name: /disarm the merge watch/i })).toBeNull();
    expect(screen.getByText("This PR merged")).toBeTruthy();
  });
});
