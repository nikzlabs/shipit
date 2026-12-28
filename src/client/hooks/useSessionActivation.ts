// eslint-disable-next-line no-restricted-imports -- useEffect: URL/route sync (browser navigation is external), session claim (AbortController cleanup)
import { useEffect, useRef, useCallback } from "react";
import type { NavigateFunction } from "react-router-dom";
import type { SessionInfo } from "../../server/shared/types.js";
import { useSessionStore } from "../stores/session-store.js";
import { useFileStore } from "../stores/file-store.js";
import { useSettingsStore } from "../stores/settings-store.js";
import { useUiStore } from "../stores/ui-store.js";
import { useRepoStore } from "../stores/repo-store.js";
import { resumeSessionInternal, resetSessionState, scopeIssuesOnLeave, scopeIssuesToSession } from "../stores/actions/session-actions.js";
import { repoLabelToNewPath, shouldAdoptClaimedSession } from "../utils/repo-label.js";

/**
 * Route-to-session sync and new-session claims. The effects are race-sensitive: do not reorder
 * them or change their dependencies.
 */
export function useSessionActivation(params: {
  urlSessionId: string | undefined;
  sessionId: string | undefined;
  isNewSessionRoute: boolean;
  newSessionRepoSlug: string | undefined;
  newSessionRepoUrl: string | undefined;
  /** False while the repository is cloning, or after its clone failed: the claim would be refused. */
  newSessionRepoReady: boolean;
  bootstrapLoaded: boolean;
  reposLength: number;
  disableAutoFix: () => void;
  navigate: NavigateFunction;
}): {
  handleNewSessionForRepo: (repoUrl: string, opts?: { preserveMobileView?: boolean }) => Promise<void>;
  handleNewSessionShortcut: () => void;
  handleQuickSessionCreated: (session: SessionInfo) => void;
} {
  const {
    urlSessionId,
    sessionId,
    isNewSessionRoute,
    newSessionRepoSlug,
    newSessionRepoUrl,
    newSessionRepoReady,
    bootstrapLoaded,
    reposLength,
    disableAutoFix,
    navigate,
  } = params;

  const claimAbortRef = useRef<AbortController | null>(null);
  const previousNewSessionRouteRef = useRef<string | undefined>(undefined);

  // eslint-disable-next-line no-restricted-syntax -- existing usage; mount-only, because a later run would reopen the templates panel
  useEffect(() => {
    if (urlSessionId) {
      useSessionStore.getState().setSessionId(urlSessionId);
      useFileStore.getState().restoreUploads(urlSessionId);
    }
    if (!urlSessionId && !isNewSessionRoute) {
      useUiStore.getState().setShowTemplates(true);
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps -- mount-only by design — the URL->store sync for later changes is the separate effect below
  }, []);

  // A late claim can set the store after the route has moved on; the URL must win, so keep
  // `sessionId` in the dependencies.
  // eslint-disable-next-line no-restricted-syntax -- existing usage
  useEffect(() => {
    const newSessionRouteKey = isNewSessionRoute ? newSessionRepoSlug : undefined;
    if (newSessionRouteKey && previousNewSessionRouteRef.current !== newSessionRouteKey) {
      previousNewSessionRouteRef.current = newSessionRouteKey;
      if (sessionId) {
        scopeIssuesOnLeave(sessionId);
        useSessionStore.getState().setSessionId(undefined);
        resetSessionState(newSessionRepoUrl);
        disableAutoFix();
      }
      return;
    }
    if (!newSessionRouteKey) {
      previousNewSessionRouteRef.current = undefined;
    }

    if (urlSessionId && urlSessionId !== sessionId) {
      resumeSessionInternal(urlSessionId);
      disableAutoFix();
    } else if (!urlSessionId && !isNewSessionRoute && sessionId) {

      useSessionStore.getState().setSessionId(undefined);
      resetSessionState();
      disableAutoFix();
      useUiStore.getState().setShowTemplates(true);
    }
  }, [urlSessionId, sessionId, isNewSessionRoute, newSessionRepoSlug, newSessionRepoUrl, disableAutoFix]);

  // eslint-disable-next-line no-restricted-syntax -- existing usage
  useEffect(() => {
    if (!isNewSessionRoute || !newSessionRepoUrl || !newSessionRepoReady || sessionId) return;
    const ac = new AbortController();
    void (async () => {
      const result = await useRepoStore.getState().claimSession(newSessionRepoUrl, ac.signal);
      if (result && !ac.signal.aborted) {
        useSessionStore.getState().setSessionId(result.sessionId);
        useFileStore.getState().restoreUploads(result.sessionId);
        useSettingsStore.getState().restorePendingFiles(result.sessionId);
        scopeIssuesToSession(result.sessionId);
      }
    })();
    return () => ac.abort();
  }, [isNewSessionRoute, newSessionRepoUrl, newSessionRepoReady, sessionId]);

  // eslint-disable-next-line no-restricted-syntax -- existing usage
  useEffect(() => {
    if (isNewSessionRoute && !newSessionRepoUrl && bootstrapLoaded && reposLength > 0) {
      void navigate("/", { replace: true });
    }
  }, [isNewSessionRoute, newSessionRepoUrl, bootstrapLoaded, reposLength, navigate]);

  const handleNewSessionForRepo = useCallback(
    async (repoUrl: string, opts?: { preserveMobileView?: boolean }) => {

      claimAbortRef.current?.abort();
      const ac = new AbortController();
      claimAbortRef.current = ac;

      scopeIssuesOnLeave(useSessionStore.getState().sessionId);
      useSessionStore.getState().setSessionId(undefined);
      resetSessionState(repoUrl);
      useUiStore.getState().setShowTemplates(false);
      // On mobile, land in the chat panel, not behind the session drawer.
      if (!opts?.preserveMobileView) {
        useUiStore.getState().setMobileSidebarOpen(false);
        useUiStore.getState().setMobilePanel("chat");
      }

      void navigate(repoLabelToNewPath(repoUrl));

      const result = await useRepoStore.getState().claimSession(repoUrl, ac.signal);

      if (
        shouldAdoptClaimedSession({
          claimed: !!result,
          aborted: ac.signal.aborted,
          currentPathname: window.location.pathname,
          repoUrl,
        })
      ) {
        useSessionStore.getState().setSessionId(result!.sessionId);
        useFileStore.getState().restoreUploads(result!.sessionId);
        useSettingsStore.getState().restorePendingFiles(result!.sessionId);
      }
    },
    [navigate],
  );

  const handleNewSessionShortcut = useCallback(() => {
    const session = useSessionStore.getState();
    const currentRepo = session.sessions.find((s) => s.id === session.sessionId)?.remoteUrl;
    const repo = currentRepo ?? useRepoStore.getState().activeRepoUrl;
    if (repo) {
      void handleNewSessionForRepo(repo);
    } else {
      void navigate("/");
    }
  }, [handleNewSessionForRepo, navigate]);

  // `skipReuse: true`, so the server always mints a fresh session and never

  // bug is exactly what `skipReuse` fixes). The returned id therefore never

  const handleQuickSessionCreated = useCallback(
    (session: SessionInfo) => {
      if (isNewSessionRoute && session.id === useSessionStore.getState().sessionId) {
        void navigate(`/session/${session.id}`, { replace: true });
      }
    },
    [isNewSessionRoute, navigate],
  );

  return { handleNewSessionForRepo, handleNewSessionShortcut, handleQuickSessionCreated };
}
