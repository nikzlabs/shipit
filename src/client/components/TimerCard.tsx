/**
 * The card of one timer that the agent set (docs/354-session-timers req 9). It stays in the
 * chat and says how the timer ended.
 */
import { useState } from "react";
import { BellSlashIcon, CheckCircleIcon, TimerIcon, WarningIcon } from "@phosphor-icons/react";
import { ICON_SIZE } from "../design-tokens.js";
import { Button } from "./ui/button.js";
import { useDisarm } from "../hooks/useDisarm.js";
import { formatTimerTime } from "../utils/timer-time.js";
import type { TimerCard as TimerCardData } from "../../server/shared/types.js";

/** Up to this the card calls it on time: ShipIt looks every 30 seconds, and a container has to start. */
const LATE_AFTER_MS = 2 * 60_000;

type DisarmState = { phase: "idle" | "busy" | "stale" } | { phase: "failed"; error: string };

interface Look {
  label: string;
  when: string;
  tone: string;
  icon: typeof TimerIcon;
  hint?: string;
}

function lookOf(card: TimerCardData, now: number): Look {
  const due = formatTimerTime(card.dueAt, now);
  switch (card.ended) {
    case "fired": {
      const endedAt = card.endedAt ?? card.dueAt;
      const woke = formatTimerTime(endedAt, now);
      return Date.parse(endedAt) - Date.parse(card.dueAt) >= LATE_AFTER_MS
        ? { label: "Timer fired late", when: `Due at ${due}, woke at ${woke}`, tone: "text-(--color-warning)", icon: WarningIcon }
        : { label: "Timer fired", when: `Woke at ${woke}`, tone: "text-(--color-success)", icon: CheckCircleIcon };
    }
    case "disarmed":
      return {
        label: "Timer disarmed",
        when: `Was set for ${due}`,
        tone: "text-(--color-text-tertiary)",
        icon: BellSlashIcon,
        hint: "The agent learns of this with its next turn.",
      };
    case "cancelled":
      return {
        label: "Timer cancelled by the agent",
        when: `Was set for ${due}`,
        tone: "text-(--color-text-tertiary)",
        icon: BellSlashIcon,
      };
    case undefined:
      return { label: "Timer set", when: `Wakes at ${due}`, tone: "text-(--color-accent)", icon: TimerIcon };
  }
}

export function TimerCard({ card, sessionId }: { card: TimerCardData; sessionId: string }) {
  const disarm = useDisarm();
  const [state, setState] = useState<DisarmState>({ phase: "idle" });
  const [now] = useState(() => Date.now());
  const look = lookOf(card, now);
  const Icon = look.icon;

  const handleDisarm = async (): Promise<void> => {
    setState({ phase: "busy" });
    try {
      // On success the server sends the card again, ended.
      setState({ phase: (await disarm(sessionId, "timer", card.timerId)) ? "busy" : "stale" });
    } catch (err) {
      setState({ phase: "failed", error: err instanceof Error ? err.message : String(err) });
    }
  };

  const hint = look.hint
    ?? (card.ended ? undefined
      : state.phase === "stale" ? "This timer is not armed any more."
      : state.phase === "failed" ? `Couldn't disarm: ${state.error}`
      : undefined);

  return (
    <div
      data-testid="timer-card"
      {...(card.ended ? { "data-ended": card.ended } : {})}
      className="flex items-start gap-2 rounded-lg border border-(--color-border-secondary) bg-(--color-bg-secondary) px-3 py-2.5 text-xs"
    >
      <span className={`mt-0.5 shrink-0 ${look.tone}`}>
        <Icon size={ICON_SIZE.SM} />
      </span>
      <div className="min-w-0 flex-1">
        <div className="text-[10px] font-medium uppercase tracking-wide text-(--color-text-tertiary)">{look.label}</div>
        <div className="font-medium text-(--color-text-primary)">{look.when}</div>
        <div className="mt-1 whitespace-pre-wrap break-words text-(--color-text-secondary)">{card.note}</div>
        {hint && <div className="mt-1 text-[11px] text-(--color-text-tertiary)">{hint}</div>}
      </div>
      {!card.ended && state.phase !== "stale" && (
        <Button
          variant="ghost"
          size="sm"
          className="shrink-0"
          disabled={state.phase === "busy"}
          aria-label={`Disarm the timer for ${formatTimerTime(card.dueAt, now)}`}
          onClick={() => void handleDisarm()}
        >
          Disarm
        </Button>
      )}
    </div>
  );
}
