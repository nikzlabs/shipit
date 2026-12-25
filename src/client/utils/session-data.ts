import type { ChatMessage } from "../components/MessageList.js";
import type { GitCommit } from "../components/GitHistory.js";
import type { FileTreeNode } from "../../server/shared/types.js";
import type { ArmedItem, SessionInfo, RepoInfo, TurnUsage, SessionUsage, RuntimeMode, CredentialRoute } from "../../server/shared/types.js";
import { turnContextTokens } from "../../server/shared/types.js";
import { getContextWindowForModel } from "../../server/shared/model-windows.js";
import type { ReviewerSlotView, RoleView } from "../../server/shared/types/agent-types.js";
import type { AgentOption, EligibleModelOption } from "../agent-types.js";
import type { TemplateInfo } from "./template-info.js";
import { adoptModelList } from "../../server/shared/catalogue/model-list.js";
import { useSessionStore } from "../stores/session-store.js";
import { useGitStore } from "../stores/git-store.js";
import { useFileStore } from "../stores/file-store.js";
import { usePreviewStore } from "../stores/preview-store.js";
import { useUiStore } from "../stores/ui-store.js";
import { useSettingsStore } from "../stores/settings-store.js";
import { hydrateSettingValues, refreshOwnRouteSettings } from "../stores/setting-hydration.js";
import { useRepoStore } from "../stores/repo-store.js";
import { useBugReportStore, type BugReportCardState } from "../stores/bug-report-store.js";
import { useEgressPromptStore, type EgressPromptCardState } from "../stores/egress-prompt-store.js";
import { usePermissionStore, type PermissionCardState } from "../stores/permission-store.js";
import { useIssueWriteStore } from "../stores/issue-write-store.js";
import { usePresentStore } from "../stores/present-store.js";
import { backgroundTaskLabel } from "../hooks/message-handlers/background-tasks.js";
import type { IssueWriteCard } from "../../server/shared/types.js";

interface PreviewStatusResponse {
  known: boolean;
  running: boolean;
  port: number;
  url: string;
  source: "detected";
  detectedPorts?: number[];
}

interface HistoryResponse {
  messages: {
    role: string;
    text: string;
    toolUse?: unknown[];
    toolResults?: { toolUseId: string; content: string; isError?: boolean; durationMs?: number }[];
    images?: unknown[];
    files?: unknown[];
    isError?: boolean;
    inProgress?: boolean;
    subagentEvents?: unknown[];
  }[];
  commits: GitCommit[];
  agentRunning?: boolean;

  backgroundTasks?: string[];

  armedItems?: ArmedItem[];

  turnUsage?: TurnUsage[];
  /** The last turn's window where the harness's route caps it below the model's. */
  contextWindowTokens?: number;

  sessionUsage?: SessionUsage | null;
  cumulativeInputTokens?: number;
  cumulativeOutputTokens?: number;
  rewindSnapshot?: {
    sessionId: string;
    action: "chat" | "code" | "both" | "fork";
    expiresAt: number;
  } | null;

  presentations?: {
    presentId: string;
    mimeType: string;
    title?: string;
    filePath: string;
    createdAt: string;
  }[];
}

interface BootstrapResponse {
  sessions: SessionInfo[];
  repos?: RepoInfo[];
  agents: AgentOption[];
  /** docs/318 — present while the server has a published model list in effect. */
  modelList?: unknown;
  templates: TemplateInfo[];
  githubStatus: { authenticated: boolean; username?: string; avatarUrl?: string; onboarded: boolean };
  settings: {

    canRunTurns?: boolean;

    harnessOnboardingCompletedAt?: string;
    gitIdentity: { name: string; email: string };
    systemPrompt: string;
    systemPromptOps?: string;
    memoryBudgetMb?: number | null;
    agentSystemInstructionsEnabled?: boolean;
    agentSystemInstructions?: string;
    autoCreatePr?: boolean;
    liveSteering?: boolean;
    autoResolveConflicts?: boolean;
    autoFixCi?: boolean;
    autoResetMergedBranch?: boolean;
    enableSubAgents?: boolean;
    sessionStatusCard?: boolean;
    providerAccounts?: CredentialRoute[];
    credentialRoutes?: CredentialRoute[];

    nonTurnModel?: { serviceId: string; billingMode: "sub" | "key"; modelId: string };

    nonTurnModelResolved?: {
      serviceId: string;
      billingMode: "sub" | "key";
      modelId: string;
      serviceName: string;
      label: string;
      harnessId?: string;
      execution?: "harness" | "direct";
      source: "pinned" | "default";
    };

    backgroundWorkModels?: EligibleModelOption[];

    reviewers?: ReviewerSlotView[];

    roles?: RoleView[];

    failoverCutoffs?: Record<string, { session: number; weekly: number }>;
    accountSelectionMode?: Record<string, "strict" | "balanced">;
  };

  runtimeMode?: RuntimeMode;

  tailnetPreviewHost?: string;
}

/**
 * Last request wins. Two loads for one session can overlap on a reconnect, and a stale answer
 * would rewind the live transcript and set `historyLoaded` too early.
 */
let historyLoadSeq = 0;

/**
 * Lets a newer load abort the older one, which saves its download. Abort, do not await it:
 * its connection may be dead. `historyLoadSeq` still decides, because an abort can lose the
 * race.
 */
let inFlightHistoryLoad: { seq: number; controller: AbortController } | null = null;

/**
 * Parsed `/history` answers by session, with their ETag. Used only on a `304`, so the server
 * decides that nothing changed. LRU, and bounded because a transcript is megabytes.
 */
const HISTORY_CACHE_LIMIT = 6;

interface HistoryCacheEntry {
  etag: string;
  data: HistoryResponse;
  /**
   * The `ChatMessage[]` this payload was last materialized into, memoized —
   * see `materializeTranscript`. Absent until the first install; dropped with
   * the entry when a fresh body replaces it, because a new payload can never
   * reuse the old payload's rows.
   */
  materialized?: ChatMessage[];
}

const historyCache = new Map<string, HistoryCacheEntry>();
interface FileTreeListing {
  tree: FileTreeNode[];
  persist: FileTreeNode[];
}

const treeCache = new Map<string, { etag: string; data: FileTreeListing }>();

function remember<T, E extends { etag: string; data: T }>(cache: Map<string, E>, key: string, etag: string, data: T): E {
  cache.delete(key);
  const entry = { etag, data } as E;
  cache.set(key, entry);
  while (cache.size > HISTORY_CACHE_LIMIT) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
  return entry;
}

/**
 * Mark an entry as most-recently-used. Called on a 304 as well as on a fresh
 * body — without it the map is FIFO despite the LRU intent, and the session the
 * user keeps returning to (which answers 304 every time, and so never gets
 * re-inserted) would age out and be re-downloaded in full.
 */
function touch(cache: Map<string, { etag: string; data: unknown }>, key: string): void {
  const entry = cache.get(key);
  if (!entry) return;
  cache.delete(key);
  cache.set(key, entry);
}

export function __resetHistoryCache(): void {
  historyCache.clear();
  treeCache.clear();
}

async function fetchFileTree(sessionId: string, signal: AbortSignal): Promise<FileTreeListing | null> {
  const cached = treeCache.get(sessionId);
  const res = await fetch(`/api/sessions/${sessionId}/files`, {
    signal,
    cache: "no-store",
    ...(cached ? { headers: { "If-None-Match": cached.etag } } : {}),
  });
  if (res.status === 304 && cached) {
    touch(treeCache, sessionId);
    return cached.data;
  }
  if (!res.ok) return null;
  const { tree, persist } = await res.json() as { tree: FileTreeNode[]; persist?: FileTreeNode[] };
  const listing = { tree, persist: persist ?? [] };
  const etag = res.headers?.get("etag");
  if (etag) remember(treeCache, sessionId, etag, listing);
  return listing;
}

/**
 * The same cached payload returns the same row objects, so memoized rows do not re-render on a
 * reconnect (docs/281-history-install-cost). Relies on rows being treated as immutable.
 */
function materializeTranscript(data: HistoryResponse, entry: HistoryCacheEntry | undefined): ChatMessage[] {
  if (entry?.materialized) return entry.materialized;

  const rows = data.messages.map((m) => ({
    ...m,
    streaming: m.inProgress ?? false,
  } as unknown as ChatMessage));
  if (entry) entry.materialized = rows;
  return rows;
}

/**
 * Runs on every completed load, a `304` included; never make it depend on a changed transcript.
 * On attach the server replays card messages; one that is missing here lands in its initial
 * state, and only this seed restores the persisted phase (planning#467).
 */
function seedCardStoresFromHistory(messages: HistoryResponse["messages"]): void {

  const persistedCards = messages
    .map((m) => (m as { bugReport?: BugReportCardState }).bugReport)
    .filter((b): b is BugReportCardState => !!b && typeof b.cardId === "string" && !!b.phase);
  if (persistedCards.length > 0) {
    useBugReportStore.getState().seedCards(persistedCards);
  }

  const persistedPermissions = messages
    .map((m) => (m as { permissionPrompt?: PermissionCardState }).permissionPrompt)
    .filter((p): p is PermissionCardState => !!p && typeof p.requestId === "string" && !!p.phase);
  if (persistedPermissions.length > 0) {
    usePermissionStore.getState().seedCards(persistedPermissions);
  }

  const persistedEgress = messages
    .map((m) => (m as { egressPrompt?: EgressPromptCardState }).egressPrompt)
    .filter((e): e is EgressPromptCardState => !!e && typeof e.cardId === "string" && !!e.phase);
  if (persistedEgress.length > 0) {
    useEgressPromptStore.getState().seedCards(persistedEgress);
  }

  const persistedWrites = messages
    .map((m) => (m as { issueWrite?: IssueWriteCard }).issueWrite)
    .filter((w): w is IssueWriteCard => !!w && typeof w.cardId === "string" && !!w.undoState);
  if (persistedWrites.length > 0) {
    useIssueWriteStore.getState().seedCards(persistedWrites);
  }
}

export async function loadSessionHistory(sessionId: string): Promise<void> {
  const seq = ++historyLoadSeq;
  const armedRevision = useSessionStore.getState().armedItemsRevision;

  inFlightHistoryLoad?.controller.abort();
  const controller = new AbortController();
  inFlightHistoryLoad = { seq, controller };
  let data: HistoryResponse;

  let cacheEntry: HistoryCacheEntry | undefined;

  // A failed file tree must not cost the user the transcript.
  const treePromise = fetchFileTree(sessionId, controller.signal).catch(() => null);
  try {
    const cached = historyCache.get(sessionId);
    const res = await fetch(`/api/sessions/${sessionId}/history`, {
      signal: controller.signal,

      cache: "no-store",
      ...(cached ? { headers: { "If-None-Match": cached.etag } } : {}),
    });
    if (res.status === 304 && cached) {
      data = cached.data;
      cacheEntry = cached;
      touch(historyCache, sessionId);
    } else {
      data = await res.json() as HistoryResponse;
      const etag = res.headers?.get("etag");
      if (etag) cacheEntry = remember(historyCache, sessionId, etag, data);
    }
  } catch (err) {

    if (controller.signal.aborted) return;
    throw err;
  } finally {
    if (inFlightHistoryLoad?.seq === seq) inFlightHistoryLoad = null;
  }
  const isStillActiveSession = () =>
    historyLoadSeq === seq && useSessionStore.getState().sessionId === sessionId;
  if (!isStillActiveSession()) {
    return;
  }
  const session = useSessionStore.getState();
  /**
   * Always replaces, also on a `304` (planning#467). `turn_snapshot` is queued until
   * `setHistoryLoaded(true)` below, so the running turn's tail lands on top.
   */
  session.setMessages(materializeTranscript(data, cacheEntry));

  seedCardStoresFromHistory(data.messages);

  usePresentStore.getState().hydrate(data.presentations ?? []);

  // A list that the socket brought meanwhile is the newer one.
  if (session.armedItemsRevision === armedRevision) useSessionStore.setState({ armedItems: data.armedItems ?? [] });

  const backgroundTasks = data.backgroundTasks ?? [];
  session.setBackgroundTaskSessions((prev) => {
    const next = new Map(prev);
    if (backgroundTasks.length > 0) { next.set(sessionId, backgroundTasks); } else { next.delete(sessionId); }
    return next;
  });

  if (data.agentRunning) {
    session.setIsLoading(true);
  } else if (backgroundTasks.length > 0) {

    session.setIsLoading(true);
    session.setActivity({ label: backgroundTaskLabel(backgroundTasks) });
  } else {
    session.setIsLoading(false);
    session.setActivity(undefined);
  }
  session.setHistoryLoaded(true);
  if (data.rewindSnapshot) {
    session.setRewindRecovery(data.rewindSnapshot);
  }
  useGitStore.getState().setCommits(data.commits);

  /**
   * These globals describe the session on screen. Write them before the next `await`, because
   * the active-session check above does not cover later writes.
   */
  const ui = useUiStore.getState();
  if (data.turnUsage) {
    session.setTurnUsageForSession(sessionId, data.turnUsage);

    // A session without a completed turn occupies nothing.
    ui.setContextTokens(
      data.turnUsage.length > 0
        ? turnContextTokens(data.turnUsage[data.turnUsage.length - 1])
        : 0,
    );

    const lastWithModel = [...data.turnUsage].reverse().find((t) => t.model);
    if (lastWithModel?.model) {
      ui.setModelInfo({
        model: lastWithModel.model,
        contextWindowTokens: data.contextWindowTokens ?? getContextWindowForModel(lastWithModel.model),
      });
    }
  }
  if (data.sessionUsage) {
    ui.setCurrentSessionUsage(data.sessionUsage);
  } else {
    ui.setCurrentSessionUsage(null);
  }
  ui.setCumulativeTokens(
    data.cumulativeInputTokens ?? 0,
    data.cumulativeOutputTokens ?? 0,
  );

  // Checked again after the await: the user may have left this session.
  const listing = await treePromise;
  if (listing && isStillActiveSession()) useFileStore.getState().setTree(listing.tree, listing.persist);

  try {
    const previewRes = await fetch(`/api/sessions/${sessionId}/preview-status`);
    if (!isStillActiveSession()) return;
    if (previewRes.ok) {
      const ps = await previewRes.json() as PreviewStatusResponse;
      if (!isStillActiveSession()) return;

      if (ps.known && !usePreviewStore.getState().status) {
        usePreviewStore.getState().setStatus({
          running: ps.running,
          port: ps.port,
          url: ps.url,
          source: ps.source,
          detectedPorts: ps.detectedPorts,
        });
      }

      if (!ps.known) {
        setTimeout(async () => {
          if (!isStillActiveSession()) return;
          if (usePreviewStore.getState().status) return;                                   
          try {
            const retryRes = await fetch(`/api/sessions/${sessionId}/preview-status`);
            if (!isStillActiveSession()) return;
            if (retryRes.ok) {
              const retry = await retryRes.json() as PreviewStatusResponse;
              if (!isStillActiveSession()) return;
              if (retry.known && !usePreviewStore.getState().status) {
                usePreviewStore.getState().setStatus({
                  running: retry.running,
                  port: retry.port,
                  url: retry.url,
                  source: retry.source,
                  detectedPorts: retry.detectedPorts,
                });
              }
            }
          } catch { /* non-critical */ }
        }, 3000);
      }
    }
  } catch {
    // Non-critical — WS will deliver the status eventually
  }
}

export async function loadBootstrapData(): Promise<void> {
  const { repoListVersion } = useRepoStore.getState();
  const { githubStatusVersion } = useSettingsStore.getState();
  const res = await fetch("/api/bootstrap");
  if (!res.ok) throw new Error(`Bootstrap failed: ${res.status}`);
  const data = await res.json() as BootstrapResponse;
  useSessionStore.getState().setSessions(data.sessions);
  // A `repo_list` event that arrived meanwhile is newer, permissions included.
  if (data.repos && useRepoStore.getState().repoListVersion === repoListVersion) useRepoStore.getState().setRepos(data.repos);
  // docs/318 — before the agent list, whose store update re-renders the pickers.
  adoptModelList(data.modelList);
  useUiStore.getState().setAgentList(data.agents);
  useUiStore.getState().setTemplates(data.templates);
  if (useSettingsStore.getState().githubStatusVersion === githubStatusVersion) {
    useSettingsStore.getState().setGithubStatus(data.githubStatus);
  }
  applyGlobalSettings(data.settings);
  useUiStore.getState().setRuntimeMode(data.runtimeMode ?? "containerized");
  useUiStore.getState().setTailnetPreviewHost(data.tailnetPreviewHost ?? null);
  useUiStore.getState().setBootstrapLoaded(true);
}

/**
 * Re-read the global settings after one of them changed elsewhere
 * (docs/299-agent-settings-access, plan.md → Apply goes through a shared layer).
 *
 * The server broadcasts that a setting moved rather than pushing its value, and
 * this is the other half. It hangs off the GLOBAL connection's recovery as well
 * as the broadcast, because a broadcast does not reach a viewer that was away
 * and the dialog can be open on the home screen, where the session-scoped
 * hydration path never runs at all.
 *
 * Only the settings half is applied: the session list, the repository list and
 * the agent list have their own pushes, and re-applying them here would reset
 * state a viewer is in the middle of.
 */
export async function refreshGlobalSettings(): Promise<void> {
  const res = await fetch("/api/bootstrap");
  if (!res.ok) throw new Error(`Settings refresh failed: ${res.status}`);
  applyGlobalSettings((await res.json() as BootstrapResponse).settings);
}

function applyGlobalSettings(settings: BootstrapResponse["settings"]): void {
  const data = { settings };
  if (!data.settings.gitIdentity.name && !data.settings.gitIdentity.email) {
    useGitStore.getState().setIdentityNeeded(true);
  }

  // An absent field means nothing can run.
  useSettingsStore.getState().setCanRunTurns(data.settings.canRunTurns ?? false);

  // An absent date means "never completed".
  useSettingsStore.getState()
    .setHarnessOnboardingCompletedAt(data.settings.harnessOnboardingCompletedAt ?? null);
  useSettingsStore.getState().setHasSystemPrompt(data.settings.systemPrompt.length > 0);
  if (data.settings.agentSystemInstructions) useSettingsStore.getState().setAgentSystemInstructions(data.settings.agentSystemInstructions);

  /*
    Every generated row, from its declaration's `wire` — and then the generated
    rows this payload does not carry, from their own routes
    (docs/308-data-driven-settings req 1, inventory.md P2). Both walk the
    catalogue, so a new row on a generated tab is read back with no edit here.
  */
  hydrateSettingValues(data.settings);
  void refreshOwnRouteSettings();
  if (data.settings.providerAccounts) useSettingsStore.getState().setProviderAccounts(data.settings.providerAccounts);
  if (data.settings.credentialRoutes) useSettingsStore.getState().setCredentialRoutes(data.settings.credentialRoutes);

  // Never guarded on presence: absent means "nothing runnable", not "no news".
  // The pin beside it is a generated row and arrives through `hydrateSettingValues`
  // above, which reads an omitted `nonTurnModel` as null because the declaration
  // says the payload omits it rather than sending one (docs/308 slice 6b).
  useSettingsStore.getState()
    .setNonTurnModelResolved(data.settings.nonTurnModelResolved ?? null);

  if (data.settings.backgroundWorkModels) {
    useSettingsStore.getState().setBackgroundWorkModels(data.settings.backgroundWorkModels);
  }

  if (data.settings.reviewers) useSettingsStore.getState().setReviewers(data.settings.reviewers);

  if (data.settings.roles) useSettingsStore.getState().setRoles(data.settings.roles);

  // Per service and mode rather than one value, which is why they are set one at
  // a time; they are in the payload and were the two the refetch used to miss.
  for (const [modeKey, cutoffs] of Object.entries(data.settings.failoverCutoffs ?? {})) {
    useSettingsStore.getState().setFailoverCutoffs(modeKey, cutoffs);
  }
  for (const [modeKey, mode] of Object.entries(data.settings.accountSelectionMode ?? {})) {
    useSettingsStore.getState().setAccountSelectionMode(modeKey, mode);
  }
}
