import { useSessionStore } from "../stores/session-store.js";

/** The name of a session, which opens it. Plain text when the session is not in the list any more. */
export function SessionLink({ sessionId, title, onOpen, className = "text-(--color-text-link) hover:underline" }: {
  sessionId: string;
  title: string;
  onOpen: ((sessionId: string) => void) | undefined;
  className?: string;
}) {
  const known = useSessionStore((s) => s.sessions.some((row) => row.id === sessionId));
  if (!known || !onOpen) return <>{title}</>;
  return (
    <button type="button" onClick={() => onOpen(sessionId)} className={`min-w-0 break-words text-left ${className}`}>
      {title}
    </button>
  );
}
