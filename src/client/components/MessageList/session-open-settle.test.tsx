import { describe, it, expect, afterEach, beforeAll, beforeEach } from "vitest";
import { render, cleanup, act } from "@testing-library/react";
import { MessageList } from "./MessageList.js";
import type { ChatMessage } from "./types.js";
import { useSessionStore } from "../../stores/session-store.js";
import { useSettingsStore } from "../../stores/settings-store.js";
import type { SessionInfo, SessionStatus } from "../../../server/shared/types.js";

/**
 * A session that opens still lands at the END once its conversation has painted
 * (planning#595).
 * Rows report `PLACEHOLDER_H` until `painted` is true and `ROW_H` afterwards, as
 * `content-visibility` groups do. Frames are pumped by hand: animation callbacks, then the
 * clamp, then a resize. That is a model, not Chrome's order.
 * Not covered: when Chrome paints a group, deadline expiry, a backgrounded tab, the settle
 * loop's cap, scroll anchoring, `CompactLayout`'s own `scrollTop` writes, text measurement
 * and interrupted deferred renders.
 * The boundary: the first rows discard a scroll made in the loading gap. After that, or in a
 * session that never gets rows, scrolling away from the bottom keeps the reader's position.
 * Reasoning: docs/303-session-status-card/plan.md.
 */

const VIEWPORT = 625;
const ROW_H = 80;
/** What a row's group reports before it has painted — `contain-intrinsic-size`. */
const PLACEHOLDER_H = 24;
/** Mutable, so the empty-session case below can grow the card the way a status update does. */
let cardHeight = 1336;

let observers: { cb: () => void; targets: Element[] }[] = [];
let queued: (() => void)[] = [];
let painted = false;

beforeAll(() => {
  Element.prototype.scrollIntoView = () => {};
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
  globalThis.requestAnimationFrame = ((cb: () => void) => { queued.push(cb); return queued.length; }) as never;
  globalThis.cancelAnimationFrame = (() => {}) as never;
});

function contentHeight(container: Element): number {
  const rows = container.querySelectorAll("[data-compact-content]").length;
  const card = container.querySelector("[data-testid='session-status-card']") ? cardHeight : 0;
  return rows * (painted ? ROW_H : PLACEHOLDER_H) + card;
}

function installLayout(container: HTMLElement): void {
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

let lastSeenHeight = -1;

/**
 * One browser frame: the animation callbacks, then the clamp (with its `scroll`
 * event), then the resize delivered to the content element's observers. A
 * resize is delivered only when the height actually moved, as a real
 * `ResizeObserver` does.
 */
function frame(container: HTMLElement): void {
  act(() => {
    const due = queued;
    queued = [];
    for (const cb of due) cb();

    const before = container.scrollTop;
    // eslint-disable-next-line no-self-assign -- the clamp is in the setter
    container.scrollTop = container.scrollTop;
    if (container.scrollTop !== before) container.dispatchEvent(new Event("scroll"));

    const height = container.scrollHeight;
    if (height !== lastSeenHeight) {
      lastSeenHeight = height;
      const content = container.lastElementChild;
      for (const o of observers) if (content && o.targets.includes(content)) o.cb();
    }
  });
}

function frames(container: HTMLElement, count: number): void {
  for (let i = 0; i < count; i++) frame(container);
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

function show(id: string): void {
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

function transcript(prefix: string, count: number): ChatMessage[] {
  return Array.from({ length: count }, (_, i) => ({
    role: i % 2 === 0 ? "user" : "assistant",
    text: `${prefix} message ${i}`,
  } as ChatMessage));
}

/** A history whose last row is the user's — a session opened mid-turn, before its reply. */
function transcriptEndingInUser(prefix: string, count: number): ChatMessage[] {
  const rows = transcript(prefix, count);
  rows[rows.length - 1] = { role: "user", text: `${prefix} the question` } as ChatMessage;
  return rows;
}

beforeEach(() => {
  observers = [];
  queued = [];
  painted = false;
  lastSeenHeight = -1;
  cardHeight = 1336;
  useSettingsStore.setState({ sessionStatusCard: true });
});

afterEach(() => {
  cleanup();
  window.getSelection()?.removeAllRanges();
  useSessionStore.setState({ sessionId: undefined, sessions: [], sessionDetails: {}, activeRunnerSessions: new Set<string>() });
  useSettingsStore.setState({ sessionStatusCard: false });
});

/**
 * Open s2 after leaving s1 at its end, walking the real sequence: the outgoing
 * transcript, the loading gap in which the card is the whole of the content, the
 * incoming rows at their unpainted placeholder height, and then the paint.
 *
 * `duringGap` and `beforePaint` are where the failures live — the moments at
 * which a gesture, a selection or a `scroll` read used to stand the correction
 * down for good.
 */
function openSession(hooks: {
  duringGap?: (scroller: HTMLElement) => void;
  beforePaint?: (scroller: HTMLElement) => void;
  afterPaint?: (scroller: HTMLElement) => void;
  /**
   * The rows arrive already at their laid-out height — a short conversation, or
   * one whose groups Chrome sizes on the first pass. Nothing resizes afterwards,
   * so no `ResizeObserver` fires and the layout effect's own pin is the ONLY
   * thing that can put the view at the end.
   */
  arrivesPainted?: boolean;
  /** Open a session that is mid-turn: its history ends with the user's own row. */
  endsInUser?: boolean;
  /**
   * Grow the content after `afterPaint`. Without it nothing attempts a pin, and a case about
   * leaving the reader alone passes for a hook that ignores scrolls.
   */
  growAfterPaint?: boolean;
} = {}): { top: number; fromBottom: number } {
  show("s1");
  const outgoing = transcript("s1", 40);
  painted = true;
  const { container, rerender } = render(<MessageList messages={outgoing} isLoading={false} />);
  const scroller = container.querySelector<HTMLElement>("[data-chat-transcript]")!;
  installLayout(scroller);
  frames(scroller, 6);
  expect(scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight).toBe(0);

  // The switch. The transcript is cleared; the incoming session's card is not.
  show("s2");
  rerender(<MessageList messages={[]} isLoading={false} />);
  expect(contentHeight(scroller)).toBe(cardHeight);
  frames(scroller, 6);
  hooks.duringGap?.(scroller);

  // Its history arrives, and its rows have NOT painted yet: the height the pin
  // measures is the placeholder estimate, which is the crux.
  painted = !!hooks.arrivesPainted;
  const incoming = hooks.endsInUser ? transcriptEndingInUser("s2", 60) : transcript("s2", 60);
  rerender(<MessageList messages={incoming} isLoading={false} />);
  expect(scroller.querySelectorAll("[data-compact-content]").length).toBe(60);
  frames(scroller, 2);
  hooks.beforePaint?.(scroller);
  frames(scroller, 2);

  // The groups paint and the conversation takes its real height.
  painted = true;
  frames(scroller, 8);
  hooks.afterPaint?.(scroller);
  if (hooks.growAfterPaint) cardHeight += 900;
  frames(scroller, 8);

  return {
    top: scroller.scrollTop,
    fromBottom: scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight,
  };
}

const wheel = (scroller: HTMLElement) => act(() => {
  scroller.dispatchEvent(new Event("wheel"));
});

describe("opening a session lands at the end once the conversation has painted", () => {
  it("lands at the end when the rows paint after the pin", () => {
    // The control for the shape: nothing interferes, and the pin is still
    // thousands of pixels short at the moment the layout effect finishes.
    expect(openSession().fromBottom).toBe(0);
  });

  it("lands at the end when a scroll is reported while the height is still the estimate", () => {
    // The browser reporting our own pin back. At this moment the position IS
    // the bottom of the estimate, so the read is near-bottom either way and the
    // case cannot distinguish the fix — it is here because the open must
    // survive the event at all, and the distinguishing geometry is posed
    // directly in `useMessageScroll.test.tsx`.
    expect(openSession({
      beforePaint: (scroller) => act(() => { scroller.dispatchEvent(new Event("scroll")); }),
    }).fromBottom).toBe(0);
  });

  it("lands at the end when a gesture over the card carries into the open", () => {
    // A wheel while the card is the whole of the content — the reader looking at
    // the card in the loading gap. Every pinning path stands down for a live
    // gesture, and the grace window outlives the gap, so the conversation
    // arrived under a gesture that was never about it.
    expect(openSession({ duringGap: wheel }).fromBottom).toBe(0);
  });

  it("obeys a selection made in the card while the conversation was loading", () => {
    // Made after the switch, in the incoming session's own card, so the reader is holding it.
    expect(openSession({
      duringGap: (scroller) => act(() => {
        const card = scroller.querySelector("[data-testid='session-status-card']")!;
        const range = document.createRange();
        range.selectNodeContents(card);
        const selection = window.getSelection()!;
        selection.removeAllRanges();
        selection.addRange(range);
      }),
    }).fromBottom).toBeGreaterThan(0);
  });

  it("lands at the end when the reader scrolled the card in the loading gap", () => {
    // No conversation was on screen, so the scroll cannot be a chosen position in it.
    expect(openSession({
      duringGap: (scroller) => act(() => {
        scroller.dispatchEvent(new Event("wheel"));
        scroller.scrollTop = 300;
        scroller.dispatchEvent(new Event("scroll"));
      }),
    }).fromBottom).toBe(0);
  });

  it("lands at the end after a gap scroll when the arriving history ends with the reader's own row", () => {
    // Hydration is not an append, so this must not go through the appended-user-message path.
    expect(openSession({
      endsInUser: true,
      duringGap: (scroller) => act(() => {
        scroller.dispatchEvent(new Event("wheel"));
        scroller.scrollTop = 300;
        scroller.dispatchEvent(new Event("scroll"));
      }),
    }).fromBottom).toBe(0);
  });

  it("lands at the end when a history ending in the reader's own row arrives", () => {
    // And the ordinary side of the same case: nobody touched anything, so it
    // still opens at the end.
    expect(openSession({ endsInUser: true }).fromBottom).toBe(0);
  });

  it("lands at the end when the conversation arrives already laid out", () => {
    // The arrival is itself a resize, so the open does not depend on a later growth to land.
    expect(openSession({ duringGap: wheel, arrivesPainted: true }).fromBottom).toBe(0);
  });

  it("obeys a selection made in the conversation once it is on screen", () => {
    const result = openSession({
      beforePaint: (scroller) => act(() => {
        const row = scroller.querySelector("[data-compact-content]")!;
        const range = document.createRange();
        range.selectNodeContents(row);
        const selection = window.getSelection()!;
        selection.removeAllRanges();
        selection.addRange(range);
      }),
    });
    expect(result.fromBottom).toBeGreaterThan(0);
  });

  it("leaves the reader where they are once the conversation is on screen", () => {
    // The later growth is needed: without it the case passes for a hook that ignores the
    // scroll.
    const result = openSession({
      growAfterPaint: true,
      afterPaint: (scroller) => {
        wheel(scroller);
        act(() => {
          scroller.scrollTop = 500;
          scroller.dispatchEvent(new Event("scroll"));
        });
      },
    });
    expect(result.top).toBe(500);
    expect(result.fromBottom).toBeGreaterThan(0);
  });

  it("keeps the reader's position through a clear and reload, after a switch that never went empty", () => {
    // This switch never empties the transcript, so no arrival latches the open; a position
    // taken with rows on screen must latch it too.
    show("s1");
    painted = true;
    const { container, rerender } = render(<MessageList messages={transcript("s1", 40)} isLoading={false} />);
    const scroller = container.querySelector<HTMLElement>("[data-chat-transcript]")!;
    installLayout(scroller);
    frames(scroller, 6);

    // The switch, with the incoming rows arriving in the same commit as the id.
    show("s2");
    rerender(<MessageList messages={transcript("s2", 60)} isLoading={false} />);
    frames(scroller, 8);

    act(() => {
      scroller.dispatchEvent(new Event("wheel"));
      scroller.scrollTop = 300;
      scroller.dispatchEvent(new Event("scroll"));
    });

    // The transcript is cleared and reloaded under them — a rewind, a rehydrate.
    rerender(<MessageList messages={[]} isLoading={false} />);
    frames(scroller, 2);
    rerender(<MessageList messages={transcript("s2", 60)} isLoading={false} />);
    frames(scroller, 8);

    expect(scroller.scrollTop).toBe(300);
  });

  it("leaves a scrolled card alone in a session that has no conversation at all", () => {
    // The rows never arrive here, so the scroll itself must end the open, or every status
    // update would move the reader.
    show("s1");
    painted = true;
    const { container } = render(<MessageList messages={[]} isLoading={false} />);
    const scroller = container.querySelector<HTMLElement>("[data-chat-transcript]")!;
    installLayout(scroller);
    frames(scroller, 6);

    act(() => {
      scroller.dispatchEvent(new Event("wheel"));
      scroller.scrollTop = 300;
      scroller.dispatchEvent(new Event("scroll"));
    });

    // The card grows: a status update, or the reader opening a manual step.
    cardHeight = 1600;
    frames(scroller, 6);

    expect(scroller.scrollTop).toBe(300);
  });

  it("leaves the reader where they are inside the session they are reading", () => {
    // Nothing about the open may reach an ordinary append in a session already
    // open: the reader scrolled back, a reply lands, and they do not move.
    show("s1");
    const messages = transcript("s1", 40);
    painted = true;
    const { container, rerender } = render(<MessageList messages={messages} isLoading={false} />);
    const scroller = container.querySelector<HTMLElement>("[data-chat-transcript]")!;
    installLayout(scroller);
    frames(scroller, 8);
    act(() => { scroller.dispatchEvent(new Event("wheel")); });
    act(() => {
      scroller.scrollTop = 400;
      scroller.dispatchEvent(new Event("scroll"));
    });

    rerender(<MessageList messages={[...messages, { role: "assistant", text: "s1 reply" } as ChatMessage]} isLoading={false} />);
    frames(scroller, 8);

    expect(scroller.scrollTop).toBe(400);
  });
});
