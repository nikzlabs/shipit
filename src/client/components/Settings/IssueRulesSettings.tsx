// eslint-disable-next-line no-restricted-imports -- useEffect: read the rules if no connection has yet (external system sync)
import { useEffect, useState } from "react";
import { PauseIcon, PlayCircleIcon, TrashIcon, WarningIcon } from "@phosphor-icons/react";
import { ICON_SIZE } from "../../design-tokens.js";
import { describeIssueEvent, describeIssueFilters } from "../../../server/shared/issue-rule-describe.js";
import { START_PARAM_LABELS } from "../../../server/shared/session-start-labels.js";
import { parseRepoLabel } from "../../utils/repo-label.js";
import { formatRelativeDate } from "../../utils/dates.js";
import { changeIssueRule, useIssueRuleStore } from "../../stores/issue-rule-store.js";
import { useUiStore } from "../../stores/ui-store.js";
import type { IssueRuleActivity, IssueRuleStart, IssueRuleView, SessionStartParams } from "../../../server/shared/types.js";
import { PromptText } from "../ScheduleProposalCard.js";
import { Badge } from "../ui/badge.js";
import { Button } from "../ui/button.js";

const KIND = { github: "GitHub", linear: "Linear" } as const;

function scrollOnce(el: HTMLElement | null): void {
  if (!el || !useIssueRuleStore.getState().scrollToRules) return;
  useIssueRuleStore.setState({ scrollToRules: false });
  el.scrollIntoView?.({ block: "start" });
}

/** docs/350-issue-event-triggers req 21. A rule is made and changed by asking the agent (req 20), so there is no "New" control. */
export function IssueRulesSettings({ onOpenSession }: { onOpenSession?: ((sessionId: string) => void) | undefined }) {
  const rules = useIssueRuleStore((s) => s.rules);
  const loaded = useIssueRuleStore((s) => s.loaded);

  // eslint-disable-next-line no-restricted-syntax -- external system sync: the server connection reads them, but may not have yet
  useEffect(() => {
    if (!useIssueRuleStore.getState().loaded) void useIssueRuleStore.getState().load();
  }, []);

  return (
    <div ref={scrollOnce} className="flex flex-col gap-3" data-testid="issue-rules-settings">
      <p className="text-xs text-(--color-text-secondary)">
        With a rule, a new comment, label or status on an issue wakes the session attached to it, or starts one.
        Only what the accounts on the rule do counts. To set one up or change it, ask the agent in a session of
        that repository; you confirm it on a card.
      </p>
      {loaded && rules.length === 0 ? (
        <p
          className="rounded-md border border-dashed border-(--color-border-secondary) p-4 text-center text-sm text-(--color-text-secondary)"
          data-testid="issue-rules-empty"
        >
          No rules yet. Ask the agent — for example, &ldquo;Wake this session when I answer on its issue.&rdquo;
        </p>
      ) : (
        rules.map((rule) => <RuleCard key={rule.id} rule={rule} onOpenSession={onOpenSession} />)
      )}
    </div>
  );
}

function RuleCard({ rule, onOpenSession }: { rule: IssueRuleView; onOpenSession?: ((sessionId: string) => void) | undefined }) {
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const { name, start } = rule;
  const filters = describeIssueFilters(rule.filters);

  const act = async (action: "pause" | "resume" | "delete") => {
    setBusy(true);
    try {
      await changeIssueRule(action, rule.id);
    } catch (err) {
      useUiStore.getState().setToast({ message: err instanceof Error ? err.message : `Failed to ${action} the rule`, variant: "error" });
    } finally {
      setBusy(false);
      setConfirming(false);
    }
  };

  return (
    <section className="rounded-md border border-(--color-border-secondary) p-3" data-testid={`issue-rule-${rule.id}`}>
      <div className="flex flex-wrap items-start gap-2">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h4 className="truncate text-sm font-medium text-(--color-text-primary)">{name}</h4>
            {!rule.enabled && <Badge className="px-1.5 text-[10px]">Paused</Badge>}
          </div>
          <p className="mt-0.5 text-xs text-(--color-text-secondary)">
            {parseRepoLabel(rule.repoUrl)} · reads {rule.trackers.map((t) => t.name ?? t.key).join(", ")}
          </p>
          <p className="mt-0.5 text-xs text-(--color-text-secondary)">
            {describeIssueEvent(rule.event)} by {rule.accounts.map((a) => `${a.name} (${KIND[a.kind]})`).join(", ")}
            {filters && `, on an issue with ${filters}`}
          </p>
          <p className="mt-0.5 text-xs text-(--color-text-secondary)">
            {start
              ? `Wakes the attached session, or starts one. At most ${start.maxWorking} at work at once.`
              : "Wakes the attached session."}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {confirming ? (
            <>
              <Button variant="ghost" size="sm" disabled={busy} onClick={() => setConfirming(false)}>Cancel</Button>
              <Button variant="destructive" size="sm" disabled={busy} onClick={() => void act("delete")}>Delete rule</Button>
            </>
          ) : (
            <>
              <Button variant="ghost" size="sm" disabled={busy} onClick={() => void act(rule.enabled ? "pause" : "resume")}>
                {rule.enabled ? <PauseIcon size={ICON_SIZE.XS} /> : <PlayCircleIcon size={ICON_SIZE.XS} />}
                {rule.enabled ? "Pause" : "Resume"}
              </Button>
              <Button variant="ghost" size="sm" disabled={busy} onClick={() => setConfirming(true)} aria-label={`Delete the rule ${name}`}>
                <TrashIcon size={ICON_SIZE.XS} />
                Delete
              </Button>
            </>
          )}
        </div>
      </div>

      {rule.needsUserReason && (
        <p className="mt-2 flex items-start gap-1.5 text-xs text-(--color-warning)" data-testid="issue-rule-problem">
          <WarningIcon size={ICON_SIZE.XS} className="mt-0.5 shrink-0" />
          <span className="min-w-0 break-words">{rule.needsUserReason}</span>
        </p>
      )}

      {start && <StartDetails start={start} />}

      {rule.waiting > 0 && (
        <p className="mt-2 text-xs text-(--color-text-secondary)" data-testid="issue-rule-waiting">
          {rule.waiting === 1 ? "1 issue waits" : `${rule.waiting} issues wait`} for a session to start.
        </p>
      )}

      <div className="mt-2 border-t border-(--color-border-secondary) pt-2 text-xs text-(--color-text-tertiary)">
        {rule.recent.length === 0 ? (
          <p>
            Nothing yet.{" "}
            {rule.enabled && !rule.needsUserReason && (rule.lastCheckedAt ? `Last checked ${formatRelativeDate(rule.lastCheckedAt)}.` : "The first check comes within a minute.")}
          </p>
        ) : (
          <ul className="flex flex-col gap-1">
            {rule.recent.map((activity) => (
              <Activity key={`${activity.identifier}-${activity.at}`} activity={activity} onOpenSession={onOpenSession} />
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}

function StartDetails({ start }: { start: IssueRuleStart }) {
  const { params, prompt } = start.spec;
  const keys = (Object.keys(START_PARAM_LABELS) as (keyof SessionStartParams)[]).filter((key) => params[key] !== undefined);
  return (
    <details className="mt-2 text-xs text-(--color-text-secondary)">
      <summary className="cursor-pointer hover:text-(--color-text-primary)">Prompt and session settings</summary>
      <PromptText label="Prompt" text={prompt} />
      {keys.length > 0 && (
        <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5">
          {keys.map((key) => (
            <div key={key} className="contents">
              <dt className="text-(--color-text-tertiary)">{START_PARAM_LABELS[key].label}</dt>
              <dd className="min-w-0 break-words">
                {(START_PARAM_LABELS[key] as { describe: (value: unknown) => string }).describe(params[key])}
              </dd>
            </div>
          ))}
        </dl>
      )}
    </details>
  );
}

function happened({ comments, changes }: IssueRuleActivity): string {
  return [
    ...(comments > 0 ? [comments === 1 ? "1 comment" : `${comments} comments`] : []),
    ...changes.map(describeIssueEvent),
  ].join(", ");
}

const NOT_DONE = {
  no_session: "no session attached, so nothing started",
  other_session: "a session of another repository has this issue, so nothing was done",
} as const;

function Activity({ activity, onOpenSession }: { activity: IssueRuleActivity; onOpenSession?: ((sessionId: string) => void) | undefined }) {
  const { sessionId, sessionTitle, outcome } = activity;
  const did = outcome === "started" ? "started" : "sent to";
  return (
    <li className="flex flex-wrap items-baseline gap-x-1.5" data-testid="issue-rule-activity">
      <span className="font-mono text-(--color-text-secondary)">{activity.identifier}</span>
      <span>{happened(activity)} by {activity.authors.join(", ")}</span>
      {outcome === "no_session" || outcome === "other_session" ? (
        <span>· {NOT_DONE[outcome]}</span>
      ) : sessionId && onOpenSession ? (
        <>
          <span>· {did}</span>
          <button type="button" onClick={() => onOpenSession(sessionId)} className="max-w-full truncate text-(--color-text-link) hover:underline">
            {sessionTitle}
          </button>
        </>
      ) : (
        <span>· {did} {sessionTitle ?? "a session that was deleted"}</span>
      )}
      <span>· {formatRelativeDate(activity.at)}</span>
    </li>
  );
}
