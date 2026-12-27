// eslint-disable-next-line no-restricted-imports -- useEffect: replaces iframes, a DOM-backed store outside React's tree
import { useCallback, useEffect } from "react";
import type { IframeSlot } from "./useIframePool.js";
import { useAnyListSessionRow } from "../components/ScheduledRunBanner.js";
import { useRepoStore } from "../stores/repo-store.js";
import { useSessionStore } from "../stores/session-store.js";
import { previewAllowAttribute } from "../utils/preview-permissions.js";

/**
 * What each preview frame may use, from the repository of the frame's OWN
 * session (docs/351-preview-browser-permissions).
 *
 * A browser applies `allow` only when a frame loads, so a slot whose value
 * changed is dropped, visible or not: that is what gives a permission, takes it
 * away, and ends a capture that is running. Call it before `usePreviewSlot`,
 * which makes the visible slot again in the same commit.
 */
export function useSlotPermissions({
  slots,
  sessionId,
  dropSlot,
}: {
  slots: Map<string, IframeSlot>;
  sessionId: string | undefined;
  dropSlot: (key: string) => void;
}): { activeRepoUrl: string | undefined; activeAllow: string } {
  const repos = useRepoStore((s) => s.repos);
  const known = useRepoStore((s) => s.sessionRepoUrls);
  const sessions = useSessionStore((s) => s.sessions);
  const activeRow = useAnyListSessionRow(sessionId && known[sessionId] !== undefined ? undefined : sessionId);

  // The live session list first: `known` holds what it said last, and any other
  // list can be older than that.
  const repoUrlOf = useCallback((id: string | undefined): string | undefined => {
    if (!id) return undefined;
    return sessions.find((s) => s.id === id)?.remoteUrl
      ?? known[id]
      ?? (activeRow?.id === id ? activeRow.remoteUrl : undefined);
  }, [sessions, known, activeRow]);

  const allowFor = useCallback(
    (repoUrl: string | undefined) => previewAllowAttribute(repos.find((r) => r.url === repoUrl)),
    [repos],
  );

  // eslint-disable-next-line no-restricted-syntax -- a frame takes a changed permission only when it is replaced
  useEffect(() => {
    const seen: Record<string, string> = {};
    for (const [key, slot] of slots) {
      // The repository's grants are for its own services.
      if (slot.hosted) continue;
      const id = key.slice(0, key.indexOf(":"));
      const repoUrl = repoUrlOf(id);
      if (repoUrl !== undefined && known[id] !== repoUrl) seen[id] = repoUrl;
      if (slot.allow !== allowFor(repoUrl)) dropSlot(key);
    }
    if (Object.keys(seen).length > 0) {
      useRepoStore.setState((s) => ({ sessionRepoUrls: { ...s.sessionRepoUrls, ...seen } }));
    }
  }, [slots, known, repoUrlOf, allowFor, dropSlot]);

  const activeRepoUrl = repoUrlOf(sessionId);
  return { activeRepoUrl, activeAllow: allowFor(activeRepoUrl) };
}
