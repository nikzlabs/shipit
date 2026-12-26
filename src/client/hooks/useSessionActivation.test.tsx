import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { renderHook, waitFor, cleanup, act } from "@testing-library/react";
import { useSessionActivation } from "./useSessionActivation.js";
import { useRepoStore } from "../stores/repo-store.js";
import { useSessionStore } from "../stores/session-store.js";
import { useSettingsStore } from "../stores/settings-store.js";
import { useIssuesStore } from "../stores/issues-store.js";
import { repoLabelToNewPath } from "../utils/repo-label.js";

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
  useRepoStore.setState({ claimSession: originalClaim, activeRepoUrl: undefined, sessionRepoUrls: {} });
  useSessionStore.setState({ sessionId: undefined });
  useIssuesStore.setState({ repoScope: null });
  window.history.replaceState(null, "", "/");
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

    useIssuesStore.setState({ repoScope: "https://github.com/acme/active" });
    useRepoStore.setState({ sessionRepoUrls: { s1: REPO } });
    rerender({ ready: true });
    await waitFor(() => expect(useSessionStore.getState().sessionId).toBe("s1"));
    expect(useIssuesStore.getState().repoScope).toBe(REPO);
    expect(claimSession).toHaveBeenCalledWith(REPO, expect.any(AbortSignal));
  });

  describe("the Issues tab, when a new session starts", () => {
    const OTHER = "https://github.com/acme/other";

    async function startNewSession(repoUrl: string) {
      claimSession.mockImplementation(async (url: string) => {
        useRepoStore.setState((s) => ({ sessionRepoUrls: { ...s.sessionRepoUrls, s1: url } }));
        return { sessionId: "s1", sessionDir: "/s1" };
      });
      const { result } = renderHook(() => useSessionActivation({
        urlSessionId: undefined,
        sessionId: undefined,
        isNewSessionRoute: false,
        newSessionRepoSlug: undefined,
        newSessionRepoUrl: undefined,
        newSessionRepoReady: false,
        bootstrapLoaded: true,
        reposLength: 1,
        disableAutoFix: vi.fn(),
        navigate: vi.fn(),
      }));
      window.history.replaceState(null, "", repoLabelToNewPath(repoUrl));
      await result.current.handleNewSessionForRepo(repoUrl);
      expect(useSessionStore.getState().sessionId).toBe("s1");
      expect(useIssuesStore.getState().repoScope).toBe(repoUrl);
      return [...useIssuesStore.getState().filters.priorities];
    }

    beforeEach(() => {
      useRepoStore.setState({ activeRepoUrl: OTHER, sessionRepoUrls: { draft: REPO } });
      useSessionStore.setState({ sessionId: "draft" });
      useIssuesStore.getState().clearFilters();
      useIssuesStore.getState().togglePriority("urgent");
    });

    it.each([["scoped", REPO], ["just loaded", null]])("keeps the filters within the repository (%s)", async (_name, repoScope) => {
      useIssuesStore.setState({ repoScope });
      expect(await startNewSession(REPO)).toEqual(["urgent"]);
    });

    it.each([["scoped", REPO], ["just loaded", null]])("clears them for another repository (%s)", async (_name, repoScope) => {
      useIssuesStore.setState({ repoScope });
      expect(await startNewSession(OTHER)).toEqual([]);
    });
  });
});

describe("useSessionActivation leaving a session for a new one", () => {
  it("drops the file chips of the session it leaves", async () => {
    claimSession.mockResolvedValue({ sessionId: "s2", sessionDir: "/s2" });
    useSessionStore.setState({ sessionId: "s1" });
    useSettingsStore.getState().addPendingFile("/uploads/shot.png");
    const { result } = renderHook(() => useSessionActivation({
      urlSessionId: "s1",
      sessionId: "s1",
      isNewSessionRoute: false,
      newSessionRepoSlug: undefined,
      newSessionRepoUrl: undefined,
      newSessionRepoReady: false,
      bootstrapLoaded: true,
      reposLength: 1,
      disableAutoFix: vi.fn(),
      navigate: vi.fn(),
    }));

    await act(async () => { await result.current.handleNewSessionForRepo(REPO); });

    expect(useSettingsStore.getState().pendingFiles).toEqual([]);
  });
});
