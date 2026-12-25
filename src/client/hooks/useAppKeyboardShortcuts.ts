import type { Dispatch, SetStateAction } from "react";
import { useChatSearchHotkey } from "./useChatSearchHotkey.js";
import { useKeyboardShortcuts } from "./useKeyboardShortcuts.js";
import { useQuickCaptureHotkey } from "./useQuickCaptureHotkey.js";
import { useKeybinding } from "../keybindings/use-keybinding.js";
import { useUiStore } from "../stores/ui-store.js";

/** docs/144 Mode B: the voice hotkey opens quick capture and starts the mic. */
export function useAppKeyboardShortcuts(params: {
  setShortcutsOpen: Dispatch<SetStateAction<boolean>>;
  handleNewSessionShortcut: () => void;
  quickCaptureHotkey: string;
  voiceInputEnabled: boolean;
  voiceHotkeyModeB: string;
  openChatSearch: () => void;
}): void {
  const { setShortcutsOpen, handleNewSessionShortcut, quickCaptureHotkey, voiceInputEnabled, voiceHotkeyModeB, openChatSearch } = params;

  useKeyboardShortcuts({
    setShortcutsOpen: (updater) => setShortcutsOpen(updater),
    handleNewSession: handleNewSessionShortcut,
  });

  useChatSearchHotkey(openChatSearch);

  useQuickCaptureHotkey(quickCaptureHotkey, () => {
    useUiStore.getState().setQuickCaptureOpen(true);
  });

  useQuickCaptureHotkey(voiceInputEnabled ? voiceHotkeyModeB : "", () => {
    useUiStore.getState().setQuickCaptureOpen(true, "hotkey");
  });

  // Uses the second-modifier matcher because it must fire while the user is typing.
  const attentionViewChord = useKeybinding("toggle-attention-view");
  useQuickCaptureHotkey(attentionViewChord, () => {
    useUiStore.getState().toggleSidebarView();
  });
}
