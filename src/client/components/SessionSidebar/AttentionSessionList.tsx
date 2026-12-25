import { useMemo, useState } from "react";
import { BellRingingIcon, ClockIcon, type Icon } from "@phosphor-icons/react";
import { ICON_SIZE } from "../../design-tokens.js";
import { parseRepoName } from "../../utils/repo-label.js";
import { scheduleNeedsYou } from "../../stores/schedule-store.js";
import { ATTENTION_MARKER_STYLE, SessionItem } from "./SessionItem.js";
import type { IssueRuleView, ScheduleView, SessionInfo } from "../../../server/shared/types.js";

interface AttentionSessionListProps {

  sessions: SessionInfo[];

  attentionIds: Set<string>;
  /** Every schedule: one whose start failed is a row of its own (docs/324-scheduled-sessions req 31). */
  schedules: ScheduleView[];
  onOpenSchedule: (scheduleId: string) => void;
  /** One that cannot read its tracker or start a session is a row of its own (docs/350-issue-event-triggers req 19). */
  issueRules: IssueRuleView[];
  onOpenIssueRules: () => void;
  currentSessionId: string | undefined;
  onResume: (sessionId: string) => void;
  onSelectCurrent?: () => void;
  onArchive?: (sessionId: string) => void;
  isTouch?: boolean;
}

type AttentionRow =
  | { kind: "session"; key: string; session: SessionInfo }
  | { kind: "schedule"; key: string; schedule: ScheduleView }
  | { kind: "rule"; key: string; rule: IssueRuleView };

/** Schedule ids and session ids share the order list, so a schedule's key says what it is. */
const scheduleKey = (scheduleId: string) => `schedule:${scheduleId}`;
const ruleKey = (ruleId: string) => `rule:${ruleId}`;

/**
 * docs/260-attention-sidebar-view reqs 7, 8: rows never move while the view is open. Later
 * arrivals are appended (a `createdAt` sort would insert them), and a settled row keeps its
 * slot, dimmed, until the view unmounts. A session or schedule that is gone from its list is
 * dropped at once.
 */
export function AttentionSessionList({
  sessions,
  attentionIds,
  schedules,
  onOpenSchedule,
  issueRules,
  onOpenIssueRules,
  currentSessionId,
  onResume,
  onSelectCurrent,
  onArchive,
  isTouch,
}: AttentionSessionListProps) {

  // Adjusted during render, not in a ref or an effect: an abandoned render's `setOrder` is
  // discarded with it, and an effect would paint the list once without a row that qualifies.
  const [order, setOrder] = useState<string[]>([]);
  const needing = useMemo(
    () => new Set([
      ...attentionIds,
      ...schedules.filter(scheduleNeedsYou).map((s) => scheduleKey(s.id)),
      ...issueRules.filter((r) => r.needsUserReason).map((r) => ruleKey(r.id)),
    ]),
    [attentionIds, schedules, issueRules],
  );
  const arrived = [...needing].filter((key) => !order.includes(key));
  if (arrived.length > 0) {
    const createdAt = new Map([
      ...sessions.map((s) => [s.id, s.createdAt ?? ""] as const),
      ...schedules.map((s) => [scheduleKey(s.id), s.createdAt] as const),
      ...issueRules.map((r) => [ruleKey(r.id), r.createdAt] as const),
    ]);

    arrived.sort((a, b) => (createdAt.get(b) ?? "").localeCompare(createdAt.get(a) ?? ""));
    setOrder([...order, ...arrived]);
  }

  const listed = useMemo(() => {
    const byKey = new Map<string, AttentionRow>([
      ...sessions.map((session) => [session.id, { kind: "session", key: session.id, session }] as const),
      ...schedules.map((schedule) => {
        const key = scheduleKey(schedule.id);
        return [key, { kind: "schedule", key, schedule }] as const;
      }),
      ...issueRules.map((rule) => {
        const key = ruleKey(rule.id);
        return [key, { kind: "rule", key, rule }] as const;
      }),
    ]);
    return order.map((key) => byKey.get(key)).filter((row): row is AttentionRow => row !== undefined);
  }, [sessions, schedules, issueRules, order]);

  if (listed.length === 0) {
    return (
      <div className="flex flex-col items-center justify-center gap-1 px-4 py-8">
        <p className="text-xs text-(--color-text-tertiary) text-center">Nothing needs you.</p>
        <p className="text-[11px] text-(--color-text-tertiary) text-center opacity-70">
          Sessions appear here when the next move is yours.
        </p>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-0.5">
      {listed.map((row) => (
        <div key={row.key} className={needing.has(row.key) ? "" : "opacity-60"}>
          {row.kind === "session" ? (
            <SessionItem
              session={row.session}
              isCurrent={row.session.id === currentSessionId}
              onResume={onResume}
              onSelectCurrent={onSelectCurrent}
              onArchive={onArchive}

              repoLabel={row.session.remoteUrl ? parseRepoName(row.session.remoteUrl) : undefined}
              isTouch={isTouch}
            />
          ) : row.kind === "schedule" ? (
            <SettingsAttentionItem
              icon={ClockIcon}
              name={row.schedule.name}
              tag="schedule"
              reason={row.schedule.needsUserReason}
              title={row.schedule.needsUserReason && `Could not start: ${row.schedule.needsUserReason}`}
              onOpen={() => onOpenSchedule(row.schedule.id)}
              testId="schedule-attention-item"
            />
          ) : (
            <SettingsAttentionItem
              icon={BellRingingIcon}
              name={row.rule.name}
              tag="issue rule"
              reason={row.rule.needsUserReason}
              title={row.rule.needsUserReason}
              onOpen={onOpenIssueRules}
              testId="issue-rule-attention-item"
            />
          )}
        </div>
      ))}
    </div>
  );
}

/**
 * A schedule or an issue rule that needs the user, in the shape of a `SessionItem` row: the same two lines, the
 * marker while it needs the user. The second line keeps its tag after the reason clears, so a
 * settled row keeps its height and no row below it moves (req 7).
 */
function SettingsAttentionItem({ icon: Icon, name, tag, reason, title, onOpen, testId }: {
  icon: Icon;
  name: string;
  tag: string;
  reason: string | undefined;
  title: string | undefined;
  onOpen: () => void;
  testId: string;
}) {
  return (
    <button
      type="button"
      onClick={onOpen}
      className="flex w-[calc(100%-0.5rem)] items-start gap-1.5 rounded mx-1 px-2 py-1.5 text-left text-xs text-(--color-text-secondary) transition-colors hover:bg-(--color-bg-hover) hover:text-(--color-text-primary)"
      style={reason ? ATTENTION_MARKER_STYLE : undefined}
      title={title}
      data-testid={testId}
    >
      <span
        className={`w-5 h-5 rounded-md flex items-center justify-center shrink-0 border border-(--color-border-secondary) ${
          reason ? "bg-(--color-warning-subtle) text-(--color-warning)" : "bg-(--color-bg-tertiary) text-(--color-text-tertiary)"
        }`}
      >
        <Icon size={ICON_SIZE.SM} />
      </span>
      <span className="flex-1 min-w-0">
        <p className="truncate leading-snug">{name}</p>
        <span className="flex items-center gap-1.5 mt-0.5">
          <span className="text-[9px] font-semibold uppercase tracking-wide text-(--color-text-tertiary) border border-(--color-border-secondary) rounded px-1 leading-tight shrink-0">
            {tag}
          </span>
          {reason && <span className="truncate text-[10px] text-(--color-text-tertiary)">{reason}</span>}
        </span>
      </span>
    </button>
  );
}
