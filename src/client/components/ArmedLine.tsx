import { useState } from "react";
import { GitMergeIcon, GitPullRequestIcon, TimerIcon, TreeStructureIcon } from "@phosphor-icons/react";
import { ICON_SIZE } from "../design-tokens.js";
import { Button } from "./ui/button.js";
import { Dialog, DialogContent, DialogTitle } from "./ui/dialog.js";
import { WithTooltip } from "./ui/tooltip.js";
import { PrLink } from "./PrLink.js";
import { SessionLink } from "./SessionLink.js";
import { useDisarm } from "../hooks/useDisarm.js";
import { useSessionStore } from "../stores/session-store.js";
import { formatCountdown, formatTimerTime } from "../utils/timer-time.js";
import type { ArmedItem, ArmedItemKind } from "../../server/shared/types.js";

const KIND_ICON: Record<ArmedItemKind, typeof TimerIcon> = {
  timer: TimerIcon,
  "self-merge": GitMergeIcon,
  "child-merge": TreeStructureIcon,
  "auto-merge": GitPullRequestIcon,
};

/**
 * docs/354-session-timers req 6 — one thing that the agent armed: icon, name, grey detail, time,
 * Disarm. "Disarm" is a word and not an ✕, which would read as "hide this line".
 */
export function ArmedLine({ item, now, onOpenSession }: {
  item: ArmedItem;
  now: number;
  onOpenSession?: (sessionId: string) => void;
}) {
  const sessionId = useSessionStore((s) => s.sessionId);
  const disarm = useDisarm();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The browser's "Agent running": a turn, or background work (`isAgentWorking` on the server).
  const childWorking = useSessionStore((s) => !!item.session
    && (s.activeRunnerSessions.has(item.session.id) || s.backgroundTaskSessions.has(item.session.id)));
  const Icon = KIND_ICON[item.kind];
  // Nothing fires until an idle child is given more work and opens a PR.
  const idleChild = item.nextPr === true && !childWorking;
  const detail = item.dueAt
    ? `timer · ${formatTimerTime(item.dueAt, now)}`
    : item.nextPr ? `${item.detail ?? "no PR yet"} · child ${childWorking ? "working" : "idle"}` : item.detail ?? "";
  const hint = idleChild ? "Nothing fires until the child gets more work and opens a PR." : undefined;
  const detailColor = error ? "text-(--color-error)" : idleChild ? "text-(--color-warning)" : "text-(--color-text-tertiary)";
  const countdown = item.dueAt ? formatCountdown(item.dueAt, now) : null;

  const handleDisarm = async (): Promise<void> => {
    if (!sessionId || busy) return;
    setBusy(true);
    setError(null);
    try {
      if (!(await disarm(sessionId, item.kind, item.id))) setError("it was not armed at that moment");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
    setBusy(false);
  };

  return (
    <>
      <div
        data-testid="armed-line"
        data-kind={item.kind}
        className="flex h-[22px] min-w-0 shrink-0 items-center gap-[7px] rounded-md px-2 text-xs transition-[background-color] duration-(--duration-fast) hover:bg-(--color-bg-hover)"
      >
        <WithTooltip
          side="top"
          label={
            <div className="max-w-[420px]">
              <div className="font-semibold">{item.title}{countdown ? ` · ${countdown}` : ""}</div>
              <div className="text-(--color-text-tertiary)">{detail}</div>
              {hint && <div className="text-(--color-warning)">{hint}</div>}
            </div>
          }
        >
          <button type="button" onClick={() => setOpen(true)} className="flex h-full min-w-0 flex-1 items-center gap-[7px] text-left">
            <span className={`flex shrink-0 ${item.kind === "timer" ? "text-(--color-accent)" : "text-(--color-pr)"}`}>
              <Icon size={ICON_SIZE.XS} />
            </span>
            <span className="min-w-10 shrink truncate text-(--color-text-primary)">{item.title}</span>
            <span data-testid="armed-detail" className={`min-w-0 flex-1 basis-0 truncate ${detailColor}`}>
              {error ? `couldn't disarm: ${error}` : detail}
            </span>
            {countdown && <span className="shrink-0 text-[11px] tabular-nums text-(--color-text-tertiary)">{countdown}</span>}
          </button>
        </WithTooltip>
        <button
          type="button"
          disabled={busy}
          aria-label={`Disarm: ${item.title}`}
          onClick={() => void handleDisarm()}
          className="shrink-0 rounded-[5px] px-1.5 text-[11px] text-(--color-text-secondary) transition-[color,background-color] duration-(--duration-fast) hover:bg-(--color-error-subtle) hover:text-(--color-error) disabled:opacity-50"
        >
          Disarm
        </button>
      </div>
      {open && (
        <ArmedItemDialog
          item={item}
          detail={detail}
          hint={hint}
          now={now}
          busy={busy}
          error={error}
          onDisarm={() => void handleDisarm()}
          onOpenSession={onOpenSession}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  );
}

function ArmedItemDialog({ item, detail, hint, now, busy, error, onDisarm, onOpenSession, onClose }: {
  item: ArmedItem;
  detail: string;
  hint: string | undefined;
  now: number;
  busy: boolean;
  error: string | null;
  onDisarm: () => void;
  onOpenSession: ((sessionId: string) => void) | undefined;
  onClose: () => void;
}) {
  const { pr, session } = item;
  const prText = pr && `#${pr.number}${pr.title ? ` ${pr.title}` : ""}`;
  const openSession = onOpenSession && ((id: string) => { onClose(); onOpenSession(id); });
  // Without a timer in the list nothing ticks, and `now` can be days old.
  const [openedAt] = useState(() => Date.now());
  const at = Math.max(now, openedAt);
  return (
    <Dialog open onOpenChange={(isOpen) => { if (!isOpen) onClose(); }}>
      <DialogContent data-testid="armed-dialog" className="flex w-[min(92vw,460px)] flex-col gap-3 p-5 text-sm">
        <DialogTitle className="pr-10 text-base">{item.title}</DialogTitle>
        <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1">
          {item.dueAt
            ? <Row name="Wakes at">{formatTimerTime(item.dueAt, at)}, {formatCountdown(item.dueAt, at)}</Row>
            : <Row name="What">{detail}{hint && <div className="text-(--color-warning)">{hint}</div>}</Row>}
          <Row name="Set at">{formatTimerTime(item.armedAt, at)}</Row>
          {session && (
            <Row name="Session">
              <SessionLink
                sessionId={session.id}
                title={session.title}
                onOpen={openSession}
              />
            </Row>
          )}
          {pr && (
            <Row name="Pull request">
              {pr.url
                ? (
                  <PrLink
                    url={pr.url}
                    session={session && openSession && { id: session.id, open: () => openSession(session.id) }}
                    onOpened={onClose}
                    className="text-(--color-text-link) hover:underline"
                  >
                    {prText}
                  </PrLink>
                )
                : prText}
            </Row>
          )}
        </dl>
        {item.note && (
          <div className="max-h-[50vh] overflow-y-auto whitespace-pre-wrap break-words rounded-lg border border-(--color-border-primary) bg-(--color-bg-secondary) px-3 py-2.5 text-(--color-text-secondary)">
            {item.note}
          </div>
        )}
        {error && <p className="text-xs text-(--color-error)">Couldn't disarm: {error}</p>}
        <div className="flex justify-end gap-2">
          <Button variant="secondary" className="text-(--color-error)" disabled={busy} onClick={onDisarm}>Disarm</Button>
          <Button variant="secondary" onClick={onClose}>Close</Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function Row({ name, children }: { name: string; children: React.ReactNode }) {
  return (
    <>
      <dt className="text-(--color-text-tertiary)">{name}</dt>
      <dd className="min-w-0 break-words text-(--color-text-primary)">{children}</dd>
    </>
  );
}
