import { SessionDiagnosticsPanel } from "../SessionDiagnosticsPanel.js";
import { useSessionStore } from "../../stores/session-store.js";
import {
  type ContainerHealth,
  formatIdleDuration,
  formatStaleness,
} from "./utils/healthState.js";

export interface DiagnosticsPanelProps {
  sessionId: string;
  health: ContainerHealth | null;
  diagnosticsOpen: boolean;
  onDiagnosticsOpenChange: (open: boolean) => void;
}

export function DiagnosticsPanel({
  sessionId,
  health,
  diagnosticsOpen,
  onDiagnosticsOpenChange,
}: DiagnosticsPanelProps) {
  const rescueState = useSessionStore((s) => s.rescueState);
  const setRescueState = useSessionStore((s) => s.setRescueState);
  const interruptError = useSessionStore((s) => s.interruptError);
  const setInterruptError = useSessionStore((s) => s.setInterruptError);
  const pauseNotice = useSessionStore((s) => s.pauseNotice);
  const setPauseNotice = useSessionStore((s) => s.setPauseNotice);
  const memoryExhausted = useSessionStore((s) => s.memoryExhausted);
  const setMemoryExhausted = useSessionStore((s) => s.setMemoryExhausted);

  const createError = health?.lastCreateError ?? null;

  return (
    <>
      {memoryExhausted && (
        <div
          role="status"
          className="px-3 py-1.5 border-t border-(--color-error)/40 bg-(--color-error)/10 flex items-center gap-2"
        >
          <span className="flex-1 text-(--color-text-primary)">
            <strong className="text-(--color-error)">Session disabled — agent container OOM-killed {memoryExhausted.countInWindow} times.</strong>
            <span className="ml-1 text-(--color-text-secondary)">
              Use <strong>Restart all</strong> to retry. Session memory is sized from host capacity; to give sessions more, raise <code className="px-1 rounded bg-(--color-surface-2)">DEFAULT_SESSION_MEMORY_MB</code> on the ShipIt host.
            </span>
          </span>
          <button
            type="button"
            onClick={() => setMemoryExhausted(null)}
            className="text-(--color-text-tertiary) hover:text-(--color-text-primary) text-xs"
          >
            Dismiss
          </button>
        </div>
      )}
      {pauseNotice && (
        <div
          role="status"
          className="px-3 py-1.5 border-t border-(--color-warning)/40 bg-(--color-warning)/10 flex items-center gap-2"
        >
          <span className="flex-1 text-(--color-text-primary)">
            {/* docs/284 — tier 1 kept the preview running, tier 2 did not.
                Saying "shut down to reclaim memory" for both would tell a user
                whose preview is still serving that it is gone. */}
            {pauseNotice.reason === "agent-reclaimed"
              ? pauseNotice.idleMs && pauseNotice.idleMs > 0
                ? `Agent container stopped after ${formatIdleDuration(pauseNotice.idleMs)} idle, to stay inside the memory budget. The preview is still running.`
                : "Agent container stopped to stay inside the memory budget. The preview is still running."
              : "Session container and preview services stopped to reclaim memory."}
            <span className="ml-1 text-(--color-text-secondary)">Your workspace is preserved — send a message to resume.</span>
          </span>
          <button
            type="button"
            onClick={() => setPauseNotice(null)}
            className="text-(--color-text-tertiary) hover:text-(--color-text-primary) text-xs"
          >
            Dismiss
          </button>
        </div>
      )}
      {interruptError && (
        <div
          role="status"
          className="px-3 py-1.5 border-t border-(--color-warning)/40 bg-(--color-warning)/10 flex items-center gap-2"
        >
          <span className="flex-1 text-(--color-text-primary) truncate" title={interruptError}>
            {interruptError}
          </span>
          <button
            type="button"
            onClick={() => setInterruptError(null)}
            className="text-(--color-text-tertiary) hover:text-(--color-text-primary) text-xs"
          >
            Dismiss
          </button>
        </div>
      )}
      {/* Shared by both restart actions, so the copy must stay neutral
          (docs/124-session-rescue-and-diagnostics). */}
      {rescueState?.phase === "failed" && (
        <div className="px-3 py-1.5 border-t border-(--color-border-secondary) bg-(--color-bg-tertiary) flex items-center gap-2">
          <span className="text-(--color-error) font-medium">
            Recovery failed{rescueState.reason ? ` (${rescueState.reason})` : ""}
          </span>
          {rescueState.message && (
            <span className="text-(--color-text-secondary) font-mono truncate">{rescueState.message}</span>
          )}
          <button
            type="button"
            onClick={() => {
              setRescueState(null);
              onDiagnosticsOpenChange(true);
            }}
            className="ml-auto text-(--color-text-primary) underline hover:text-(--color-text-secondary)"
          >
            Open diagnostics
          </button>
        </div>
      )}
      {/* `lastCreateError` is unbounded; cap it so it cannot take the log view's height.
          `tabIndex` makes the clipped text scrollable by keyboard. */}
      {createError && (
        <div className="px-3 py-1.5 border-t border-(--color-border-secondary) bg-(--color-bg-tertiary)">
          <div className="text-(--color-error) font-medium mb-0.5">
            Container creation failed
            {health?.lastCreateErrorAt && (
              <span className="font-normal text-(--color-text-tertiary) ml-1.5">
                ({formatStaleness(health.lastCreateErrorAt)})
              </span>
            )}
          </div>
          <div
            className="max-h-20 overflow-y-auto text-(--color-text-secondary) font-mono whitespace-pre-wrap break-all"
            tabIndex={0}
            role="group"
            aria-label="Container creation error detail"
            data-testid="container-create-error"
          >
            {createError}
          </div>
        </div>
      )}
      <SessionDiagnosticsPanel
        sessionId={sessionId}
        open={diagnosticsOpen}
        onOpenChange={onDiagnosticsOpenChange}
      />
    </>
  );
}
