// eslint-disable-next-line no-restricted-imports -- useEffect: read the rules if no connection has yet (external system sync)
import { useEffect, useState } from "react";
import { PauseIcon, PlayCircleIcon, TrashIcon, WarningIcon } from "@phosphor-icons/react";
import { ICON_SIZE } from "../../design-tokens.js";
import { parseRepoLabel } from "../../utils/repo-label.js";
import { formatRelativeDate } from "../../utils/dates.js";
import { changeIssueRule, useIssueRuleStore } from "../../stores/issue-rule-store.js";
import { useUiStore } from "../../stores/ui-store.js";
import type { IssueRuleActivity, IssueRuleView } from "../../../server/shared/types.js";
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
        With a rule, a comment on an issue wakes the session attached to it. Only the accounts on the rule count.
        To set one up or change it, ask the agent in a session of that repository; you confirm it on a card.
      </p>
      {loaded && rules.length === 0 ? (
        <p
          className="rounded-md border border-dashed border-(--color-border-secondary) p-4 text-center text-sm text-(--color-text-secondary)"
          data-testid="issue-rules-empty"
        >
          No rules yet. Ask the agent — for example, &ldquo;Wake this session when I answer on its issue.&rdquo;
        </p>
      ) : (
        rules.map((rule) => <RuleCard key={rule.repoUrl} rule={rule} onOpenSession={onOpenSession} />)
      )}
    </div>
  );
}

function RuleCard({ rule, onOpenSession }: { rule: IssueRuleView; onOpenSession?: ((sessionId: string) => void) | undefined }) {
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const name = parseRepoLabel(rule.repoUrl);

  const act = async (action: "pause" | "resume" | "delete") => {
    setBusy(true);
    try {
      await changeIssueRule(action, rule.repoUrl);
    } catch (err) {
      useUiStore.getState().setToast({ message: err instanceof Error ? err.message : `Failed to ${action} the rule` });
    } finally {
      setBusy(false);
      setConfirming(false);
    }
  };

  return (
    <section className="rounded-md border border-(--color-border-secondary) p-3" data-testid={`issue-rule-${name}`}>
      <div className="flex flex-wrap items-start gap-2">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h4 className="truncate text-sm font-medium text-(--color-text-primary)">{name}</h4>
            {!rule.enabled && <Badge className="px-1.5 text-[10px]">Paused</Badge>}
          </div>
          <p className="mt-0.5 text-xs text-(--color-text-secondary)">
            Reads {rule.trackers.map((t) => t.name ?? t.key).join(", ")}
          </p>
          <p className="mt-0.5 text-xs text-(--color-text-secondary)">
            Comments by {rule.accounts.map((a) => `${a.name} (${KIND[a.kind]})`).join(", ")}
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
              <Button variant="ghost" size="sm" disabled={busy} onClick={() => setConfirming(true)} aria-label={`Delete the rule of ${name}`}>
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

function Activity({ activity, onOpenSession }: { activity: IssueRuleActivity; onOpenSession?: ((sessionId: string) => void) | undefined }) {
  const { sessionId, sessionTitle } = activity;
  const count = activity.comments === 1 ? "1 comment" : `${activity.comments} comments`;
  return (
    <li className="flex flex-wrap items-baseline gap-x-1.5" data-testid="issue-rule-activity">
      <span className="font-mono text-(--color-text-secondary)">{activity.identifier}</span>
      <span>{count} by {activity.authors.join(", ")}</span>
      {activity.outcome === "no_session" ? (
        <span>· no session attached, so nothing started</span>
      ) : sessionId && onOpenSession ? (
        <>
          <span>· sent to</span>
          <button type="button" onClick={() => onOpenSession(sessionId)} className="max-w-full truncate text-(--color-text-link) hover:underline">
            {sessionTitle}
          </button>
        </>
      ) : (
        <span>· sent to {sessionTitle ?? "a session that was deleted"}</span>
      )}
      <span>· {formatRelativeDate(activity.at)}</span>
    </li>
  );
}
