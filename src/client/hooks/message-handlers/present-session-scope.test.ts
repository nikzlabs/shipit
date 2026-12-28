import { describe, it, expect, beforeEach } from "vitest";
import { useSessionStore } from "../../stores/session-store.js";
import { usePresentStore } from "../../stores/present-store.js";
import { useUiStore } from "../../stores/ui-store.js";
import { dispatchMessage } from "./index.js";
import type { HandlerContext } from "./types.js";
import type { PresentStateEntry, WsServerMessage } from "../../../server/shared/types/ws-server-messages.js";

const ctx: HandlerContext = {
  terminalRef: { current: null },
  queuedMessageStash: new Map(),
};

const entry = (presentId: string): PresentStateEntry => ({
  presentId,
  mimeType: "text/html",
  filePath: `${presentId}.html`,
  createdAt: "2026-12-01T00:00:00.000Z",
});

const content = (sessionId: string): WsServerMessage => ({ type: "present_content", sessionId, ...entry("new") });
const state = (sessionId: string): WsServerMessage => ({ type: "present_state", sessionId, presentations: [entry("new")] });
const cleared = (sessionId: string): WsServerMessage => ({ type: "present_cleared", sessionId });

const shown = () => usePresentStore.getState().presentations.map((p) => p.presentId);

beforeEach(() => {
  useSessionStore.getState().reset();
  usePresentStore.getState().reset();
  useUiStore.getState().reset();
  usePresentStore.getState().hydrate([entry("kept")]);
});

describe("present messages are scoped to their session", () => {
  it("applies them for the active session", () => {
    useSessionStore.setState({ sessionId: "active" });
    dispatchMessage(ctx, content("active"));
    expect(shown()).toEqual(["kept", "new"]);
    dispatchMessage(ctx, state("active"));
    expect(shown()).toEqual(["new"]);
    dispatchMessage(ctx, cleared("active"));
    expect(shown()).toEqual([]);
  });

  for (const [when, sessionId] of [["another session is active", "active"], ["no session is active", undefined]] as const) {
    for (const message of [content("outgoing"), state("outgoing"), cleared("outgoing")]) {
      it(`drops ${message.type} while ${when}`, () => {
        useSessionStore.setState({ sessionId });
        dispatchMessage(ctx, message);
        expect(shown()).toEqual(["kept"]);
      });
    }
  }
});
