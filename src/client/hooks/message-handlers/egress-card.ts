import type { WsEgressPromptCard, WsEgressPromptResolved } from "../../../server/shared/types.js";
import { useEgressPromptStore } from "../../stores/egress-prompt-store.js";
import { appendCardOnce } from "./append-card-once.js";
import type { Handler } from "./types.js";

export const handleEgressPromptCard: Handler<WsEgressPromptCard> = (_ctx, data) => {
  useEgressPromptStore.getState().upsertCard({ cardId: data.cardId, host: data.host });

  appendCardOnce((m) => m.egressPrompt?.cardId === data.cardId, { egressPrompt: { cardId: data.cardId, host: data.host } });
};

export const handleEgressPromptResolved: Handler<WsEgressPromptResolved> = (_ctx, data) => {
  useEgressPromptStore.getState().setPhase(data.cardId, data.phase);
};
