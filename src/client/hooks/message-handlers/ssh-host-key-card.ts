import type { WsSshHostKeyCard } from "../../../server/shared/types.js";
import { appendCardOnce } from "./append-card-once.js";
import type { Handler } from "./types.js";

export const handleSshHostKeyCard: Handler<WsSshHostKeyCard> = (_ctx, data) => {
  appendCardOnce((m) => m.sshHostKey?.cardId === data.card.cardId, { sshHostKey: data.card });
};
