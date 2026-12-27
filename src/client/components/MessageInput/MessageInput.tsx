// eslint-disable-next-line no-restricted-imports -- useEffect: consume prefill text from external store on mount
import { useState, useRef, useCallback, useEffect, useLayoutEffect, useMemo } from "react";
import { useEventListener } from "../../hooks/useEventListener.js";
import {
  compactAfterMergeEnabled,
  contextUnderCompactionMinimum,
  useSessionStore,
} from "../../stores/session-store.js";
import { useUiStore } from "../../stores/ui-store.js";
import { useIsMobile } from "../../hooks/useMediaQuery.js";
import { useNarrowContainer } from "../../hooks/useNarrowContainer.js";
import { PlusIcon, StopIcon, ArrowUpIcon, GitBranchIcon, CheckIcon, BroomIcon } from "@phosphor-icons/react";
import { ICON_SIZE } from "../../design-tokens.js";
import { usePrStore } from "../../stores/pr-store.js";
import {
  PermissionModeSelector,
  type NetworkSectionProps,
} from "../PermissionModeSelector.js";
import { HarnessSelector, ModelSelector, useHarnessPickerState } from "../ModelPicker.js";
import { ReasoningSelector } from "../ReasoningSelector.js";
import { FileAutoComplete } from "../FileAutoComplete.js";
import { SkillAutoComplete, type SlashCommand } from "../SkillAutoComplete.js";
import { FileAttachmentChips } from "../FileAttachmentChips.js";
import { FileUploadChips } from "../FileUploadChips.js";
import { Popover, PopoverAnchor } from "../ui/popover.js";
import { WithTooltip } from "../ui/tooltip.js";
import { MicButton } from "../MicButton.js";
import { MobileRecordingOverlay } from "../MobileRecordingOverlay.js";
import { useVoiceInput } from "../../voice/use-voice-input.js";
import { deliverTranscript, registerComposer } from "../../voice/draft-transcripts.js";
import { spliceTranscript } from "../../voice/insert-transcript.js";
import { isImeKeydown } from "../../utils/ime.js";
import { useSettingsStore } from "../../stores/settings-store.js";
import { useKeybinding } from "../../keybindings/use-keybinding.js";
import { ContextDialMount } from "./ContextDialMount.js";
import { ComposerSettingsMenu } from "./ComposerSettingsMenu.js";
import { RoleSelector, useRolePickerState } from "./RoleSelector.js";
import {
  getSavedRoleName,
  saveRoleName,
  getSavedMergeContinueOptOut,
  saveDraftMessage,
} from "../../utils/local-storage.js";
import { applyRoleSeeds } from "../../utils/role-seed.js";
import { takeReturnedMessages } from "../../utils/returned-messages.js";
import { useTextareaSizing } from "./hooks/useTextareaSizing.js";
import { useMessageDraft } from "./hooks/useMessageDraft.js";
import { useUploadBackend } from "./hooks/useUploadBackend.js";
import { isLargePaste, buildPastedTextFile } from "./large-paste.js";
import { isCompactCommand } from "../../../server/shared/compact-command.js";
import { isGoalCommand } from "../../../server/shared/goal-command.js";
import type { PermissionMode, FileContextRef, FileTreeNode, AgentId, SkillInfo, UploadRef, WsReturnedQueueMessage } from "../../../server/shared/types.js";
import type { UploadItem } from "../../hooks/useFileUpload.js";
import type { AgentOption, ModelChoice } from "../../agent-types.js";
import type { ModelInfo } from "../../utils/model-info.js";

/**
 * docs/260-composer-toolbar-layout req 3 — below this many px of the COMPOSER's own width the toolbar
 * collapses to `+ · settings · ring ⟶ mic · stop · send`. At or above it the row
 * is exactly what shipped before. Deliberately a composer width and not a
 * viewport one: the chat panel is a draggable split, so a wide window with a
 * narrow panel needs the compact row and a media query cannot tell.
 */
const COMPOSER_NARROW_PX = 700;

/** docs/297 — offer only the goal actions the active harness has; absent means all. */
export function goalSlashCommands(actions: AgentOption["goalActions"]): SlashCommand[] {
  const offers = (action: "get" | "set" | "clear" | "pause" | "resume"): boolean =>
    !actions || actions[action] !== undefined;
  return [
    ...(offers("get")
      ? [{
          name: "goal",
          description: offers("set")
            ? "Show the goal — or type /goal <objective> to set one"
            : "Show the goal",
        }]
      : []),
    ...(offers("clear") ? [{ name: "goal clear", description: "Remove the goal" }] : []),
    ...(offers("pause") ? [{ name: "goal pause", description: "Pause the goal" }] : []),
    ...(offers("resume") ? [{ name: "goal resume", description: "Resume a paused goal" }] : []),
  ];
}

function formatHotkeyLabel(hotkey: string): string {
  return hotkey
    .split("+")
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => (p === "mod" ? "Cmd/Ctrl" : p.charAt(0).toUpperCase() + p.slice(1)))
    .join("+");
}

export interface SendPayload {
  text: string;
  uploadRefs: UploadRef[];

  uploads: UploadItem[];

  deferredFiles: File[];

  dictated?: boolean;
}

export function MessageInput({
  onSend,
  disabled,
  disabledReason,
  isLoading = false,
  onInterrupt,
  permissionMode = "auto",
  onPermissionModeChange,
  pendingFiles = [],
  onRemoveFile,
  onAddFile,
  onReturnedTaken,
  fileTree = [],
  skills = [],
  sessionId,
  agents = [],
  activeAgentId = "claude",
  onAgentChange,
  onModelChange,
  onReasoningChange,
  sessionReasoning,
  sessionRoleName,
  onRoleChange,
  roleLocked = false,
  modelInfo,
  contextTokens = 0,
  hasActiveSession = false,
  onOpenUsageDetails,
  focusKey,
  liveSteeringActive = false,
  surface = "chat",
  network,
}: {
  /**
   * Dispatch this send, and say whether it happened. `false` means **refused**:
   * nothing went out, so the composer keeps its text and its attachments
   * instead of clearing them into a message that never existed (docs/293
   * req 4). Required rather than optional on purpose — a handler that has to
   * answer cannot forget to, which is exactly how the original loss happened.
   */
  onSend: (payload: SendPayload) => boolean;
  disabled: boolean;
  /**
   * docs/257 req 3 — when set, the composer is dead **as a whole** and this
   * string is why, shown as the textarea's placeholder.
   *
   * Distinct from `disabled`, which only guards submission: with `disabled` the
   * user can still type, attach files and dictate, and discovers the rule when
   * Send does nothing. That is the "block at submit" failure req 3's receipt
   * rejected. `disabledReason` instead disables the textarea, the attach button,
   * paste/drag-drop ingestion, the mic and the permission selector — and renders
   * the textarea EMPTY, so a retained draft or a prefill cannot hide the
   * explanation behind text that cannot be sent. The draft itself is kept in the
   * store and comes back when the input is live again.
   */
  disabledReason?: string;
  isLoading?: boolean;
  onInterrupt?: () => void;
  permissionMode?: PermissionMode;
  onPermissionModeChange?: (mode: PermissionMode) => void;
  pendingFiles?: FileContextRef[];
  onRemoveFile?: (index: number) => void;
  onAddFile?: (filePath: string) => void;
  /**
   * docs/330-stop-returns-queued-messages — the draft holds these returned messages now, so
   * the server can stop keeping them.
   */
  onReturnedTaken?: (ids: string[]) => void;
  fileTree?: FileTreeNode[];

  skills?: SkillInfo[];

  sessionId?: string;
  agents?: AgentOption[];
  activeAgentId?: AgentId;
  onAgentChange?: (agentId: AgentId) => void;
  onModelChange?: (selection: ModelChoice) => void;

  onReasoningChange?: (effort: string | null) => void;

  sessionReasoning?: string;
  /**
   * docs/272-user-selectable-roles reqs 5, 13 — the role currently IN FORCE, if any.
   *
   * The server's answer, never derived here: a session whose harness, model and
   * level happen to equal a role's is not that role, because selecting one also
   * puts its standing instructions in force and moving three controls does not.
   * When set, the three selectors it replaced come out of the row and this name
   * stands in their place.
   */
  sessionRoleName?: string;

  onRoleChange?: (roleName: string | undefined) => void;

  roleLocked?: boolean;
  modelInfo?: ModelInfo | null;
  contextTokens?: number;
  hasActiveSession?: boolean;

  onOpenUsageDetails?: () => void;

  focusKey?: string;

  liveSteeringActive?: boolean;
  surface?: "chat" | "overlay";
  /**
   * docs/285 — the session's network mode, rendered as the second section of the
   * permission-mode control (reqs 5, 6). Supplied by the caller rather than read
   * here, because the two surfaces get it from different places: the chat
   * composer from the server (through `useComposerNetworkMode`) and edits it in
   * the Session settings dialog (req 12), Quick Capture from a local draft it
   * sends with the create request, since that session does not exist yet.
   *
   * Omitted for a sandbox session, whose network access IS one of its capability
   * grants (docs/211, docs/279) — two controls over one session's egress.
   */
  network?: NetworkSectionProps & {

     saving: boolean;
  };
}) {
  const isMobile = useIsMobile();

  // Measured on the composer, not the window: the chat panel is a draggable split
  // (docs/260-composer-toolbar-layout reqs 2, 3).
  const composerRef = useRef<HTMLDivElement>(null);
  const narrowComposer = useNarrowContainer(composerRef, COMPOSER_NARROW_PX);

  const inert = !!disabledReason;
  /**
   * docs/285 — the network-mode save barrier. Send waits for the write the user
   * just triggered, because a first turn dispatched before it lands resolves the
   * OLD mode server-side, finds no mismatch to reconcile, and runs under the
   * wrong policy.
   *
   * Deliberately narrow: it gates Send alone, never the composer as a whole, and
   * never the network control itself — the user must be able to correct a pick
   * (or undo one whose write failed) without waiting on anything.
   */
  const networkSaving =
    (network?.saving ?? false)
    // req 10 — the control must state what it will do BEFORE the user commits.

    || (network ? !network.loaded : false);

  const settingsLocked = isLoading || (disabled && !!sessionId);
  const [text, setText] = useState("");
  // Returned messages and transcripts are placed against the text as it is now, outside an updater.
  // Not written during render: a discarded render can hold another draft's text.
  const textRef = useRef(text);
  useLayoutEffect(() => { textRef.current = text; });

  // The reveal is keyed by scope and role name, so it never carries over to another role or
  // session.
  const { roles, hasRoles } = useRolePickerState();
  const roleRevealScope = sessionId ?? focusKey ?? surface;
  const [revealedRoleByScope, setRevealedRoleByScope] = useState<Record<string, string>>({});

  // Before a session is active no row names its role, so the saved seed is what the control
  // shows.
  const [pendingRole, setPendingRole] = useState<string | undefined>(() => getSavedRoleName());

  // The seed may name a role this session never took — it is chosen for the NEXT
  // one — so a live session's row is the only authority over it (req 13). A warm
  // session has no row (`SessionManager.list()` filters `warm = 0`), and "no row"
  // is not an answer of "no role": until one exists the seed still shows, which
  // is optimistic and can outlive a seed the server refused (docs/272 plan, "the
  // seed is the display").
  const sessionRowKnown = useSessionStore((s) => s.sessions.some((row) => row.id === sessionId));
  const sessionAnswered = hasActiveSession && sessionRowKnown;
  const roleInForce = sessionAnswered ? sessionRoleName : (sessionRoleName ?? pendingRole);

  const leavePendingRole = () => {
    setPendingRole(undefined);
    if (!hasActiveSession) saveRoleName(undefined);
  };
  const roleView = roles.find((r) => r.name === roleInForce);

  // A role can arrive from the saved slot on a page load, so its parameters are written to
  // the pickers' seeds here too. The bump is needed because React cannot subscribe to
  // localStorage.
  const [, noteSeedWrite] = useState(0);
  // eslint-disable-next-line no-restricted-syntax -- reconciles an external store (localStorage) the pickers read during render; there is nothing else to subscribe to
  useEffect(() => {
    if (!roleInForce || hasActiveSession) return;
    if (applyRoleSeeds(roleView)) noteSeedWrite((n) => n + 1);
  }, [roleInForce, hasActiveSession, roleView]);

  // `roleLocked` is not a condition here: the lock takes the choice of role, and the
  // parameters stay behind the user's own act.
  const roleParamsRevealed =
    !roleInForce || revealedRoleByScope[roleRevealScope] === roleInForce;
  const revealRoleParameters = () => {
    if (!roleInForce) return;
    setRevealedRoleByScope((current) => ({
      ...current,
      [roleRevealScope]: roleInForce,
    }));
  };
  const foldRoleParameters = () => {
    setRevealedRoleByScope((current) => {
      if (!(roleRevealScope in current)) return current;
      const next = { ...current };
      Reflect.deleteProperty(next, roleRevealScope);
      return next;
    });
  };
  const showRoleControl = !!onRoleChange && (hasRoles || !!roleInForce);
  // The harness the picker beside it names: `activeAgentId` was a second rule,
  // and the two disagree wherever no session is bound.
  const displayedHarnessAgent = useHarnessPickerState({
    agents,
    activeAgentId,
    hasActiveSession,
    seedFromHistory: !sessionId,
  }).displayAgent;
  const [isDragging, setIsDragging] = useState(false);
  const [showAutoComplete, setShowAutoComplete] = useState(false);
  const [autoCompleteQuery, setAutoCompleteQuery] = useState("");
  const [showSkillMenu, setShowSkillMenu] = useState(false);
  const [skillQuery, setSkillQuery] = useState("");
  const fileInputRef = useRef<HTMLInputElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const dragCountRef = useRef(0);

  // docs/218 — shown only when the session is reset-eligible (merged + branch
  // untouched since the merge + clean tree) AND the global setting is on.
  // Correctness is server-side; the checkbox is intent.
  const autoResetMergedBranch = useSettingsStore((s) => s.autoResetMergedBranch);
  const resetEligible = usePrStore((s) => (sessionId ? s.resetEligibleBySession[sessionId] ?? false : false));
  // Hidden while a turn runs: the intent is read and spent when a frame goes, so
  // a tick changed now governs nothing in flight, and the reset and compaction
  // the running turn is performing are what end the eligibility anyway. Shown
  // mid-turn the controls read as switches over work already under way. Any
  // untick outlives the hide (it lives in the store, not in the control), so a
  // send made while they are away still carries it.
  const showResetControl = resetEligible && autoResetMergedBranch && !isLoading;

  // docs/295 — offered whenever the reset control is (reqs 1, 3, 11), if the
  // backend can compact (req 10). No occupancy threshold (req 3). Not offered a
  // second time for the same merge (docs/218 req 6): the reset can still be due
  // then, and a ticked box that compacts nothing would say otherwise.
  const agentSupportsCompaction =
    agents.find((a) => a.id === activeAgentId)?.supportsCompaction ?? false;
  const compactionSpent = usePrStore((s) => (sessionId ? s.compactionSpentBySession[sessionId] ?? false : false));
  const showCompactControl = showResetControl && agentSupportsCompaction && !compactionSpent;
  // docs/295 req 18 — still offered under the minimum, with a hint that it compacts nothing.
  const compactionMinimum = useSettingsStore((s) => s.compactionMinContextTokens);
  const compactUnderMinimum = useSessionStore((s) => (
    sessionId ? contextUnderCompactionMinimum(s, sessionId, compactionMinimum) : false
  ));

  /**
   * The reset untick belongs to the draft: it is stored per session and mirrored to
   * localStorage, and only the send it was made for clears it
   * (docs/218-auto-reset-merged-branch-on-continue). It must not be component state or follow
   * the control's visibility, because eligibility flickers between turns and the composer
   * remounts.
   * The compaction choice is the session's, saved on the server
   * (docs/295-compact-context-on-merge req 5).
   */
  const storedOptOut = usePrStore((s) => (sessionId ? s.mergeContinueOptOutBySession[sessionId] : undefined));
  const mergeOptOut = useMemo(
    () => storedOptOut ?? (sessionId ? getSavedMergeContinueOptOut(sessionId) : {}),
    [storedOptOut, sessionId],
  );
  const resetChecked = !mergeOptOut.reset;
  const compactChecked = useSessionStore((s) => (sessionId ? compactAfterMergeEnabled(s, sessionId) : true));
  const toggleResetControl = () => {
    if (!sessionId) return;
    usePrStore.getState().setMergeContinueOptOut(sessionId, "reset", resetChecked);
  };
  const toggleCompactControl = () => {
    if (!sessionId) return;
    void useSessionStore.getState().setCompactAfterMerge(sessionId, !compactChecked);
  };

  const {
    isOverlay,
    localFiles,
    displayUploads,
    allUploads,
    handleAddFiles,
    handleRemoveUploadChip,
    handleRetryUploadChip,
    getUploadRefs,
    clearUploads,
  } = useUploadBackend({ surface, sessionId });

  const voiceInputEnabled = useSettingsStore((s) => s.voiceInputEnabled);
  const cleanupEnabled = useSettingsStore((s) => s.cleanupEnabled);
  const voiceLanguage = useSettingsStore((s) => s.voiceLanguage);
  const sttProvider = useSettingsStore((s) => s.sttProvider);
  const voiceHotkeyModeA = useKeybinding("voice-mode-a");
  const voiceHotkeyModeB = useKeybinding("voice-mode-b");
  const quickCaptureAutoMic = useUiStore((s) => s.quickCaptureAutoMic);

  // Keyed on the draft, not the session: the new-session view claims its
  // session while the user may already be dictating, and `focusKey` holds
  // still through that claim. The overlay never switches under itself.
  const voiceDraftKey = isOverlay ? "overlay" : (focusKey ?? sessionId);
  const voice = useVoiceInput({
    // Hiding the mic is not enough for an inert composer: the hook also registers global
    // push-to-talk listeners.
    enabled: voiceInputEnabled && !inert,
    hotkey: isOverlay ? voiceHotkeyModeB : voiceHotkeyModeA,
    cleanup: cleanupEnabled,
    language: voiceLanguage || undefined,
    sttProvider,
    sessionId: voiceDraftKey,
    onOrphanTranscript: isOverlay ? undefined : deliverTranscript,
  });

  const { onTranscript, cancelRecording } = voice;

  const [draftDictated, setDraftDictated] = useState(false);
  const markTyped = useCallback((next: string) => {
    if (next.trim() === "") setDraftDictated(false);
  }, []);

  const insertTranscript = useCallback((transcript: string) => {
    const ta = textareaRef.current;
    const res = spliceTranscript({
      value: textRef.current,
      selectionStart: ta?.selectionStart,
      selectionEnd: ta?.selectionEnd,
      transcript,
    });
    textRef.current = res.value;
    setDraftDictated(true);
    setText(res.value);
    // Saved now, because the composer can unmount before it renders this text.
    if (!isOverlay && focusKey) saveDraftMessage(focusKey, res.value);
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(res.cursor, res.cursor);
      }
    });
  }, [isOverlay, focusKey]);

  // A layout effect, so that the registered draft is always the one on screen.
  useLayoutEffect(() => {
    if (isOverlay || voiceDraftKey === undefined) return;
    return registerComposer(voiceDraftKey, insertTranscript);
  }, [isOverlay, voiceDraftKey, insertTranscript]);

  // eslint-disable-next-line no-restricted-syntax -- transcript subscription with cleanup
  useEffect(() => {
    return onTranscript((transcript, origin) => {
      if (isOverlay || origin?.draftKey === undefined) insertTranscript(transcript);
      else deliverTranscript(transcript, origin);
    });
  }, [onTranscript, isOverlay, insertTranscript]);

  // eslint-disable-next-line no-restricted-syntax -- abort an external capture when the composer dies under it
  useEffect(() => {
    if (inert) cancelRecording();
  }, [inert, cancelRecording]);

  // eslint-disable-next-line no-restricted-syntax -- one-shot auto-start on overlay open
  useEffect(() => {
    if (!isOverlay) return;

    // The voice hotkey can open this overlay on an install that cannot run a turn. Clear the
    // flag either way.
    if (quickCaptureAutoMic && voiceInputEnabled) {
      if (!inert) voice.startRecording({ hotkeyHeld: quickCaptureAutoMic === "hotkey" });
      useUiStore.getState().setQuickCaptureAutoMic(false);
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps -- `voice.startRecording`'s identity changes with the recorder's own state, so depending on it would re-run this one-shot arm-the-mic effect mid-recording
  }, [isOverlay, quickCaptureAutoMic, voiceInputEnabled, inert]);

  const persistDraft = surface !== "overlay";
  useMessageDraft({ focusKey, persistDraft, text, setText });

  // eslint-disable-next-line no-restricted-syntax -- reset per-draft state when the composer's session changes
  useEffect(() => {
    setDraftDictated(false);
  }, [focusKey]);

  useTextareaSizing(textareaRef, text);

  // eslint-disable-next-line no-restricted-syntax -- existing usage
  useEffect(() => {
    if (surface === "overlay") return undefined;
    const consume = (prefill: string | undefined) => {
      if (!prefill) return;

      if (inert) return;
      setText(prefill);

      setDraftDictated(false);
      useSessionStore.getState().setPrefillText(undefined);
      requestAnimationFrame(() => {
        const ta = textareaRef.current;
        if (ta) {
          ta.focus();
          ta.setSelectionRange(prefill.length, prefill.length);
        }
      });
    };

    consume(useSessionStore.getState().prefillText);

    return useSessionStore.subscribe((state) => {
      consume(state.prefillText);
    });
  }, [surface, inert]);

  // eslint-disable-next-line no-restricted-syntax -- consume quote-reply text from external store
  useEffect(() => {
    if (surface === "overlay") return undefined;
    const consume = (quote: string | undefined) => {
      if (!quote) return;
      // Appending to an invisible draft would leave a quote the user cannot see, send or
      // undo.
      if (inert) return;
      useSessionStore.getState().setQuoteReplyText(undefined);
      setText((prev) => {

        const lead = prev.trim() === "" ? "" : prev.endsWith("\n") ? "\n" : "\n\n";
        const next = `${prev}${lead}${quote}\n\n`;
        requestAnimationFrame(() => {
          const ta = textareaRef.current;
          if (ta) {
            ta.focus();
            ta.setSelectionRange(next.length, next.length);
          }
        });
        return next;
      });
    };
    consume(useSessionStore.getState().quoteReplyText);
    return useSessionStore.subscribe((state) => {
      consume(state.quoteReplyText);
    });
  }, [surface, inert]);

  // docs/330-stop-returns-queued-messages — the messages that a Stop took out of the queue.
  // eslint-disable-next-line no-restricted-syntax -- consume the returned messages from the external store
  useEffect(() => {
    if (surface === "overlay" || !sessionId) return undefined;
    const consume = (offer: { sessionId: string; messages: WsReturnedQueueMessage[] } | undefined) => {
      // Left in the store while this composer cannot take it; the server keeps its copy.
      if (offer?.sessionId !== sessionId || inert) return;
      useSessionStore.getState().setReturnedToComposer(undefined);
      const returned = takeReturnedMessages(sessionId, offer.messages, textRef.current);
      if (returned.text !== null) {
        textRef.current = returned.text;
        setText(returned.text);
        // Before the answer below, which lets the server forget the messages.
        if (focusKey) saveDraftMessage(focusKey, returned.text);
      }
      for (const filePath of returned.files) onAddFile?.(filePath);
      onReturnedTaken?.(returned.ids);
    };
    consume(useSessionStore.getState().returnedToComposer);
    return useSessionStore.subscribe((state) => {
      consume(state.returnedToComposer);
    });
  }, [surface, inert, sessionId, focusKey, onAddFile, onReturnedTaken]);

  // Seeded with `undefined`, so that the first `focusKey` counts as a change and gets the
  // desktop autofocus.
  const prevFocusKeyRef = useRef<string | undefined>(undefined);
  if (surface === "chat" && focusKey && focusKey !== prevFocusKeyRef.current) {
    prevFocusKeyRef.current = focusKey;
    if (!isMobile) {

      requestAnimationFrame(() => {
        textareaRef.current?.focus();
      });
    }
  }

  // The path above skips the overlay, which focuses its own textarea on every viewport.
  // eslint-disable-next-line no-restricted-syntax -- overlay mount autofocus
  useEffect(() => {
    if (surface !== "overlay") return;
    requestAnimationFrame(() => textareaRef.current?.focus());
  }, [surface]);

  // Only a focus steal by a loading iframe is reclaimed; every other blur is the user's own.
  const lastIframeLoadRef = useRef(0);
  useEventListener(document, "load", (e) => {
    const target = e.target as Element | null;
    if (target?.tagName === "IFRAME") {
      lastIframeLoadRef.current = Date.now();
    }
  }, true);

  const handleBlur = useCallback((e: React.FocusEvent<HTMLTextAreaElement>) => {

    if (e.relatedTarget) return;
    requestAnimationFrame(() => {

      const active = document.activeElement;
      if (active?.tagName !== "IFRAME") return;

      if (Date.now() - lastIframeLoadRef.current > 500) return;
      textareaRef.current?.focus();
    });
  }, []);

  const addFiles = useCallback(
    (files: FileList | File[]) => {
      const fileArray = Array.from(files);
      handleAddFiles(fileArray);
    },
    [handleAddFiles],
  );

  /**
   * docs/294 reqs 5-6 — `/compact` in quick capture. Reqs 5 and 6 say the
   * attachment stays in the composer and the command carries none; on this
   * surface the composer is unmounted on send, so "stays" and "carries none"
   * cannot both hold for a message that goes. Refusing the send is what makes
   * them both true — and a brand-new session has no conversation to compact
   * anyway, so there was nothing for the command to do.
   */
  const compactInOverlay = isOverlay && isCompactCommand(text.trim());

  const uploadsInFlight = displayUploads.some((u) => u.status === "uploading");
  const uploadsFailed = displayUploads.some((u) => u.status === "error");

  const hasAttachment = pendingFiles.length > 0 || displayUploads.length > 0;
  const sendBlocked =
    disabled || inert || networkSaving
    || (!text.trim() && !hasAttachment)
    || uploadsInFlight                      
    || uploadsFailed                        
    || compactInOverlay;                       

  const sendBlockedReason = uploadsInFlight
    ? "Waiting for attachments to finish uploading"
    : uploadsFailed
      ? "An attachment failed to upload — retry or remove it"
      : compactInOverlay
        ? "There is nothing to compact in a new session"
        : undefined;

  const handleSubmit = () => {
    const trimmed = text.trim();
    // Re-checked here because Enter bypasses the disabled button.
    if (sendBlocked) return;

    const isCompact = isCompactCommand(trimmed);
    const uploadRefs = isCompact ? [] : getUploadRefs();
    const payload: SendPayload = {
      text: trimmed,
      uploadRefs,
      uploads: isCompact ? [] : displayUploads,
      deferredFiles: isCompact || !isOverlay ? [] : localFiles,
      ...(draftDictated ? { dictated: true } : {}),
    };
    // A refused send keeps the draft and attachments (docs/293-send-with-attachments req 4).
    if (!onSend(payload)) return;

    // Hide the offer at once on either answer (docs/218-auto-reset-merged-branch-on-continue
    // req 6); the server may offer it again if the reset fails. `/compact` and `/goal` must
    // not hide it, because no turn is certain to follow and bring it back.
    const startsContinuation = !isCompact && !isGoalCommand(trimmed);
    if (showResetControl && sessionId && startsContinuation) {
      usePrStore.getState().setResetEligible(sessionId, false);
    }
    // The untick is not cleared here: `sendUserTurn` spends it on an accepted dispatch, also
    // one stashed for a reconnect. A control-mode `/goal` leaves it unspent.
    setText("");
    setDraftDictated(false);

    voice.dismissCleanupWarning();
    if (!isCompact) clearUploads();
    setShowAutoComplete(false);
    setShowSkillMenu(false);
  };

  // Leaves the draft and its attachments in place: `/compact` carries none (docs/294 reqs 5-6).
  const handleCompact = disabled || inert || networkSaving || uploadsInFlight || uploadsFailed
    ? undefined
    : () => { onSend({ text: "/compact", uploadRefs: [], uploads: [], deferredFiles: [] }); };

  const handleKeyDown = (e: React.KeyboardEvent) => {

    if (showAutoComplete || showSkillMenu) return;

    if (isMobile) return;
    if (e.key === "Enter" && !e.shiftKey && !isImeKeydown(e.nativeEvent)) {
      e.preventDefault();
      handleSubmit();
    }
  };

  const handleTextChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    const newText = e.target.value;
    setText(newText);
    markTyped(newText);

    const cursorPos = e.target.selectionStart ?? newText.length;
    const textBeforeCursor = newText.slice(0, cursorPos);

    const slashMatch = /^\/([a-zA-Z0-9._:-]*)$/.exec(textBeforeCursor);
    if (slashMatch && (skills.length > 0 || slashCommands.length > 0)) {
      setSkillQuery(slashMatch[1]);
      setShowSkillMenu(true);
      setShowAutoComplete(false);
      return;
    }
    setShowSkillMenu(false);

    if (onAddFile && fileTree.length > 0) {

      const atMatch = /(?:^|[^a-zA-Z0-9])@([^\s]*)$/.exec(textBeforeCursor);
      if (atMatch) {
        const query = atMatch[1];
        setAutoCompleteQuery(query);
        setShowAutoComplete(true);
      } else {
        setShowAutoComplete(false);
      }
    }
  };

  const skillTokenPrefix =
    agents.find((a) => a.id === activeAgentId)?.skillInvocationPrefix ?? "/";

  const slashCommands = useMemo<SlashCommand[]>(() => {
    const active = agents.find((a) => a.id === activeAgentId);
    return [
      ...(active?.supportsCompaction
        ? [{ name: "compact", description: "Summarize the conversation to free up context" }]
        : []),
      ...(active?.supportsGoals ? goalSlashCommands(active.goalActions) : []),
    ];
  }, [agents, activeAgentId]);

  const handleCommandSelect = useCallback(
    (commandName: string) => {
      // Commands always use `/`, never the skill token prefix.
      const cursorPos = textareaRef.current?.selectionStart ?? text.length;
      const newText = `/${commandName}${text.slice(cursorPos)}`;
      setText(newText);
      setShowSkillMenu(false);
      requestAnimationFrame(() => {
        const ta = textareaRef.current;
        if (ta) {
          const pos = commandName.length + 1;              
          ta.focus();
          ta.setSelectionRange(pos, pos);
        }
      });
    },
    [text],
  );

  const handleSkillSelect = useCallback(
    (skillName: string) => {
      const cursorPos = textareaRef.current?.selectionStart ?? text.length;

      const newText = `${skillTokenPrefix}${skillName} ${text.slice(cursorPos)}`;
      setText(newText);
      setShowSkillMenu(false);
      requestAnimationFrame(() => {
        const ta = textareaRef.current;
        if (ta) {
          const pos = skillName.length + 2;                       
          ta.focus();
          ta.setSelectionRange(pos, pos);
        }
      });
    },
    [text, skillTokenPrefix],
  );

  const handleSkillDismiss = useCallback(() => {
    setShowSkillMenu(false);
  }, []);

  const handleAutoCompleteSelect = useCallback(
    (filePath: string) => {
      if (onAddFile) {
        onAddFile(filePath);
      }

      const cursorPos = textareaRef.current?.selectionStart ?? text.length;
      const textBeforeCursor = text.slice(0, cursorPos);
      const atMatch = /(?:^|[^a-zA-Z0-9])@([^\s]*)$/.exec(textBeforeCursor);
      if (atMatch) {
        const startIdx = textBeforeCursor.lastIndexOf(`@${  atMatch[1]}`);
        const newText = `${text.slice(0, startIdx)  }@${  filePath  } ${  text.slice(cursorPos)}`;
        setText(newText);
      }
      setShowAutoComplete(false);
      textareaRef.current?.focus();
    },
    [onAddFile, text],
  );

  const handleAutoCompleteDismiss = useCallback(() => {
    setShowAutoComplete(false);
  }, []);

  const handlePaste = useCallback(
    (e: React.ClipboardEvent) => {
      if (inert) return;
      const items = e.clipboardData.items;
      const imageFiles: File[] = [];
      for (const item of items) {
        if (item.type.startsWith("image/")) {
          const file = item.getAsFile();
          if (file) imageFiles.push(file);
        }
      }
      if (imageFiles.length > 0) {
        e.preventDefault();
        addFiles(imageFiles);
        return;
      }

      const pastedText = e.clipboardData.getData("text/plain");
      if (isLargePaste(pastedText)) {
        e.preventDefault();
        addFiles([buildPastedTextFile(pastedText)]);
      }
    },
    [addFiles, inert],
  );

  const handleDragEnter = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();

    // Counted while inert too, because handleDragLeave always counts down.
    dragCountRef.current++;
    if (inert) return;
    if (dragCountRef.current === 1) {
      setIsDragging(true);
    }
  }, [inert]);

  const handleDragLeave = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    dragCountRef.current--;
    if (dragCountRef.current === 0) {
      setIsDragging(false);
    }
  }, []);

  const handleDragOver = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
  }, []);

  const handleDrop = useCallback(
    (e: React.DragEvent) => {
      e.preventDefault();
      e.stopPropagation();
      dragCountRef.current = 0;
      setIsDragging(false);
      if (inert) return;

      const fileData = e.dataTransfer?.getData("application/x-shipit-file");
      if (fileData && onAddFile) {
        try {
          const { path } = JSON.parse(fileData) as { path: string };
          onAddFile(path);
          return;
        } catch {
          // Not valid JSON — fall through to image handling
        }
      }

      if (e.dataTransfer.files.length > 0) {
        addFiles(e.dataTransfer.files);
      }
    },
    [addFiles, onAddFile, inert],
  );

  const handleAttachClick = () => {
    fileInputRef.current?.click();
  };

  const handleFileInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (e.target.files && e.target.files.length > 0) {
      addFiles(e.target.files);
    }

    e.target.value = "";
  };

  return (
    <div
      ref={composerRef}
      className="px-4 pb-3 relative"
      onDragEnter={handleDragEnter}
      onDragLeave={handleDragLeave}
      onDragOver={handleDragOver}
      onDrop={handleDrop}
    >
      {isDragging && (
        <div className="absolute inset-0 z-10 flex items-center justify-center bg-(--color-accent)/10 border-2 border-dashed border-(--color-accent) rounded-lg pointer-events-none">
          <span className="text-(--color-accent) text-sm font-medium">Drop files here</span>
        </div>
      )}

      <Popover open={showAutoComplete || showSkillMenu} modal={false}>
      <PopoverAnchor asChild>
      <div className="relative">
        <input
          ref={fileInputRef}
          type="file"
          multiple
          className="hidden"
          onChange={handleFileInputChange}
          data-testid="file-input"
        />

        <div className="flex flex-col rounded-xl bg-(--color-bg-secondary) border border-(--color-border-secondary) focus-within:border-(--color-accent)/80 focus-within:ring-1 focus-within:ring-(--color-accent)/80">
          {/* docs/218 — "start from the latest base" control. Lives INSIDE the
              border as the top row (placement B) — same containment as the
              footer controls, so the input's corners never change. Shown only
              when the session is reset-eligible AND the setting is on; the
              per-send untick is non-sticky. */}
          {showResetControl && (
            <div className="rounded-t-xl border-b border-(--color-border-secondary) bg-(--color-accent-subtle)">
              <button
                type="button"
                data-testid="reset-merged-branch-control"
                aria-pressed={resetChecked}
                onClick={toggleResetControl}
                className="w-full flex items-start gap-2.5 px-3 pt-2.5 pb-1 text-left"
              >
                <span
                  className={`shrink-0 mt-0.5 grid place-items-center w-4 h-4 rounded ${
                    resetChecked
                      ? "bg-(--color-accent) text-white"
                      : "border border-(--color-border-secondary) bg-(--color-bg-tertiary)"
                  }`}
                >
                  {resetChecked && <CheckIcon size={12} weight="bold" />}
                </span>
                <span className="min-w-0">
                  <span className="flex items-center gap-1.5 text-xs font-medium text-(--color-text-primary)">
                    <GitBranchIcon size={ICON_SIZE.XS} /> Start from the latest base
                  </span>
                  <span className="block text-[11px] text-(--color-text-tertiary) mt-0.5">
                    Your PR merged — this branch will reset to the latest base before your message runs, so the agent builds on current code.
                  </span>
                </span>
              </button>
              {/* The padding is split between the two rows: they abut, so all of it on the
                  row above would make a near-miss untick the other control. */}
              {showCompactControl && (
                <button
                  type="button"
                  data-testid="compact-context-control"
                  aria-pressed={compactChecked}
                  onClick={toggleCompactControl}
                  className="w-full flex items-start gap-2.5 px-3 pt-1.5 pb-2.5 text-left"
                >
                  <span
                    className={`shrink-0 mt-0.5 grid place-items-center w-4 h-4 rounded ${
                      compactChecked
                        ? "bg-(--color-accent) text-white"
                        : "border border-(--color-border-secondary) bg-(--color-bg-tertiary)"
                    }`}
                  >
                    {compactChecked && <CheckIcon size={12} weight="bold" />}
                  </span>
                  <span className="min-w-0">
                    <span className="flex items-center gap-1.5 text-xs font-medium text-(--color-text-primary)">
                      <BroomIcon size={ICON_SIZE.XS} /> Compact the context
                    </span>
                    {compactUnderMinimum && (
                      <span
                        data-testid="compact-context-under-minimum"
                        className="block text-[11px] text-(--color-text-tertiary) mt-0.5"
                      >
                        The context is under {compactionMinimum.toLocaleString("en-US")} tokens, so no compaction runs.
                        Send <code className="font-mono">/compact</code> to compact it anyway.
                      </span>
                    )}
                  </span>
                </button>
              )}
            </div>
          )}
          {/* Attachment chips — rendered inside the input box, above the
              textarea, so they're visually contained within the input dialog
              rather than floating above it and overlapping the chat history. */}
          {(pendingFiles.length > 0 || displayUploads.length > 0) && (
            <div className="px-3 pt-3 space-y-2">
              {pendingFiles.length > 0 && onRemoveFile && (
                <FileAttachmentChips files={pendingFiles} onRemove={onRemoveFile} />
              )}
              {displayUploads.length > 0 && (
                <FileUploadChips uploads={displayUploads} onRemove={handleRemoveUploadChip} onRetry={handleRetryUploadChip} />
              )}
            </div>
          )}

          {/* docs/257 req 3 — while `disabledReason` is set the textarea renders
              EMPTY and disabled, with the reason as its placeholder. Empty
              because the value is controlled: a per-session draft or a
              `setPrefillText` seed would otherwise cover the explanation with
              text that cannot be sent. The draft survives in the store and
              returns the moment the install becomes runnable. */}
          <textarea
            ref={textareaRef}
            // Carries the surface so a hotkey can tell the conversation
            // composer from the quick-capture overlay's copy of it
            // (`useChatSearchHotkey`).
            data-chat-input={surface}
            value={inert ? "" : text}
            disabled={inert}
            onChange={handleTextChange}
            onKeyDown={handleKeyDown}
            onBlur={handleBlur}
            onPaste={handlePaste}
            placeholder={disabledReason ?? "Describe what to build... (type @ to attach files)"}
            rows={1}
            className="w-full resize-none bg-transparent px-4 pt-3 pb-2 text-sm text-(--color-text-primary) placeholder-(--color-text-tertiary) focus:outline-none field-sizing-content max-h-[40vh] overflow-y-auto disabled:cursor-not-allowed"
          />

          {/* ── Narrow toolbar row (docs/260) ──────────────────────────────
              Below 700px of the COMPOSER's own width — not the window's — the
              harness, model and reasoning controls leave the row and live behind
              `ComposerSettingsMenu`, whose anchor carries the active role or the model
              (docs/260-composer-toolbar-layout reqs 3, 4, 6).

              The overflow guarantee (req 1) is structural, not arithmetic:
              mic/stop/send sit OUTSIDE the clipping group and are `shrink-0`,
              so no amount of content on the left can move them. Inside the
              group the anchor is the only elastic item, so the model name
              ellipsises first and the ring is only ever cut at the group's
              edge — which is flush against the mic (no gap), so it reads as
              clipped by the mic's own square (req 8). Measured: the ring only
              starts to be cut below ~280px, narrower than any phone. */}
          {narrowComposer ? (
            <div className="flex items-center px-2 pb-2">
              <div className="flex flex-1 min-w-0 items-center gap-1 overflow-hidden">
                <WithTooltip label="Add files">
                  <button
                    onClick={handleAttachClick}
                    disabled={inert}
                    className="flex shrink-0 items-center justify-center rounded-lg p-1.5 text-(--color-text-tertiary) transition-colors hover:bg-(--color-bg-hover) hover:text-(--color-text-secondary) disabled:cursor-not-allowed disabled:opacity-30 disabled:hover:bg-transparent disabled:hover:text-(--color-text-tertiary)"
                    aria-label="Add files"
                  >
                    <PlusIcon size={ICON_SIZE.SM} />
                  </button>
                </WithTooltip>

                {/* Permission mode and network access share this control and are absent from
                    the settings menu (docs/285-network-mode-at-session-creation reqs 5, 6).
                    It precedes the settings anchor, the group's one elastic item, which only
                    the fixed context ring may follow (docs/260-composer-toolbar-layout reqs
                    7, 8). */}
                {(onPermissionModeChange ?? network) && (
                  <div className="flex shrink-0 items-center">
                    <PermissionModeSelector
                      mode={permissionMode}
                      onChange={onPermissionModeChange ?? (() => {})}
                      agents={agents}
                      activeAgentId={activeAgentId}
                      modelInfo={modelInfo}
                      disabled={inert}
                      {...(network ? { network } : {})}
                    />
                  </div>
                )}

                <ComposerSettingsMenu
                  // Remount after a role change so picker state cannot outlive the role.
                  key={`${sessionId ?? "__new__"}:${roleInForce ?? ""}`}
                  agents={agents}
                  activeAgentId={activeAgentId}
                  onAgentChange={onAgentChange}
                  onModelChange={onModelChange}
                  onReasoningChange={onReasoningChange}
                  sessionReasoning={sessionReasoning}

                  {...(onRoleChange
                    ? {
                        onRoleChange: (name: string | undefined) => {
                          setPendingRole(name);
                          onRoleChange(name);
                        },
                      }
                    : {})}
                  {...(roleInForce ? { sessionRoleName: roleInForce } : {})}
                  roleParamsRevealed={roleParamsRevealed}
                  onAdjustRoleParameters={revealRoleParameters}
                  onRoleSelected={foldRoleParameters}
                  onLeaveRole={leavePendingRole}
                  roleLocked={roleLocked}
                  modelInfo={modelInfo ?? null}
                  hasActiveSession={hasActiveSession}

                  seedFromHistory={!sessionId}

                  disabled={inert}
                  pickersLocked={settingsLocked}
                />

                {surface === "chat" && (modelInfo ?? contextTokens > 0) && (
                  <div className="flex shrink-0 items-center">
                    <ContextDialMount
                      modelInfo={modelInfo ?? null}
                      contextTokensFallback={contextTokens}
                      onOpenUsageDetails={onOpenUsageDetails}
                      onCompact={handleCompact}
                      compact
                    />
                  </div>
                )}
              </div>

              {voiceInputEnabled && !inert && (
                <div className="flex shrink-0 items-center">
                  <MicButton
                    voice={voice}
                    large={isMobile}
                    hotkeyLabel={formatHotkeyLabel(isOverlay ? voiceHotkeyModeB : voiceHotkeyModeA)}
                    onOpenSettings={() => {
                      const ui = useUiStore.getState();
                      ui.setSettingsTab("voice");
                      ui.setSettingsOpen(true);
                    }}
                  />
                </div>
              )}
              {voiceInputEnabled && !inert && isMobile && <MobileRecordingOverlay voice={voice} />}

              {isLoading && onInterrupt ? (
                <>
                  <WithTooltip label="Stop the agent">
                    <button
                      onClick={onInterrupt}
                      className={`ml-1 flex shrink-0 items-center justify-center rounded-lg ${isMobile ? "p-3 min-h-11 min-w-11" : "p-2"} bg-(--color-error) text-white transition-colors hover:brightness-110`}
                      aria-label="Stop the agent"
                      data-testid="stop-button"
                    >
                      <StopIcon size={isMobile ? ICON_SIZE.MD : ICON_SIZE.SM} weight="fill" />
                    </button>
                  </WithTooltip>
                  {liveSteeringActive && (
                    <button
                      onClick={handleSubmit}
                      disabled={sendBlocked}
                      {...(sendBlockedReason ? { title: sendBlockedReason } : {})}
                      className={`ml-1 flex shrink-0 items-center justify-center rounded-lg ${isMobile ? "p-3 min-h-11 min-w-11" : "p-2"} bg-(--color-accent) text-white transition-colors hover:bg-(--color-accent-hover) disabled:cursor-not-allowed disabled:opacity-30`}
                      aria-label="Send message"
                      data-testid="send-button"
                    >
                      <ArrowUpIcon size={isMobile ? ICON_SIZE.MD : ICON_SIZE.SM} weight="bold" />
                    </button>
                  )}
                </>
              ) : (
                <button
                  onClick={handleSubmit}
                  disabled={sendBlocked}
                  {...(sendBlockedReason ? { title: sendBlockedReason } : {})}
                  className={`ml-1 flex shrink-0 items-center justify-center rounded-lg ${isMobile ? "p-3 min-h-11 min-w-11" : "p-2"} bg-(--color-accent) text-white transition-colors hover:bg-(--color-accent-hover) disabled:cursor-not-allowed disabled:opacity-30`}
                  aria-label="Send message"
                  data-testid="send-button"
                >
                  <ArrowUpIcon size={isMobile ? ICON_SIZE.MD : ICON_SIZE.SM} weight="bold" />
                </button>
              )}
            </div>
          ) : (
          /* Toolbar row — below textarea.
              Desktop keeps the conventional split (add/mic/mode on the left,
              cost/model/send on the right) to match Claude Code and other
              desktop chat UIs. On mobile the order is swapped via CSS `order`
              so the frequently-tapped mic + send sit together as large thumb
              targets on the right, and the rarely-tapped add/mode/cost/model
              pack to the left (docs/144). The numeric `order` values leave gaps
              so items can be inserted later without renumbering.

              docs/260 — this is now the WIDE row: it renders only when the
              composer is at least 700px across. The `isMobile` order swaps stay
              because a tablet can be both `isMobile` and ≥700px wide. */
          <div className="flex items-center gap-1 px-2 pb-2">
            {/* Add files button. Enabled even before a session is ready —
                files attached then are buffered by useFileUpload and uploaded
                once sessionId resolves — but NOT while `disabledReason` is set:
                attaching to a message that cannot be sent is the same dead
                input as typing one (docs/257 req 3). */}
            <div className="flex items-center shrink-0" style={{ order: 10 }}>
            <WithTooltip label="Add files">
            <button
              onClick={handleAttachClick}
              disabled={inert}
              className="flex items-center justify-center shrink-0 rounded-lg p-1.5 text-(--color-text-tertiary) hover:text-(--color-text-secondary) hover:bg-(--color-bg-hover) transition-colors disabled:opacity-30 disabled:cursor-not-allowed disabled:hover:bg-transparent disabled:hover:text-(--color-text-tertiary)"
              aria-label="Add files"
            >
              <PlusIcon size={ICON_SIZE.SM} />
            </button>
            </WithTooltip>
            </div>

            {/* Mic — dictation entry point (docs/144). Only when voice input is
                enabled in settings, so the endpoint surface stays off for users
                who don't opt in. On mobile it moves to the right, just left of
                Send (order 60); on desktop it stays in the left group (20). */}
            {/* docs/257 req 3 — hidden rather than disabled while the input is
                inert: MicButton is a state machine (recording / transcribing /
                error popover) with nothing to disable, and a visible mic that
                does nothing is the dead control req 10 refuses to show. */}
            {voiceInputEnabled && !inert && (
              <div className="flex items-center shrink-0" style={{ order: isMobile ? 60 : 20 }}>
                <MicButton
                  voice={voice}
                  large={isMobile}
                  hotkeyLabel={formatHotkeyLabel(isOverlay ? voiceHotkeyModeB : voiceHotkeyModeA)}
                  onOpenSettings={() => {
                    const ui = useUiStore.getState();
                    ui.setSettingsTab("voice");
                    ui.setSettingsOpen(true);
                  }}
                />
              </div>
            )}

            {/* Mobile-only full-screen recording surface (docs/144): a big
                central Stop button + Cancel, shown while recording. Desktop
                keeps the inline icon + push-to-talk hotkey. Out of flow
                (fixed) and null when idle, so its default order is harmless. */}
            {voiceInputEnabled && !inert && isMobile && <MobileRecordingOverlay voice={voice} />}

            {/* Permission mode selector (3-state, agent-aware — docs/138), which
                docs/285 also made the session's network control (reqs 5, 6): one
                trigger, the same on every viewport, for new and running sessions
                alike. It renders for a network section alone, so a harness with
                one permission mode (Codex) keeps the control rather than taking
                network access down with it. */}
            {(onPermissionModeChange ?? network) && (
              <div className="flex items-center shrink-0" style={{ order: isMobile ? 20 : 30 }}>
                <PermissionModeSelector
                  mode={permissionMode}
                  onChange={onPermissionModeChange ?? (() => {})}
                  agents={agents}
                  activeAgentId={activeAgentId}
                  modelInfo={modelInfo}
                  disabled={inert}
                  {...(network ? { network } : {})}
                />
              </div>
            )}

            {/* Spacer — splits the left (infrequent) group from the right
                (mic + send). After mode on desktop (40), after the model
                selector on mobile (50). */}
            <div className="flex-1" style={{ order: isMobile ? 50 : 40 }} />

            {/* The wide row's clipping group: labels are cut here, so the mic and Send stay
                outside it and are never pushed off the row (docs/260-composer-toolbar-layout
                reqs 1, 8). */}
            <div
              className="flex min-w-0 items-center gap-1 overflow-hidden"
              style={{ order: isMobile ? 30 : 50 }}
              data-testid="wide-row-clip-group"
            >
            {surface === "chat" && (modelInfo ?? contextTokens > 0) && (
              <div className="flex items-center shrink-0">
                <ContextDialMount
                  modelInfo={modelInfo ?? null}
                  contextTokensFallback={contextTokens}
                  onOpenUsageDetails={onOpenUsageDetails}
                  onCompact={handleCompact}
                />
              </div>
            )}

            {/* docs/272-user-selectable-roles reqs 5, 14, 16 — the role control. It sits at the
                head of the three selectors it can replace, because when a role
                is in force it stands exactly where they would have. Inside the
                clip group with them, and cheap to keep there: a row showing a
                role is SHORTER than today's, so this can only reduce the width
                pressure docs/260 manages, never add to it. */}
            {showRoleControl && (
              <div className="flex items-center shrink-0">
                <RoleSelector
                  roles={roles}
                  {...(roleInForce ? { selectedRole: roleInForce } : {})}
                  onSelectRole={(name) => {

                    foldRoleParameters();
                    setPendingRole(name);
                    onRoleChange?.(name);
                  }}
                  {...(roleInForce && !roleParamsRevealed
                    ? { onAdjustParameters: revealRoleParameters }
                    : {})}
                  locked={roleLocked}
                  disabled={settingsLocked || inert}
                />
              </div>
            )}

            {/* docs/252 phase 3 — harness and model are two controls, not one
                grouped dropdown. The harness is irreversible once the session
                pins it and the model is not, so the asymmetry is structural
                rather than a lock badge inside a menu.

                docs/272 req 5 — hidden while a role is in force and its
                parameters have not been asked for: the role IS these three, so
                restating them says nothing the user did not just decide. */}
            {onAgentChange && roleParamsRevealed && (
              <div className="flex items-center shrink-0">
                <HarnessSelector
                  agents={agents}
                  activeAgentId={activeAgentId}

                  onAgentChange={(id) => { leavePendingRole(); onAgentChange(id); }}
                  hasActiveSession={hasActiveSession}

                  seedFromHistory={!sessionId}

                  disabled={settingsLocked || inert}
                />
              </div>
            )}
            {onAgentChange && roleParamsRevealed && (
              <div className="flex items-center shrink-0">
                <ModelSelector
                  agents={agents}
                  activeAgentId={activeAgentId}
                  onModelChange={(selection) => { leavePendingRole(); onModelChange?.(selection); }}
                  modelInfo={modelInfo ?? null}
                  hasActiveSession={hasActiveSession}
                  seedFromHistory={!sessionId}
                  disabled={settingsLocked || inert}
                />
              </div>
            )}

            {/* docs/217 — Control B: per-session reasoning effort, beside the
                model selector. Self-hides when the active agent has no knob. */}
            {onReasoningChange && roleParamsRevealed && (
              <div className="flex items-center shrink-0">
                <ReasoningSelector
                  // Key on the session so the optimistic pick never lingers across a switch.
                  key={sessionId ?? "__new__"}
                  agent={displayedHarnessAgent}
                  sessionReasoning={sessionReasoning}
                  onChange={(effort) => { leavePendingRole(); onReasoningChange(effort); }}
                  disabled={settingsLocked || inert}
                  seedFromHistory={!hasActiveSession}
                />
              </div>
            )}

            </div>

            {/* Send / Stop button — pinned right (order 80) with a small gap
                from the item before it. On mobile the icon (MD) and hit area
                (≥44px) grow to match the bottom-bar thumb targets; desktop
                stays compact (docs/144). */}
            <div className="flex items-center gap-1 shrink-0 ml-1" style={{ order: 80 }}>
            {isLoading && onInterrupt ? (
              <>
                <WithTooltip label="Stop the agent">
                <button
                  onClick={onInterrupt}
                  className={`flex items-center justify-center shrink-0 rounded-lg ${isMobile ? "p-3 min-h-11 min-w-11" : "p-2"} bg-(--color-error) text-white hover:brightness-110 transition-colors`}
                  aria-label="Stop the agent"
                  data-testid="stop-button"
                >
                  <StopIcon size={isMobile ? ICON_SIZE.MD : ICON_SIZE.SM} weight="fill" />
                </button>
                </WithTooltip>
                {liveSteeringActive && (
                  <button
                    onClick={handleSubmit}
                    disabled={sendBlocked}
                    {...(sendBlockedReason ? { title: sendBlockedReason } : {})}
                    className={`flex items-center justify-center shrink-0 rounded-lg ${isMobile ? "p-3 min-h-11 min-w-11" : "p-2"} bg-(--color-accent) text-white hover:bg-(--color-accent-hover) transition-colors disabled:opacity-30 disabled:cursor-not-allowed`}
                    aria-label="Send message"
                    data-testid="send-button"
                  >
                    <ArrowUpIcon size={isMobile ? ICON_SIZE.MD : ICON_SIZE.SM} weight="bold" />
                  </button>
                )}
              </>
            ) : (
              <button
                onClick={handleSubmit}
                disabled={sendBlocked}
                {...(sendBlockedReason ? { title: sendBlockedReason } : {})}
                className={`flex items-center justify-center shrink-0 rounded-lg ${isMobile ? "p-3 min-h-11 min-w-11" : "p-2"} bg-(--color-accent) text-white hover:bg-(--color-accent-hover) transition-colors disabled:opacity-30 disabled:cursor-not-allowed`}
                aria-label="Send message"
                data-testid="send-button"
              >
                <ArrowUpIcon size={isMobile ? ICON_SIZE.MD : ICON_SIZE.SM} weight="bold" />
              </button>
            )}
            </div>
          </div>
          )}

          {/* Cleanup fell through to the raw transcript — non-fatal, dismissed
              on the next successful dictation (docs/144). */}
          {voice.cleanupWarning && (
            <div className="px-3 pb-2 text-xs text-(--color-text-tertiary)">
              {voice.cleanupWarning}
            </div>
          )}
        </div>
      </div>
      </PopoverAnchor>
      {showAutoComplete && (
        <FileAutoComplete
          query={autoCompleteQuery}
          fileTree={fileTree}
          onSelect={handleAutoCompleteSelect}
          onDismiss={handleAutoCompleteDismiss}
          uploadPaths={allUploads.filter((u) => u.status === "ready" && u.path).map((u) => u.path!)}
        />
      )}
      {showSkillMenu && (
        <SkillAutoComplete
          query={skillQuery}
          skills={skills}
          commands={slashCommands}
          tokenPrefix={skillTokenPrefix}
          onSelect={handleSkillSelect}
          onCommandSelect={handleCommandSelect}
          onDismiss={handleSkillDismiss}
        />
      )}
      </Popover>
    </div>
  );
}
