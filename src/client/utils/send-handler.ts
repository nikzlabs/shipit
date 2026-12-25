import type { SendPayload } from "../components/MessageInput/MessageInput.js";
import { useSessionStore } from "../stores/session-store.js";
import { useSettingsStore } from "../stores/settings-store.js";
import { useFileStore } from "../stores/file-store.js";
import { useUiStore } from "../stores/ui-store.js";
import { sendGoalControlFrame, sendUserTurn } from "./send-user-turn.js";
import { buildAttachmentPlan } from "./attachment-plan.js";
import { isReviewCommand, resolveReviewRequest } from "./review-command.js";
import { composeReviewMessage } from "./compose-review-body.js";
import { newSessionDraftKey, promoteDraft } from "../voice/draft-transcripts.js";
import { parseGoalCommand } from "../../server/shared/goal-command.js";

export interface SendDeps {
  /** Put a frame on the wire. `false` means the bytes never left the browser. */
  send: (data: unknown) => boolean;
  requestPermission: () => void;
  disableAutoFix: () => void;
  navigate: (to: string, opts: { replace: boolean }) => unknown;

  isNewSessionRoute: boolean;
  newSessionRepoSlug?: string;
}

/** The new-session draft becomes this session's, with the dictation that belongs to it. */
function openStartedSession(deps: SendDeps, sessionId: string): void {
  if (deps.newSessionRepoSlug) promoteDraft(newSessionDraftKey(deps.newSessionRepoSlug), sessionId);
  void deps.navigate(`/session/${sessionId}`, { replace: true });
}

export function runSend(deps: SendDeps, payload: SendPayload): boolean {
  const { send, requestPermission, disableAutoFix, isNewSessionRoute } = deps;
  const {
    text,
    uploadRefs,
    uploads: payloadUploads,
    dictated,
  } = payload;

  const trimmed = text.trim();

  const plan = buildAttachmentPlan({
    text: trimmed,
    uploadRefs,
    uploads: payloadUploads,
    pendingFiles: useSettingsStore.getState().pendingFiles,
  });
  if (isReviewCommand(trimmed)) {
    const reviewSettings = useSettingsStore.getState();
    const request = resolveReviewRequest({
      text: trimmed,
      sessionId: useSessionStore.getState().sessionId,
      turnRunning: useSessionStore.getState().isLoading,
      previewFile: useFileStore.getState().previewFile,
      subAgentsEnabled: reviewSettings.enableSubAgents,
    });

    if (!request.ok) {
      useUiStore.getState().setToast({ message: request.message });
      return false;
    }
    const { sessionId: sid, targetFile } = request;
    const prompt = composeReviewMessage(targetFile);

    // docs/218 + docs/295 — `/review` is still a composer send, so `sendUserTurn`
    // carries the per-send tick boxes and spends them when it goes.
    const reviewSent = sendUserTurn({
      sessionId: sid,
      frame: { text: prompt, sessionId: sid, ...plan.frame },
      bubble: { role: "user", text: prompt, ...plan.bubble },
      activity: "Reviewing...",
      dispatch: (frame) => send(frame),
    });
    // A refused send clears nothing and does not navigate, so the user can retry
    // (docs/293-send-with-attachments req 4).
    if (!reviewSent) return false;

    if (isNewSessionRoute) openStartedSession(deps, sid);
    useFileStore.getState().closePreview();
    if (plan.clearAttachments) reviewSettings.clearPendingFiles();
    return true;
  }

  // docs/154 — a goal command the server answers (or refuses) starts no turn, so
  // no bubble and no spinner. docs/297, docs/298 — an action marked "turn" is an
  // ordinary message: `/goal <objective>` makes the CLI itself start working.
  const goalSessionId = useSessionStore.getState().sessionId;
  const ui = useUiStore.getState();
  const goalCommand = parseGoalCommand(trimmed);
  const goalAgent = ui.agentList.find((a) => a.id === ui.activeAgentId);
  if (goalSessionId && goalCommand && goalAgent?.supportsGoals) {
    const mode = goalAgent.goalActions ? goalAgent.goalActions[goalCommand.action] : "control";
    if (mode !== "turn") {
      // Starts no turn, so there is nothing for a reset or a compaction to
      // apply to — see `sendGoalControlFrame` for the server branch proving it.
      return sendGoalControlFrame(trimmed, goalSessionId, send);
    }
  }

  requestPermission();
  disableAutoFix();
  const session = useSessionStore.getState();
  const settings = useSettingsStore.getState();
  useUiStore.getState().setShowTemplates(false);
  const filesForMessage = plan.bubble.files;
  const imagesForMessage = plan.bubble.images;
  const uploadPathsForMessage = plan.bubble.uploadPaths;

  const currentSessionId = session.sessionId;
  if (currentSessionId) {

    if (isNewSessionRoute) openStartedSession(deps, currentSessionId);

    // The issue ref belongs only to the session it was picked for.
    const pendingIssue = useSessionStore.getState().pendingIssueRef;
    const issueRef =
      pendingIssue?.sessionId === currentSessionId ? pendingIssue.ref : undefined;

    const sent = sendUserTurn({
      sessionId: currentSessionId,
      frame: {
        text,
        sessionId: currentSessionId,
        ...(issueRef ? { issueRef } : {}),
        ...plan.frame,
        permissionMode: (() => {
          const pm = settings.getPermissionMode(currentSessionId);
          return pm !== "auto" ? pm : undefined;
        })(),
        ...(dictated ? { dictated: true } : {}),
      },
      bubble: {
        role: "user",
        text,
        files: filesForMessage,
        images: imagesForMessage,
        uploadPaths: uploadPathsForMessage,
      },
      activity: "Thinking...",
      dispatch: (frame) => {
        if (send(frame)) return true;
        // Dropped — e.g. the socket is still connecting after a claim on
        // /{slug}/new. Stash for `useConnectionSync` to flush, and report
        // accepted: the frame is not lost, so the intent is spent with it.
        useSessionStore.getState().setPendingWsMessage(frame);
        return true;
      },
    });

    if (issueRef && sent) useSessionStore.getState().setPendingIssueRef(undefined);

    if (!sent) return false;
  } else {

    console.warn("[session] No active session — cannot send message");
    session.setMessages((prev) => [
      ...prev,
      {
        role: "user",
        text,
        files: filesForMessage,
        images: imagesForMessage,
        uploadPaths: uploadPathsForMessage,
      },
    ]);
  }
  if (plan.clearAttachments) settings.clearPendingFiles();

  return true;
}
