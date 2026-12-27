import type { MouseEvent, ReactNode } from "react";
import { usePrStore } from "../stores/pr-store.js";
import { useSessionStore } from "../stores/session-store.js";
import { splitPrRefs } from "../utils/pr-refs.js";
import { findSessionRow } from "../utils/session-rows.js";
import { revealWorkspaceTab } from "../utils/reveal-workspace-tab.js";

export interface PrSession {
  id: string;
  open: () => void;
}

/** Whether the session's PR tab shows this pull request: a session can have moved on to another one. */
function isInPrTab(url: string, sessionId: string | undefined): boolean {
  if (!sessionId || findSessionRow(useSessionStore.getState(), sessionId)?.kind) return false;
  const { cardBySession, statusBySession } = usePrStore.getState();
  const shown = cardBySession[sessionId]?.pr?.url ?? statusBySession[sessionId]?.prUrl;
  return shown?.toLowerCase() === url.toLowerCase();
}

/**
 * The pull request of `session`, by default the open one, opens in that session's PR tab. Any
 * other one opens on GitHub.
 */
export function PrLink({ url, session, onOpened, className = "underline underline-offset-2", children }: {
  url: string;
  session?: PrSession;
  /** The PR tab was opened, so what covers it can close. */
  onOpened?: () => void;
  className?: string;
  children: ReactNode;
}) {
  const handleClick = (e: MouseEvent) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey) return;
    if (!isInPrTab(url, session?.id ?? useSessionStore.getState().sessionId)) return;
    e.preventDefault();
    session?.open();
    revealWorkspaceTab("pr");
    onOpened?.();
  };
  return (
    <a href={url} target="_blank" rel="noopener noreferrer" onClick={handleClick} className={className}>
      {children}
    </a>
  );
}

/** Plain text in which every pull request it names is a link. */
export function TextWithPrLinks({ text, repoUrl, session, onOpened }: {
  text: string;
  repoUrl: string | undefined;
  session?: PrSession;
  onOpened?: () => void;
}) {
  return splitPrRefs(text, repoUrl).map((segment, i) => (
    segment.url
      ? <PrLink key={i} url={segment.url} session={session} onOpened={onOpened}>{segment.text}</PrLink>
      : segment.text
  ));
}
