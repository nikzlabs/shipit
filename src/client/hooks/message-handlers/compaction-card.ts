import type { WsCompactionCard } from "../../../server/shared/types.js";
import { useSessionStore } from "../../stores/session-store.js";
import type { Handler } from "./types.js";

/** Idempotent by id: history load and buffer replay can both deliver the card. */
export const handleCompactionCard: Handler<WsCompactionCard> = (_ctx, data) => {
  const session = useSessionStore.getState();
  session.setCompacting(false);
  if (session.messages.some((m) => m.compaction?.id === data.card.id)) return;
  session.setMessages((prev) =>
    prev.some((m) => m.compaction?.id === data.card.id)
      ? prev
      : [...prev, { role: "assistant" as const, text: "", compaction: data.card }],
  );
};
