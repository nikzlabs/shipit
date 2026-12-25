import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { MessageList } from "./MessageList.js";
import type { ChatMessage } from "./types.js";
import { useSettingsStore } from "../../stores/settings-store.js";
import { useSessionStore } from "../../stores/session-store.js";
import { usePlaybackStore } from "../../voice/playback-store.js";

beforeAll(() => { Element.prototype.scrollIntoView = () => {}; });
beforeEach(() => { useSettingsStore.setState({ voicePlaybackEnabled: true }); });
afterEach(() => {
  cleanup();
  useSettingsStore.setState({ voicePlaybackEnabled: false });
  useSessionStore.setState({ sessionId: undefined });
  usePlaybackStore.getState().stop();
});

const user: ChatMessage = { role: "user", text: "Do it" };
const reply: ChatMessage = { role: "assistant", text: "Done." };
const card: ChatMessage = { role: "assistant", text: "", compaction: { id: "c1", trigger: "auto", createdAt: "2026-01-01T00:00:00Z" } };
const tool: ChatMessage = {
  role: "assistant", text: "", toolUse: [{ type: "tool_use", id: "t", name: "Bash", input: { command: "ls" } }],
};

describe("where a turn's Play button is drawn", () => {
  it.each([
    ["a card", [card]],
    ["a tool-only row", [tool]],
    ["an error row", [{ role: "assistant", text: "Stopped", isError: true }]],
    ["a rolled-back reply", [{ role: "assistant", text: "Old", rolledBack: true }]],
  ] as [string, ChatMessage[]][])("stays on the reply when %s ends the turn", (_name, after) => {
    render(<MessageList messages={[user, { role: "assistant", text: "First." }, reply, ...after]} isLoading={false} />);
    expect(screen.getAllByTestId("play-turn")).toHaveLength(1);
    expect(screen.getByTestId("play-turn").closest("[data-compact-content]")).toHaveTextContent("Done.");
  });

  it("is absent while the turn still streams, also below a card", () => {
    render(<MessageList messages={[user, { ...reply, streaming: true }, card]} isLoading />);
    expect(screen.queryByTestId("play-turn")).toBeNull();
  });

  it("treats a steered turn as one turn: no button while it runs, one when it is done", () => {
    const steered = (streaming: boolean): ChatMessage[] => [
      user, { role: "assistant", text: "Earlier." },
      user, { role: "assistant", text: "Before the steer." }, { ...user, steered: true }, { ...reply, streaming },
    ];
    const places = () => screen.getAllByTestId("play-turn").map((el) => el.closest("[data-compact-content]")?.textContent);
    const { rerender } = render(<MessageList messages={steered(true).slice(0, -1)} isLoading />);
    expect(places()).toEqual([expect.stringContaining("Earlier.")]);
    rerender(<MessageList messages={steered(true)} isLoading />);
    expect(places()).toEqual([expect.stringContaining("Earlier.")]);
    // A background task keeps `isLoading` on after the turn finished.
    rerender(<MessageList messages={steered(false)} isLoading />);
    expect(places()).toEqual([expect.stringContaining("Earlier."), expect.stringContaining("Done.")]);
  });

  it("does not offer to resume the reply that a rewind replaced on the same row", () => {
    useSessionStore.setState({ sessionId: "one" });
    usePlaybackStore.setState({ state: "paused", playingTurnId: "one:1:Done." });
    const { rerender } = render(<MessageList messages={[user, reply]} isLoading={false} />);
    expect(screen.getByTestId("play-turn")).toHaveAttribute("data-state", "paused");
    rerender(<MessageList messages={[user, { role: "assistant", text: "Done differently." }]} isLoading={false} />);
    expect(screen.getByTestId("play-turn")).toHaveAttribute("data-state", "idle");
  });

  it("keeps showing playback when the turn's commit is linked", () => {
    useSessionStore.setState({ sessionId: "one" });
    usePlaybackStore.setState({ state: "playing", playingTurnId: "one:1:Done." });
    const { rerender } = render(<MessageList messages={[user, reply]} isLoading={false} />);
    rerender(<MessageList messages={[user, { ...reply, commitHash: "abc" }]} isLoading={false} />);
    expect(screen.getByTestId("play-turn")).toHaveAttribute("data-state", "playing");
  });

  it("does not show one session's playback on the same row of another session", () => {
    useSessionStore.setState({ sessionId: "one" });
    const { unmount } = render(<MessageList messages={[user, reply]} isLoading={false} />);
    usePlaybackStore.setState({ state: "error", playingTurnId: "one:1:Done." });
    unmount();

    render(<MessageList messages={[user, reply]} isLoading={false} />);
    expect(screen.getByTestId("play-turn")).toHaveAttribute("data-state", "error");
    cleanup();

    useSessionStore.setState({ sessionId: "two" });
    render(<MessageList messages={[user, reply]} isLoading={false} />);
    expect(screen.getByTestId("play-turn")).toHaveAttribute("data-state", "idle");
  });
});
