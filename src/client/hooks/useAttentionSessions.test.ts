import { afterEach, describe, expect, it } from "vitest";
import { renderHook } from "@testing-library/react";
import { useAttentionSessions } from "./useAttentionSessions.js";
import { useSessionStore } from "../stores/session-store.js";
import { usePrStore, type PrCardState } from "../stores/pr-store.js";
import type { SessionInfo } from "../../server/shared/types.js";

afterEach(() => {
  useSessionStore.setState({ activeRunnerSessions: new Set<string>() });
  usePrStore.setState({ cardBySession: {} });
});

const session = (overrides: Partial<SessionInfo> & { id: string }): SessionInfo => ({
  title: "Session",
  createdAt: "2024-01-01",
  lastUsedAt: "2024-01-01",
  remoteUrl: "",
  ...overrides,
});

describe("useAttentionSessions", () => {
  it("returns the sessions whose ball is in the user's court", () => {

    // which this hook must not second-guess (req 9).
    useSessionStore.setState({ activeRunnerSessions: new Set(["running"]) });
    const sessions = [session({ id: "idle" }), session({ id: "running" })];

    const { result } = renderHook(() => useAttentionSessions(sessions));

    expect([...result.current]).toEqual(["idle"]);
  });

  it("excludes archived, user-archived and warm sessions", () => {
    // An archived row carries no marker in the first view, so it must not be in

    const sessions = [
      session({ id: "live" }),
      session({ id: "archived", archived: true }),
      session({ id: "hidden", userArchived: true }),
      session({ id: "warm", warm: true }),
    ];

    const { result } = renderHook(() => useAttentionSessions(sessions));

    expect([...result.current]).toEqual(["live"]);
  });

  it("excludes a muted session, and takes it back when the mute is gone (docs/277)", () => {

    const sessions = [session({ id: "live" }), session({ id: "muted", mutedAt: "2024-01-02T00:00:00.000Z" })];

    const { result, rerender } = renderHook(
      ({ list }: { list: SessionInfo[] }) => useAttentionSessions(list),
      { initialProps: { list: sessions } },
    );
    expect([...result.current]).toEqual(["live"]);

    rerender({ list: [session({ id: "live" }), session({ id: "muted" })] });
    expect([...result.current]).toEqual(["live", "muted"]);
  });

  it("docs/298: includes a merged session whose workspace is blocked, agent or not", () => {
    useSessionStore.setState({ activeRunnerSessions: new Set(["stuck"]) });
    const sessions = [
      session({
        id: "stuck",
        mergedAt: "2024-01-02T00:00:00.000Z",
        workspaceBlock: "conflict",
      }),
      session({ id: "merged", mergedAt: "2024-01-02T00:00:00.000Z" }),
    ];

    const { result } = renderHook(() => useAttentionSessions(sessions));

    expect([...result.current]).toEqual(["stuck"]);
  });

  it("docs/324: includes a run that waits on the user even after its PR merged, and drops a finished one", () => {
    const merged = { scheduleId: "sched-1", mergedAt: "2024-01-02T00:00:00.000Z" };
    const sessions = [
      session({ id: "asking", ...merged, awaitingAnswer: true }),
      session({ id: "out-of-quota", ...merged, lastTurnOutcome: "quota-refused" }),
      session({ id: "finished", ...merged, runFinishedAt: "2024-01-02T00:00:01.000Z" }),
    ];

    const { result } = renderHook(() => useAttentionSessions(sessions));

    expect([...result.current]).toEqual(["asking", "out-of-quota"]);
  });

  it("docs/322: includes an ordinary session with an open question while its checks run and after its PR merges", () => {
    const checks = { state: "pending" as const, total: 1, passed: 0, failed: 0, pending: 1 };
    const pending: PrCardState = { cardId: "c1", phase: "open", checks };
    usePrStore.setState({
      cardBySession: { asking: pending, working: pending, reopened: { cardId: "c2", phase: "merged" }, idle: { cardId: "c3", phase: "merged" } },
    });
    const sessions = [
      session({ id: "asking", awaitingAnswer: true }),
      session({ id: "working" }),
      session({ id: "merged", awaitingAnswer: true, mergedAt: "2024-01-02T00:00:00.000Z" }),
      session({ id: "reopened", awaitingAnswer: true, mergedAt: "2024-01-02T00:00:00.000Z", lastUsedAt: "2024-01-03" }),
      session({ id: "idle", mergedAt: "2024-01-02T00:00:00.000Z", lastUsedAt: "2024-01-03" }),
    ];

    const { result } = renderHook(() => useAttentionSessions(sessions));

    expect([...result.current]).toEqual(["asking", "merged", "reopened"]);
  });
});
