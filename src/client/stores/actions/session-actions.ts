import { useSessionStore } from "../session-store.js";
import { useGitStore } from "../git-store.js";
import { useFileStore } from "../file-store.js";
import { useTerminalStore } from "../terminal-store.js";
import { useLogStore } from "../log-store.js";
import { useUiStore } from "../ui-store.js";
import { usePreviewStore } from "../preview-store.js";
import { usePresentStore } from "../present-store.js";
import { usePrStore } from "../pr-store.js";
import { useSettingsStore } from "../settings-store.js";
import { useRepoStore } from "../repo-store.js";
import { useIssueRuleStore } from "../issue-rule-store.js";
import { useScheduleStore } from "../schedule-store.js";
import { useIssuesStore } from "../issues-store.js";
import { usePluginReposStore } from "../plugin-repos-store.js";
import { dropPredictedQueueEntry } from "../../utils/predicted-queue.js";
import type { AgentId, PermissionMode, SessionInfo } from "../../../server/shared/types.js";

function sessionRepoUrl(sessionId?: string): string | null {
  const session = useSessionStore.getState();
  const id = sessionId ?? session.sessionId;
  if (!id) return useRepoStore.getState().activeRepoUrl ?? null;
  const found = session.sessions.find((s) => s.id === id);
  if (found) return found.remoteUrl ?? null;
  // A claimed session is in no list before its first message.
  const claimedFor = useRepoStore.getState().sessionRepoUrls[id];
  return claimedFor === undefined ? `session:${id}` : claimedFor || null;
}

export function scopeIssuesToSession(sessionId?: string) {
  useIssuesStore.getState().setRepoScope(sessionRepoUrl(sessionId));
}

/**
 * A page opened on a session has not scoped its issues yet. Do it when that session is left,
 * because the next scope decides whether the repository changes.
 */
export function scopeIssuesOnLeave(sessionId: string | undefined) {
  if (sessionId && useIssuesStore.getState().repoScope === null) scopeIssuesToSession(sessionId);
}

/** `newSessionRepoUrl` is the repository of the session about to be claimed, if any. */
export function resetSessionState(newSessionRepoUrl?: string) {
  discardHeldFirstMessage(
    "Your message wasn't sent — you left the session before it was ready.",
  );
  useSessionStore.getState().reset();
  useGitStore.getState().reset();
  useFileStore.getState().reset();
  useTerminalStore.getState().reset();
  useLogStore.getState().reset();
  useUiStore.getState().reset();
  usePreviewStore.getState().reset();
  usePresentStore.getState().reset();
  // As in `resumeSessionInternal`: a file chip names a file of the session being left.
  useSettingsStore.getState().clearPendingFiles();

  usePluginReposStore.getState().reset();

  if (newSessionRepoUrl) useIssuesStore.getState().setRepoScope(newSessionRepoUrl);
  else scopeIssuesToSession();
}

/**
 * docs/291-composer-before-claim: a stashed message is flushed to whatever session the store
 * then holds, so leaving its session must drop the stash, its bubble or queue row and the
 * spinner, and tell the user. A no-op when nothing is held.
 */
export function discardHeldFirstMessage(reason: string) {
  const session = useSessionStore.getState();
  const held = session.pendingWsMessage;
  if (!held) return;
  const requestId = held.requestId;
  session.setPendingWsMessage(undefined);
  session.setMessages((prev) => prev.filter((m) => m.clientRequestId !== requestId));
  // The optimistic state is a queue row instead of a bubble when a compaction
  // was predicted to run first; undo whichever one this send made.
  if (typeof requestId === "string") dropPredictedQueueEntry(requestId);
  session.setIsLoading(false);
  session.setActivity(undefined);
  useUiStore.getState().setToast({ message: reason, variant: "error" });
}

export function resumeSessionInternal(sessionId: string) {

  const outgoingSessionId = useSessionStore.getState().sessionId;

  // The socket does not move for the same id, so no attach would restore a cleared transcript
  // (planning#467).
  if (outgoingSessionId === sessionId) return;

  discardHeldFirstMessage(
    "Your message wasn't sent — you switched sessions before it was ready.",
  );
  const preview = usePreviewStore.getState();
  if (outgoingSessionId) preview.snapshotSession(outgoingSessionId);
  scopeIssuesOnLeave(outgoingSessionId);

  const session = useSessionStore.getState();
  session.setSessionId(sessionId);
  session.setMessages([]);
  session.setIsLoading(false);
  session.setActivity(undefined);
  session.setQueuedMessages([]);
  // A file chip names a file of the outgoing session's workspace, not of this one's.
  useSettingsStore.getState().clearPendingFiles();
  session.setContainerFreshness(null);
  session.setRestartScheduled(false);

  // Queues the incoming attach snapshot until its `GET /history` baseline lands.
  session.setHistoryLoaded(false);

  session.setCompacting(false);

  // The incoming session's socket sends its own; an older copy may be out of date.
  useSessionStore.setState({ subAgentSpawns: {}, armedItems: [], sessionDetails: {} });
  // Notices of the outgoing session. The health strip clears its own only while it is mounted.
  useSessionStore.setState({
    rescueState: null,
    recoveryActionError: null,
    interruptError: null,
    pauseNotice: null,
    memoryExhausted: null,
    secretBlock: null,
  });
  useUiStore.getState().setShowTemplates(false);

  useFileStore.getState().reset();
  useGitStore.getState().reset();
  useTerminalStore.getState().reset();
  useLogStore.getState().reset();
  useUiStore.getState().reset();
  usePresentStore.getState().reset();

  // so the incoming session never gates its tab (or warn dot) on them. The

  usePluginReposStore.getState().reset();

  scopeIssuesToSession(sessionId);

  preview.restoreSession(sessionId);

}

export function handleSessionResume(
  sessionId: string,
  navigate: (path: string) => void,
) {
  // Move the route first. App chrome is intentionally keyed to the URL so a
  // late async store write cannot visually hijack the session being viewed.

  navigate(`/session/${sessionId}`);
  resumeSessionInternal(sessionId);
}

export function fullResetAllStores() {
  useSessionStore.getState().reset();
  useGitStore.getState().reset();
  useFileStore.getState().reset();
  useTerminalStore.getState().reset();
  useLogStore.getState().reset();
  useUiStore.getState().reset();
  usePreviewStore.getState().reset();

  usePreviewStore.getState().clearPreviewPaths();

  usePreviewStore.getState().clearViewportMemory();

  usePreviewStore.getState().clearPreviewTargetMemory();
  usePresentStore.getState().reset();
  usePluginReposStore.getState().reset();
  usePrStore.getState().reset();
  useSettingsStore.getState().reset();
  useRepoStore.getState().reset();
  useScheduleStore.getState().reset();
  useIssueRuleStore.getState().reset();

  useIssuesStore.setState({ repoScope: null, trackers: [], infoByTracker: {} });
  useIssuesStore.getState().reset();
}

export async function createHeadlessSession(opts: {
  repoUrl: string;
  initialPrompt: string;
  agent?: AgentId;
  model?: string;

  reasoning?: string;

  role?: string;
  /**
   * docs/175 — arm auto-merge for the new session at creation time. Per-session
   * and never persisted (decision #1): the overlay does NOT remember it in
   * localStorage, unlike the model/agent pickers.
   */
  armAutoMerge?: boolean;
  /**
   * docs/285 reqs 2, 3 — the network mode picked in the overlay, in force from
   * this session's first turn. `true` = Contained, `false` = Open; omitted means
   * inherit the workspace setting, which is where every new session starts
   * (req 8). Like `armAutoMerge`, never persisted.
   */
  networkMode?: boolean;
  permissionMode?: PermissionMode;

  dictated?: boolean;

  files?: File[];
}): Promise<SessionInfo> {
  const { files, ...jsonBody } = opts;
  let res: Response;
  if (files && files.length > 0) {
    const form = new FormData();

    for (const [k, v] of Object.entries(jsonBody)) {
      if (v === undefined) continue;

      form.append(k, typeof v === "string" ? v : String(v));
    }
    for (const f of files) {
      form.append("file", f, f.name);
    }
    res = await fetch("/api/sessions/headless", {
      method: "POST",
      headers: { Accept: "application/json" },
      body: form,
    });
  } else {
    res = await fetch("/api/sessions/headless", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify(jsonBody),
    });
  }
  const body = await res.json().catch(() => ({})) as { error?: string; session?: SessionInfo };
  if (!res.ok || !body.session) {
    throw new Error(body.error ?? `Failed to start quick session (${res.status})`);
  }
  useSessionStore.getState().setSessions((sessions) => {
    const without = sessions.filter((s) => s.id !== body.session!.id);
    return [body.session!, ...without];
  });
  return body.session;
}

export function startQuickSessionInBackground(
  opts: Parameters<typeof createHeadlessSession>[0],
  onCreated?: (session: SessionInfo) => void,
): void {
  void (async () => {
    try {
      const created = await createHeadlessSession(opts);
      onCreated?.(created);
    } catch (err) {
      useUiStore.getState().setToast({
        message: err instanceof Error ? err.message : "Couldn't start session — try again",
        variant: "error",
      });
    }
  })();
}
