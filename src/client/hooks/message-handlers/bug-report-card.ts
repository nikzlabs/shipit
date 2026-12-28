import type { WsBugReportCard } from "../../../server/shared/types.js";
import { useBugReportStore } from "../../stores/bug-report-store.js";
import { appendCardOnce } from "./append-card-once.js";
import type { Handler } from "./types.js";

export const handleBugReportCard: Handler<WsBugReportCard> = (_ctx, data) => {
  useBugReportStore.getState().upsertCard({
    cardId: data.cardId,
    title: data.title,
    body: data.body,
    stage2Ran: data.stage2Ran,
    producer: data.producer,
    ...(data.filedAs ? { filedAs: data.filedAs } : {}),
  });

  appendCardOnce((m) => m.bugReport?.cardId === data.cardId, { bugReport: { cardId: data.cardId } });
};
