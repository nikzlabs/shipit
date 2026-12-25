import { SearchBar } from "./SearchBar.js";
import type { SearchMatch } from "../hooks/useSearch.js";

/** The conversation composer — see `data-chat-input` in MessageInput.tsx. */
const CHAT_INPUT_SELECTOR = '[data-chat-input="chat"]';

/**
 * `focusKey` remounts `SearchBar`, so autofocus runs again when the hotkey is pressed while
 * it is open. Closing refocuses the composer, so the next press of the hotkey is not left to
 * the browser's own Find.
 */
export function ConversationSearch({
  focusKey,
  onClose,
  ...searchBarProps
}: {
  focusKey: number;
  query: string;
  onQueryChange: (query: string) => void;
  matches: SearchMatch[];
  currentMatchIndex: number;
  onNext: () => void;
  onPrev: () => void;
  onClose: () => void;
}) {
  return (
    <SearchBar
      key={focusKey}
      {...searchBarProps}
      onClose={() => {
        onClose();
        document.querySelector<HTMLTextAreaElement>(CHAT_INPUT_SELECTOR)?.focus();
      }}
    />
  );
}
