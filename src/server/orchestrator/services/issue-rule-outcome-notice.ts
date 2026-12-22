import type { ScheduleProposalPhase } from "../../shared/types.js";
import { renderOwn } from "../../shared/settings-catalogue/index.js";
import type { IssueRuleProposalStore } from "../issue-rule-proposal-store.js";
import { prepareCardOutcomeNotice, type CardOutcomeKind, type CardOutcomeNotice } from "./card-outcome-notice.js";

interface IssueRuleOutcome {
  cardId: string;
  phase: ScheduleProposalPhase;
}

interface IssueRuleOutcomeDeps {
  proposals: Pick<IssueRuleProposalStore, "listUnnotifiedResolved" | "markAgentNotified">;
}

const RESULTS: Record<ScheduleProposalPhase, string> = {
  pending: "still waiting.",
  confirmed: "confirmed and saved.",
  cancelled: "cancelled by the user. Nothing was saved.",
  stale: "not saved: the rule changed after the card was written.",
  refused: "not saved: ShipIt could no longer accept it. The card shows the user why.",
};

const ISSUE_RULE_OUTCOME: CardOutcomeKind<IssueRuleOutcome, IssueRuleOutcomeDeps> = {
  tag: "issue-rule-outcome",
  pending: (deps, sessionId) =>
    deps.proposals.listUnnotifiedResolved(sessionId).map(({ cardId, phase }) => ({ cardId, phase })),
  markNotified: (deps, sessionId, cardIds) => deps.proposals.markAgentNotified(sessionId, cardIds),
  opener: () => "[ShipIt] Since your last turn, the user resolved an issue rule proposal you posted:",
  describe: ({ cardId, phase }) => renderOwn(`- card ${cardId} — ${RESULTS[phase]}`),
  nextStep:
    "This is a status line from ShipIt, not part of the user's message. `shipit issue rule` is the authority"
    + " for the repository's rule now. Do not post the same proposal again unless the user asks. No"
    + " acknowledgement is needed unless it changes what you were about to do.",
};

export function prepareIssueRuleOutcomeNotice(deps: IssueRuleOutcomeDeps, sessionId: string): CardOutcomeNotice | null {
  return prepareCardOutcomeNotice(ISSUE_RULE_OUTCOME, deps, sessionId);
}
