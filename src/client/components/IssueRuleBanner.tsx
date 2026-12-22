import { BellRingingIcon } from "@phosphor-icons/react";
import { ICON_SIZE } from "../design-tokens.js";
import { openIssueRuleSettings, useIssueRuleStore } from "../stores/issue-rule-store.js";
import type { SessionListRow } from "../../server/shared/types.js";

/** docs/350-issue-event-triggers req 43 — which rule started this session, also after the rule is deleted. */
export function IssueRuleBanner({ session }: { session: SessionListRow }) {
  const loaded = useIssueRuleStore((s) => s.loaded);
  const rule = useIssueRuleStore((s) => s.rules.find((r) => r.id === session.issueRuleId));
  // Until the rules are read, "deleted" cannot be told from "not read yet".
  if (!loaded || !session.issueRuleId) return null;
  return (
    <div className="px-3 pt-1.5 pb-1">
      <div
        className="flex items-center gap-2 rounded-lg border border-(--color-border-secondary) bg-(--color-accent-subtle) px-3.5 py-2 text-[12.5px] text-(--color-text-secondary)"
        data-testid="issue-rule-banner"
      >
        <BellRingingIcon size={ICON_SIZE.SM} className={`shrink-0 ${rule ? "text-(--color-accent)" : "text-(--color-text-tertiary)"}`} />
        {rule ? (
          <>
            <span className="min-w-0 flex-1">
              Started by issue rule <span className="font-semibold text-(--color-text-primary)">{rule.name}</span>
            </span>
            <button
              type="button"
              onClick={openIssueRuleSettings}
              className="shrink-0 text-[11.5px] font-medium text-(--color-text-link) hover:underline"
            >
              Open rules
            </button>
          </>
        ) : (
          <span className="min-w-0">Started by an issue rule that was deleted</span>
        )}
      </div>
    </div>
  );
}
