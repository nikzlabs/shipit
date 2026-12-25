// eslint-disable-next-line no-restricted-imports -- useEffect/useLayoutEffect: DOM scroll sync, window keydown listener, xterm auto-scroll
import { useEffect, useLayoutEffect, useRef, useCallback } from "react";
import type { SearchMatch } from "../../../hooks/useSearch.js";
import type { ChatMessage } from "../types.js";
import { describeMatch, locateMatch, paintCurrentMatch, scrollToCenter } from "../search-target.js";

const BOTTOM_THRESHOLD_PX = 40;

const STABLE_FRAMES = 3;
const MAX_SCROLL_SETTLE_MS = 1000;

const GESTURE_GRACE_MS = 400;

/**
 * How long a session goes on opening after its conversation first renders (see
 * `openUntilRef`). `content-visibility` groups were measured to grow for up to 760ms; a
 * reader's own scroll ends the hold at once.
 */
const OPENING_HOLD_MS = 1500;

function isNearBottom(container: HTMLElement): boolean {
  const { scrollTop, scrollHeight, clientHeight } = container;
  return scrollHeight - scrollTop - clientHeight < BOTTOM_THRESHOLD_PX;
}

function scrollToBottom(container: HTMLElement): void {
  container.scrollTop = container.scrollHeight;
}

function hasActiveSelectionInside(container: HTMLElement | null): boolean {
  if (!container || typeof window === "undefined") return false;
  const selection = window.getSelection();
  return Boolean(
    selection && !selection.isCollapsed && selection.anchorNode && container.contains(selection.anchorNode),
  );
}

// Never a constant fallback: a frozen clock would disable the settle loop's cap and hold
// every grace window open.
function now(): number {
  return typeof performance !== "undefined" ? performance.now() : Date.now();
}

/**
 * Whether the user has hold of the scroll right now. A live gesture stops the ordinary
 * auto-follow; the opening of a session and a forced follow can still override it.
 * `autoScrollRef` cannot answer this: it flips only past `BOTTOM_THRESHOLD_PX`, which a slow
 * drag does not cross for many frames. On mobile, a collapsing address bar also grows
 * `clientHeight`, so a reader clear of the bottom can fall back inside any threshold. The
 * observer cannot tell that resize from a growing transcript.
 */
function userIsDriving(dragging: { current: boolean }, lastGestureAt: { current: number }): boolean {
  return dragging.current || now() - lastGestureAt.current < GESTURE_GRACE_MS;
}

/**
 * Re-pin the container to the bottom across multiple frames until the content
 * height settles. A tall, freshly-appended message renders with
 * `content-visibility: auto` (see MessageList), so it first reports a small
 * placeholder height and grows as it actually paints. A fixed frame budget can
 * stop before the real bottom — leaving the view stranded mid-message — so we
 * keep correcting until `scrollHeight` has been unchanged for a few frames
 * (bounded by a safety cap so streaming never loops forever).
 */
function scheduleScrollToBottom(
  container: HTMLElement,
  shouldContinue: () => boolean,
  // Pins AND records the position as ours, so a `scroll` event reporting it back
  // is not mistaken for the reader's (see `pinnedTopRef`).
  pin: () => void,
): () => void {
  let cancelled = false;
  let lastHeight = -1;
  let stableFrames = 0;
  const start = now();

  const tick = () => {
    if (cancelled || !shouldContinue()) return;
    pin();

    const height = container.scrollHeight;
    if (height === lastHeight) {
      stableFrames += 1;
    } else {
      stableFrames = 0;
      lastHeight = height;
    }

    if (stableFrames < STABLE_FRAMES && now() - start < MAX_SCROLL_SETTLE_MS) {
      window.requestAnimationFrame(tick);
    }
  };

  window.requestAnimationFrame(tick);

  return () => {
    cancelled = true;
  };
}

export function useMessageScroll(
  messages: ChatMessage[],
  isLoading: boolean,
  currentMatch: SearchMatch | undefined,
  sessionId: string | null,
  // Whether the displayed session's pull request has merged; `undefined` while
  // it has no pull request card.
  prMerged?: boolean,
): {
  containerRef: React.RefObject<HTMLDivElement | null>;
  contentRef: React.RefObject<HTMLDivElement | null>;
  currentMatchRef: React.RefObject<HTMLElement | null>;
  canRestoreReadingAnchor: () => boolean;
  canPreserveAcrossCardMove: () => boolean;
} {
  const containerRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const autoScrollRef = useRef(true);
  const previousMessageCountRef = useRef(0);
  const currentMatchRef = useRef<HTMLElement | null>(null);

  const cancelSettleRef = useRef<(() => void) | null>(null);

  const touchDraggingRef = useRef(false);
  const lastGestureAtRef = useRef(-Infinity);

  const shownSessionRef = useRef<string | null>(sessionId);
  const prMergedRef = useRef(prMerged);

  /**
   * The session is opening until this time: `Infinity` through the loading gap,
   * `OPENING_HOLD_MS` after the conversation first renders, `-Infinity` once the view is at a
   * position this hook did not write (`pinnedTopRef`).
   * A deadline, because a settled height is not evidence of a finished layout. The position
   * decides, not the gesture: a gesture that moves nothing does not take the view. A text
   * selection still stands every pinning path down.
   * Reasoning: docs/303-session-status-card/plan.md.
   */
  const openUntilRef = useRef(Infinity);
  const isOpening = () => now() < openUntilRef.current;

  /**
   * Whether this open's conversation has been on screen. The commit that first renders the
   * rows re-arms the open and discards a scroll made in the loading gap. The gap is not
   * exempt from the scroll rule: a session that never gets a conversation would then stay
   * pinned to its card's end.
   */
  const conversationShownRef = useRef(false);

  /**
   * Did the PREVIOUS commit have rows in it? Not `previousMessageCountRef`,
   * which the switch resets to 0 — so a commit carrying the new session's id
   * while the OUTGOING transcript is still rendered reads as an arrival there,
   * and re-arming on it would latch the open before the gap began. Never reset,
   * so only a genuine none-to-some transition satisfies it.
   */
  const renderedCountRef = useRef(0);

  /**
   * The scroll position this hook last wrote, to tell its own `scroll` events from the
   * reader's. Read back from the container, because `scrollTop` is clamped and can be
   * fractional. `-1` once any other position is reported.
   * It is a coordinate, not proof of ownership: clamping and scroll anchoring also move the
   * view, and then the open ends early.
   */
  const pinnedTopRef = useRef(-1);
  const pin = (container: HTMLElement) => {
    scrollToBottom(container);
    pinnedTopRef.current = container.scrollTop;
  };

  // eslint-disable-next-line no-restricted-syntax -- existing usage
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const handleScroll = () => {
      // A position WE wrote is not news: its event arrives a frame late, and a
      // layout change in between reads it as "scrolled away", which stands the
      // observer down (docs/303-session-status-card req 47). Outside the open, a
      // live gesture may have landed back on it, and then it is the reader's.
      const ownEcho = container.scrollTop === pinnedTopRef.current
        && (isOpening() || !userIsDriving(touchDraggingRef, lastGestureAtRef));
      if (ownEcho) return;
      // Anything else is the reader's. It spends our write, so a reader who
      // comes back to that spot later is heard. It also ends the open, the only
      // place it ends; it comes back only at `conversationShownRef`.
      pinnedTopRef.current = -1;
      if (isOpening()) {
        openUntilRef.current = -Infinity;
        // Taking a position while a conversation IS on screen is the reader
        // choosing where in it to be, which no later arrival may discard. That
        // is what `conversationShownRef` names, so record it here as well as at
        // the arrival: a switch whose commits never leave the transcript empty
        // reaches no arrival to record it, and the position would then be
        // discarded by the next clear-and-repopulate.
        if (renderedCountRef.current > 0) conversationShownRef.current = true;
      }
      const near = isNearBottom(container);
      autoScrollRef.current = near;

      if (!near) cancelSettleRef.current?.();
    };

    // These events fire only from user input, never from our own pin.
    const handleManualScroll = () => {
      // Deliberately does NOT end the open: a gesture that moved nothing is not
      // the reader taking the view, and the scroll it does produce ends it
      // through `handleScroll` a moment later. One rule, one place.
      lastGestureAtRef.current = now();
      cancelSettleRef.current?.();
    };

    // `wheel` has no end event, so only touch may set the sticky flag.
    const handleTouchMove = () => {
      touchDraggingRef.current = true;
      handleManualScroll();
    };

    const handleTouchEnd = () => {
      touchDraggingRef.current = false;
      lastGestureAtRef.current = now();
    };

    handleScroll();
    container.addEventListener("scroll", handleScroll, { passive: true });
    container.addEventListener("wheel", handleManualScroll, { passive: true });
    container.addEventListener("touchmove", handleTouchMove, { passive: true });
    container.addEventListener("touchend", handleTouchEnd, { passive: true });
    container.addEventListener("touchcancel", handleTouchEnd, { passive: true });

    // The content is observed too: the container's own box does not change when a row paints.
    const observer = typeof ResizeObserver !== "undefined"
      ? new ResizeObserver(() => {
          // During the open this is the correction that closes the estimate, so
          // it answers to the open rather than to flags describing the reader of
          // a conversation that was not on screen yet. A selection is not one of
          // those flags: the open clears the ones it may disregard, so any that
          // is live here was made in the conversation now on screen.
          if (isOpening()) {
            if (!hasActiveSelectionInside(container)) pin(container);
            return;
          }
          if (userIsDriving(touchDraggingRef, lastGestureAtRef)) return;
          if (autoScrollRef.current && !hasActiveSelectionInside(container)) pin(container);
        })
      : null;
    observer?.observe(container);
    if (contentRef.current) observer?.observe(contentRef.current);

    return () => {
      container.removeEventListener("scroll", handleScroll);
      container.removeEventListener("wheel", handleManualScroll);
      container.removeEventListener("touchmove", handleTouchMove);
      container.removeEventListener("touchend", handleTouchEnd);
      container.removeEventListener("touchcancel", handleTouchEnd);
      observer?.disconnect();
    };
  }, []);

  useLayoutEffect(() => {
    /**
     * A session that opens lands at the end of its conversation, whatever the reader did in
     * the previous one: the hook is never remounted across a switch, so these refs would
     * carry the old reader's position in.
     * Keyed on the session's identity, so a viewer that misses a render still resets. Reset
     * here, not in render: an abandoned deferred render would write refs that drive the
     * transcript still on screen.
     */
    if (shownSessionRef.current !== sessionId) {
      shownSessionRef.current = sessionId;
      // The open begins here, on the gap's ceiling until the conversation is on
      // screen to start the real hold.
      openUntilRef.current = Infinity;
      conversationShownRef.current = false;
      autoScrollRef.current = true;
      touchDraggingRef.current = false;
      lastGestureAtRef.current = -Infinity;
      previousMessageCountRef.current = 0;
      // The status card keeps its DOM across the switch, so a selection in it would survive
      // and hold the new conversation off its end.
      if (hasActiveSelectionInside(containerRef.current)) {
        window.getSelection()?.removeAllRanges();
      }
    }

    const previousMessageCount = previousMessageCountRef.current;
    previousMessageCountRef.current = messages.length;
    const latestMessage = messages[messages.length - 1];
    // `previousMessageCount > 0`: the arrival of a history that ends in a user message is a
    // hydration, not an append, and must not override the reader's scroll.
    const appendedUserMessage = previousMessageCount > 0
      && messages.length > previousMessageCount
      && latestMessage?.role === "user";

    // docs/303-session-status-card req 47 — a merge brings the status card's
    // follow-ups into view wherever the reader was, as a sent message does.
    // Only a PR seen unmerged first counts, so a card that arrives already
    // merged does not move the view.
    const wasMerged = prMergedRef.current;
    prMergedRef.current = prMerged;
    const prJustMerged = wasMerged === false && prMerged === true;
    const forceFollow = appendedUserMessage || prJustMerged;

    const hadRowsLastCommit = renderedCountRef.current > 0;
    renderedCountRef.current = messages.length;

    // The open's deadline starts at the commit that first puts a conversation
    // on screen — not at the switch, since the loading gap lasts as long as the
    // history takes and none of it is time the reader has had the conversation.
    if (isOpening() && previousMessageCount === 0 && messages.length > 0) {
      openUntilRef.current = now() + OPENING_HOLD_MS;
    }

    // And the open RE-ARMS at the commit that ends the loading gap: everything
    // the reader did before it was done to a view with no conversation in it,
    // so a scroll that ended the open, the follow flag it cleared and a gesture
    // still inside its grace window are all discarded here. Opening a session
    // lands at the end; a position taken from here on stands.
    if (!hadRowsLastCommit && messages.length > 0 && !conversationShownRef.current) {
      conversationShownRef.current = true;
      openUntilRef.current = now() + OPENING_HOLD_MS;
      autoScrollRef.current = true;
      touchDraggingRef.current = false;
      lastGestureAtRef.current = -Infinity;
    }

    // No `opening` term here on purpose: an open begins with `autoScrollRef`
    // true and the one path that clears it ends the open in the same breath, so
    // "opening and not following" cannot happen.
    if (!autoScrollRef.current && !forceFollow) return;

    if (forceFollow) {
      touchDraggingRef.current = false;
      lastGestureAtRef.current = -Infinity;
    } else if (userIsDriving(touchDraggingRef, lastGestureAtRef)) {
      return;
    }
    if (hasActiveSelectionInside(containerRef.current)) return;
    const container = containerRef.current;
    if (!container) return;

    pin(container);
    autoScrollRef.current = true;

    const cancel = scheduleScrollToBottom(container, () => {
      const latestContainer = containerRef.current;
      if (latestContainer !== container) return false;
      // A selection stops this loop like every other pinning path.
      if (hasActiveSelectionInside(container)) return false;
      if (userIsDriving(touchDraggingRef, lastGestureAtRef)) return false;
      return autoScrollRef.current;
    }, () => pin(container));
    cancelSettleRef.current = cancel;
    return () => {
      cancel();
      if (cancelSettleRef.current === cancel) cancelSettleRef.current = null;
    };
  }, [messages, isLoading, sessionId, prMerged]);

  // Keyed on what the match IS, not on the object: `useSearch` rebuilds every
  // match whenever the messages change, and re-jumping on each streamed token
  // would pull a reader who scrolled away back to the match.
  const matchIndex = currentMatch?.messageIndex;
  const matchStart = currentMatch?.start;
  const described = currentMatch ? describeMatch(messages, currentMatch) : null;
  const needle = described?.needle ?? "";
  const ordinal = described?.ordinal ?? 0;
  const matchTargetRef = useRef<Range | HTMLElement | null>(null);
  // Set by a jump for one frame: long enough for a restore `CompactLayout`
  // already had running to read it and stop, short enough that one it starts
  // afterwards — closing the search collapses the turns it revealed — runs.
  const searchJumpedRef = useRef(false);

  // An agent reply's markdown, a code block and a card draw no `<mark>`, so the
  // match is found in the row's text instead. Declared before the jump, which
  // reads what this finds.
  // eslint-disable-next-line no-restricted-syntax -- DOM lookup + CSS Custom Highlight painting
  useEffect(() => {
    const container = containerRef.current;
    matchTargetRef.current = null;
    if (matchIndex === undefined || !container || currentMatchRef.current) return;
    const located = locateMatch(container, matchIndex, needle ? { needle, ordinal } : null);
    matchTargetRef.current = located;
    return located instanceof Range ? paintCurrentMatch(located) : undefined;
  }, [matchIndex, needle, ordinal]);

  // A streamed token rewrites the text node the Range sits in, which empties it,
  // and a row that changes group is remounted, which detaches it.
  // eslint-disable-next-line no-restricted-syntax -- DOM lookup + CSS Custom Highlight painting
  useEffect(() => {
    const range = matchTargetRef.current;
    const container = containerRef.current;
    if (!(range instanceof Range) || !container || matchIndex === undefined) return;
    if (!range.collapsed && range.startContainer.isConnected) return;
    const located = locateMatch(container, matchIndex, needle ? { needle, ordinal } : null);
    matchTargetRef.current = located;
    // Painted under the same name, so the effect above still clears it.
    if (located instanceof Range) paintCurrentMatch(located);
  });

  // eslint-disable-next-line no-restricted-syntax -- scroll settle loop with cleanup
  useEffect(() => {
    const container = containerRef.current;
    if (matchIndex === undefined || !container) return;

    const jump = (): boolean => {
      const target = currentMatchRef.current ?? matchTargetRef.current;
      if (!target) return false;
      scrollToCenter(container, target);
      searchJumpedRef.current = true;
      window.requestAnimationFrame(() => { searchJumpedRef.current = false; });
      // The reader chose where to be, as with a scroll, and it must take effect
      // before this frame's ResizeObserver: a jump lays out `content-visibility`
      // groups for the first time, and the observer would otherwise pin the view
      // back to the bottom before the jump's `scroll` event arrives.
      openUntilRef.current = -Infinity;
      if (renderedCountRef.current > 0) conversationShownRef.current = true;
      autoScrollRef.current = isNearBottom(container);
      if (!autoScrollRef.current) cancelSettleRef.current?.();
      return true;
    };
    if (!jump()) return;

    let cancelled = false;
    let lastHeight = container.scrollHeight;
    let stableFrames = 0;
    const start = now();

    const tick = () => {
      if (cancelled || containerRef.current !== container) return;
      if (userIsDriving(touchDraggingRef, lastGestureAtRef)) return;

      const height = container.scrollHeight;
      if (height === lastHeight) {
        stableFrames += 1;
      } else {
        stableFrames = 0;
        lastHeight = height;
        if (!jump()) return;
      }

      if (stableFrames < STABLE_FRAMES && now() - start < MAX_SCROLL_SETTLE_MS) {
        window.requestAnimationFrame(tick);
      }
    };

    window.requestAnimationFrame(tick);
    return () => { cancelled = true; };
  }, [matchIndex, matchStart, needle]);

  // A search jump moved the reader on, so the row `CompactLayout` would hold
  // still is one they have left: a query that reveals collapsed turns would
  // otherwise restore it over the jump. One `false` ends a restore for good.
  const canRestoreReadingAnchor = useCallback(() => !autoScrollRef.current
    && !hasActiveSelectionInside(containerRef.current)
    && !userIsDriving(touchDraggingRef, lastGestureAtRef)
    && !searchJumpedRef.current, []);

  /**
   * Whether the status card's return to the end must keep the reader's row where it is
   * (docs/303-session-status-card req 30).
   * It asks the container, not `autoScrollRef`: the flag is sticky, so it can be true far
   * above the bottom. It ignores a text selection on purpose, because this cancels a
   * displacement the reader did not ask for. A live gesture still stands it down.
   */
  const canPreserveAcrossCardMove = useCallback(() => {
    const container = containerRef.current;
    return !!container
      && !isNearBottom(container)
      && !userIsDriving(touchDraggingRef, lastGestureAtRef);
  }, []);

  return { containerRef, contentRef, currentMatchRef, canRestoreReadingAnchor, canPreserveAcrossCardMove };
}
