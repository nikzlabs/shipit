import { act } from "@testing-library/react";
import type { ChatMessage } from "./types.js";
import { useSessionStore } from "../../stores/session-store.js";
import type { SessionInfo, SessionStatus } from "../../../server/shared/types.js";

const VIEWPORT = 625;

let observers: { cb: () => void; targets: Element[] }[] = [];

export function installResizeObserver(): void {
  class FakeResizeObserver {
    private entry: { cb: () => void; targets: Element[] };
    constructor(cb: () => void) {
      this.entry = { cb, targets: [] };
      observers.push(this.entry);
    }
    observe(target: Element) { this.entry.targets.push(target); }
    unobserve() {}
    disconnect() { observers = observers.filter((o) => o !== this.entry); }
  }
  (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = FakeResizeObserver;
}

export function resetObservers(): void {
  observers = [];
}

/** Delivers a resize to whoever observes the content element, not the scroll container. */
export function notifyContentResize(container: HTMLElement): void {
  const content = container.lastElementChild;
  for (const o of observers) {
    if (content && o.targets.includes(content)) o.cb();
  }
}

/**
 * Give the scroll container a layout that answers from the DOM, with a
 * `scrollTop` that clamps and reports the clamp the way a real one does.
 */
export function installLayout(container: HTMLElement, contentHeight: (container: Element) => number): void {
  let top = 0;
  Object.defineProperties(container, {
    clientHeight: { configurable: true, get: () => VIEWPORT },
    scrollHeight: { configurable: true, get: () => Math.max(contentHeight(container), VIEWPORT) },
    scrollTop: {
      configurable: true,
      get: () => top,
      set: (value: number) => {
        const max = Math.max(contentHeight(container) - VIEWPORT, 0);
        top = Math.min(Math.max(value, 0), max);
      },
    },
  });
}

const status: SessionStatus = {
  lastTurn: "Wired the billing route.",
  status: "Investigating the open path.\n\n- one\n- two",
  needsYou: ["Paste a token."],
  actions: [],
  fresh: true,
  writeSeq: 1, turnSeq: 0,
};

function session(id: string): SessionInfo {
  return {
    id,
    title: id,
    createdAt: "2026-01-01T00:00:00Z",
    lastUsedAt: "2026-01-01T00:00:00Z",
  } as SessionInfo;
}

export function show(id: string): void {
  act(() => {
    useSessionStore.setState({
      sessionId: id,
      sessions: [session("s1"), session("s2")],
      sessionDetails: {
        s1: { sessionStatus: status, agentGoal: null },
        s2: { sessionStatus: status, agentGoal: null },
      },
      activeRunnerSessions: new Set<string>(),
    });
  });
}

export function transcript(prefix: string, count: number): ChatMessage[] {
  return Array.from({ length: count }, (_, i) => ({
    role: i % 2 === 0 ? "user" : "assistant",
    text: `${prefix} message ${i}`,
  }));
}
