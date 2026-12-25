import type { WsTurnSnapshot } from "../../../server/shared/types.js";
import type { ChatMessage } from "../../components/MessageList.js";
import { useSessionStore } from "../../stores/session-store.js";
import type { Handler } from "./types.js";

export const handleTurnSnapshot: Handler<WsTurnSnapshot> = (_ctx, data) => {
  const session = useSessionStore.getState();
  const snapshot = data.messages.map((m, i): ChatMessage => ({
    ...(m as unknown as ChatMessage),

    inProgress: true,
    // A notice is complete when emitted, also as the last row of the snapshot.
    streaming: i === data.messages.length - 1 && m.notice !== true,
  }));
  session.setMessages((prev) => [...prev.filter((m) => !m.inProgress), ...snapshot]);
};
