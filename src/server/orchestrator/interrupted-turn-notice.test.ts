import { describe, it, expect } from "vitest";
import { interruptedChildNotice, interruptedTurnNotice } from "./interrupted-turn-notice.js";

const RESTART = new Date("2026-12-28T09:43:15Z");

describe("interrupted-turn notices", () => {
  it("names the restart in UTC and how to continue", () => {
    const text = interruptedTurnNotice(RESTART);
    expect(text).toContain("restart of ShipIt at 2026-12-28 09:43 UTC");
    expect(text).toContain("Send a message to continue");
  });

  it("tells the parent which child stopped, that it did not stop on its own, and how to resume it", () => {
    const text = interruptedChildNotice({ id: "c1", title: "Fix the bug" }, RESTART);
    expect(text).toContain("Child session stopped mid-turn: Fix the bug (c1).");
    expect(text).toContain("It did not stop on its own.");
    expect(text).toContain("shipit session view c1");
  });
});
