import type { MouseEvent, ReactNode } from "react";
import { usePrStore } from "../stores/pr-store.js";
import { useSessionStore } from "../stores/session-store.js";
import { splitPrRefs } from "../utils/pr-refs.js";
import { revealWorkspaceTab } from "../utils/reveal-workspace-tab.js";

/** The same condition as the PR tab of the open session (`App.tsx`). */
function isInPrTab(url: string): boolean {
  const { sessionId, sessions } = useSessionStore.getState();
  if (!sessionId || sessions.find((s) => s.id === sessionId)?.kind) return false;
  const card = usePrStore.getState().cardBySession[sessionId];
  return (card?.phase === "open" || card?.phase === "merged" || card?.phase === "closed")
    && card.pr?.url.toLowerCase() === url.toLowerCase();
}

/** The open session's own pull request opens in the PR tab; any other one opens on GitHub. */
export function PrLink({ url, onOpened, className = "underline underline-offset-2", children }: {
  url: string;
  /** The PR tab was opened, so what covers it can close. */
  onOpened?: () => void;
  className?: string;
  children: ReactNode;
}) {
  const handleClick = (e: MouseEvent) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || !isInPrTab(url)) return;
    e.preventDefault();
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
export function TextWithPrLinks({ text, repoUrl }: { text: string; repoUrl: string | undefined }) {
  return splitPrRefs(text, repoUrl).map((segment, i) => (
    segment.url ? <PrLink key={i} url={segment.url}>{segment.text}</PrLink> : segment.text
  ));
}
