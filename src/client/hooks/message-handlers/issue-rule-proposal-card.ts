import type {
  IssueRuleProposalCard,
  WsIssueRuleProposalCard,
  WsIssueRuleProposalUpdate,
} from "../../../server/shared/types.js";
import { useSessionStore } from "../../stores/session-store.js";
import type { Handler } from "./types.js";

/** Idempotent by `cardId`: a reconnect replays the card over a transcript that already loaded it. */
export const handleIssueRuleProposalCard: Handler<WsIssueRuleProposalCard> = (_ctx, data) => {
  useSessionStore.getState().setMessages((prev) =>
    prev.some((m) => m.issueRuleProposal?.cardId === data.card.cardId)
      ? prev
      : [...prev, { role: "assistant" as const, text: "", issueRuleProposal: data.card }],
  );
};

/** Also applied from a decision's HTTP response: with no runner, the server emits no update. */
export function applyIssueRuleProposalUpdate(cardId: string, card: IssueRuleProposalCard): void {
  useSessionStore.getState().setMessages((prev) =>
    prev.map((m) => (m.issueRuleProposal?.cardId === cardId ? { ...m, issueRuleProposal: card } : m)),
  );
}

export const handleIssueRuleProposalUpdate: Handler<WsIssueRuleProposalUpdate> = (_ctx, data) => {
  applyIssueRuleProposalUpdate(data.cardId, data.card);
};
