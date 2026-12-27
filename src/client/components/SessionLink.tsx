/** The name of a session, which opens it. The session lists are partial, so absence from them does not disable it. */
export function SessionLink({ sessionId, title, onOpen, className = "text-(--color-text-link) hover:underline" }: {
  sessionId: string;
  title: string;
  onOpen: ((sessionId: string) => void) | undefined;
  className?: string;
}) {
  if (!onOpen) return <>{title}</>;
  return (
    <button type="button" onClick={() => onOpen(sessionId)} className={`min-w-0 break-words text-left ${className}`}>
      {title}
    </button>
  );
}
