import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useSessionStore } from "../stores/session-store.js";
import { TimerCard } from "./TimerCard.js";

const CARD = {
  timerId: "1a2b",
  note: "Check the deploy.\nThen test.",
  dueAt: "2026-12-24T14:30:00.000Z",
  createdAt: "2026-12-24T13:45:00.000Z",
};

let fetchMock: ReturnType<typeof vi.fn>;
const answer = (disarmed: boolean) => ({ ok: true, json: async () => ({ disarmed }) });

beforeEach(() => {
  fetchMock = vi.fn().mockResolvedValue(answer(true));
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("TimerCard (docs/354-session-timers req 9)", () => {
  it("shows the note and disarms its own timer", async () => {
    render(<TimerCard card={CARD} sessionId="s1" />);
    expect(screen.getByText("Timer set")).toBeTruthy();
    expect(screen.getByText(/Then test\./)).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: /disarm the timer/i }));
    expect(fetchMock.mock.calls[0]?.[0]).toBe("/api/sessions/s1/armed/timer/1a2b/disarm");
  });

  it("ends the card in the transcript itself: a session that is being restored gets no message", async () => {
    useSessionStore.setState({ sessionId: "s1", messages: [{ role: "assistant", text: "", timerCard: CARD }] });
    render(<TimerCard card={CARD} sessionId="s1" />);
    await userEvent.click(screen.getByRole("button", { name: /disarm the timer/i }));
    await waitFor(() => expect(useSessionStore.getState().messages[0].timerCard?.ended).toBe("disarmed"));
  });

  it("says so when the timer was not armed any more, and when the call failed", async () => {
    fetchMock.mockResolvedValue(answer(false));
    const { unmount } = render(<TimerCard card={CARD} sessionId="s1" />);
    await userEvent.click(screen.getByRole("button", { name: /disarm/i }));
    await screen.findByText("This timer is not armed any more.");
    expect(screen.queryByRole("button")).toBeNull();
    unmount();

    fetchMock.mockRejectedValue(new Error("offline"));
    render(<TimerCard card={CARD} sessionId="s1" />);
    await userEvent.click(screen.getByRole("button", { name: /disarm/i }));
    await screen.findByText("Couldn't disarm: offline");
    await waitFor(() => expect(screen.getByRole("button", { name: /disarm/i })).toBeEnabled());
  });

  it.each([
    [{ ended: "fired", endedAt: "2026-12-24T14:30:20.000Z" }, "Timer fired", /^Woke at/],
    [{ ended: "fired", endedAt: "2026-12-24T15:12:00.000Z" }, "Timer fired late", /^Due at .+, woke at/],
    [{ ended: "disarmed", endedAt: "2026-12-24T14:00:00.000Z" }, "Timer disarmed", /^Was set for/],
    [{ ended: "cancelled", endedAt: "2026-12-24T14:00:00.000Z" }, "Timer cancelled by the agent", /^Was set for/],
  ] as const)("records its end: %o", (end, label, when) => {
    render(<TimerCard card={{ ...CARD, ...end }} sessionId="s1" />);
    expect(screen.getByText(label)).toBeTruthy();
    expect(screen.getByText(when)).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
  });
});
