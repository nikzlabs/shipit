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
  activeSlotKey,
  sessionId,
  newSessionRepoUrl,
  dropSlot,
}: {
  slots: Map<string, IframeSlot>;
  activeSlotKey: string | null;
  sessionId: string | undefined;
  newSessionRepoUrl: string | undefined;
  dropSlot: (key: string) => void;
}): { activeRepoUrl: string | undefined; activeAllow: string } {
  const repos = useRepoStore((s) => s.repos);
  const sessions = useSessionStore((s) => s.sessions);
  const allSessions = useSessionStore((s) => s.allSessions);
  const activeRow = useAnyListSessionRow(sessionId);

  // A session can leave every list while its frame is kept, so the repository
  // recorded on the slot stands in for a missing row. A session with no message
  // yet is in no list at all; the new-session page knows its repository.
  const activeRepoUrl = activeRow
    ? activeRow.remoteUrl || undefined
    : (activeSlotKey ? slots.get(activeSlotKey)?.repoUrl : undefined) ?? newSessionRepoUrl;

  const allowFor = useCallback(
    (repoUrl: string | undefined) => previewAllowAttribute(repos.find((r) => r.url === repoUrl)),
    [repos],
  );

  // eslint-disable-next-line no-restricted-syntax -- a frame takes a changed permission only when it is replaced
  useEffect(() => {
    for (const [key, slot] of slots) {
      const id = key.slice(0, key.indexOf(":"));
      const row = sessions.find((s) => s.id === id) ?? allSessions.find((s) => s.id === id);
      const repoUrl = key === activeSlotKey
        ? activeRepoUrl
        : row ? row.remoteUrl || undefined : slot.repoUrl;
      if (slot.allow !== allowFor(repoUrl)) dropSlot(key);
    }
  }, [slots, sessions, allSessions, activeSlotKey, activeRepoUrl, allowFor, dropSlot]);

  return { activeRepoUrl, activeAllow: allowFor(activeRepoUrl) };
}
