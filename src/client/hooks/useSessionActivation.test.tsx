import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { renderHook, waitFor, cleanup } from "@testing-library/react";
import { useSessionActivation } from "./useSessionActivation.js";
import { useRepoStore } from "../stores/repo-store.js";
import { useSessionStore } from "../stores/session-store.js";

const REPO = "https://github.com/acme/app";
const originalClaim = useRepoStore.getState().claimSession;
const claimSession = vi.fn();

beforeEach(() => {
  claimSession.mockReset().mockResolvedValue({ sessionId: "s1", sessionDir: "/s1" });
  useRepoStore.setState({ claimSession });
  useSessionStore.setState({ sessionId: undefined });
});

afterEach(() => {
  cleanup();
  useRepoStore.setState({ claimSession: originalClaim });
  useSessionStore.setState({ sessionId: undefined });
});

describe("useSessionActivation on the new-session page", () => {
  it("claims a session when a failed clone becomes ready, and not before", async () => {
    const disableAutoFix = vi.fn();
    const navigate = vi.fn();
    const { rerender } = renderHook(({ ready }: { ready: boolean }) => useSessionActivation({
      urlSessionId: undefined,
      sessionId: undefined,
      isNewSessionRoute: true,
      newSessionRepoSlug: "acme/app",
      newSessionRepoUrl: REPO,
      newSessionRepoReady: ready,
      bootstrapLoaded: true,
      reposLength: 1,
      disableAutoFix,
      navigate,
    }), { initialProps: { ready: false } });
    expect(claimSession).not.toHaveBeenCalled();

    rerender({ ready: true });
    await waitFor(() => expect(useSessionStore.getState().sessionId).toBe("s1"));
    expect(claimSession).toHaveBeenCalledWith(REPO, expect.any(AbortSignal));
  });
});
