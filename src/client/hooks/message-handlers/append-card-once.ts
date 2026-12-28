import type { ChatMessage } from "../../components/MessageList.js";
import { useSessionStore } from "../../stores/session-store.js";

/** Appends a card row unless the transcript already holds it: a reconnect replays cards over loaded history. */
export function appendCardOnce(isSameCard: (m: ChatMessage) => boolean, card: Partial<ChatMessage>): void {
  const session = useSessionStore.getState();
  if (session.messages.some(isSameCard)) return;
  session.setMessages((prev) => [...prev, { role: "assistant", text: "", ...card }]);
}
