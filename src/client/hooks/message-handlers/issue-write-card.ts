import type { WsIssueWriteCard } from "../../../server/shared/types.js";
import { useIssueWriteStore } from "../../stores/issue-write-store.js";
import { appendCardOnce } from "./append-card-once.js";
import type { Handler } from "./types.js";

export const handleIssueWriteCard: Handler<WsIssueWriteCard> = (_ctx, data) => {
  useIssueWriteStore.getState().upsertCard(data.card);

  appendCardOnce((m) => m.issueWrite?.cardId === data.card.cardId, { issueWrite: { cardId: data.card.cardId } });
};
