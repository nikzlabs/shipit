import type { WsSettingsProposalCard, WsSettingsProposalUpdate } from "../../../server/shared/types.js";
import { useSessionStore } from "../../stores/session-store.js";
import type { Handler } from "./types.js";

/**
 * docs/299-agent-settings-access req 4. Idempotent by `cardId`: a reconnect replays the card
 * over loaded history.
 */
export const handleSettingsProposalCard: Handler<WsSettingsProposalCard> = (_ctx, data) => {
  const session = useSessionStore.getState();
  if (session.messages.some((m) => m.settingsProposal?.cardId === data.card.cardId)) return;
  session.setMessages((prev) =>
    prev.some((m) => m.settingsProposal?.cardId === data.card.cardId)
      ? prev
      : [...prev, { role: "assistant" as const, text: "", settingsProposal: data.card }],
  );
};

export const handleSettingsProposalUpdate: Handler<WsSettingsProposalUpdate> = (_ctx, data) => {
  useSessionStore.getState().setMessages((prev) =>
    prev.map((m) =>
      m.settingsProposal?.cardId === data.cardId ? { ...m, settingsProposal: data.card } : m,
    ),
  );
};
