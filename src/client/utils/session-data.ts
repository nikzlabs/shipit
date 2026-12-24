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
  source: "vite" | "managed" | "detected";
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
 * Monotonic id of the most recently *issued* history load. A response may only
 * be applied if no later load has been issued since — "last request wins",
 * not "last response wins".
 *
 * Without this, more than one load can be in flight at once and the responses
 * can land out of order, because nothing cancels a load when the connection it
 * was issued for is replaced. A window reactivation is the common way in:
 * `useWebSocket` force-reconnects on foreground, so a load issued for the
 * outgoing socket is still in flight when the incoming socket opens and issues
 * its own. When the stale one lands last it does two destructive things:
 *
 *   1. `setMessages` rewinds the transcript to the DB snapshot it read. For a
 *      running turn the DB only holds rows up to the last tool-result boundary,
 *      so everything the turn produced since — text, tool calls, cards — is
 *      wiped. Live events only append after that, so the hole never heals; a
 *      reload repairs it because the DB itself was fine. That is the reported
 *      "messages disappeared on reactivation, reload brought them back".
 *   2. `setHistoryLoaded(true)` fires mid-reconnect, which breaks the ordering
 *      invariant `turn_snapshot` depends on (`useMessageHandler` queues the
 *      snapshot only while history is *not* loaded, so it lands on top of the
 *      baseline). A snapshot dispatched immediately instead applies its
 *      replace-filter against whatever the transcript happens to hold.
 *
 * Scoping by session id alone doesn't catch either — both loads are for the
 * same session.
 */
let historyLoadSeq = 0;

/**
 * The load `historyLoadSeq` currently names, so issuing a newer one can CANCEL
 * it rather than merely discard its answer (planning#375).
 *
 * `historyLoadSeq` alone makes a superseded response harmless, not free: the
 * body is still streamed to the browser and still `JSON.parse`d before the
 * guard above drops it. A DevTools trace of a foreground reconnect caught the
 * cost — two `/history` requests 480 ms apart, **2.67 MB each**, one of them
 * downloaded and parsed purely to be thrown away, on a main thread that was
 * already the bottleneck.
 *
 * Aborting, rather than having the new caller AWAIT the in-flight one: the
 * whole reason a second load exists is that the socket the first was issued for
 * is gone (see the `closed`/`connecting` branch of `useConnectionSync`, which
 * deliberately frees the next open to issue its own). Chaining the fresh load
 * onto a request whose connection is dead would hang the transcript behind a
 * fetch that may never settle — the failure the seq guard was written to avoid,
 * re-introduced from the other side.
 *
 * The seq guard stays regardless: `abort()` races a response that is already
 * being applied, and it is the guard — not the cancellation — that makes
 * out-of-order application impossible.
 */
let inFlightHistoryLoad: { seq: number; controller: AbortController } | null = null;

/**
 * Parsed `/history` responses, keyed by session, with the ETag they arrived
 * under (planning#375).
 *
 * The user moves between sessions constantly and each move re-downloaded the
 * whole conversation — 2.67 MB in the traced session. With this, a switch back
 * sends `If-None-Match`, gets a `304`, and reuses the parsed object: no
 * transfer, no `JSON.parse`, no re-materialising thousands of message objects.
 *
 * Correctness is the server's, not ours: a `304` is a positive statement that
 * nothing changed, and we never decide for ourselves that a cached transcript is
 * still good. The tag is no longer a hash of the body (planning#324 — the server
 * cannot afford to build megabytes to discover it has nothing to send); it is
 * composed from the session's transcript revision, the other payload sources,
 * and a wire-shape version. Same guarantee, arrived at without the build.
 *
 * Bounded because a transcript is megabytes and a long day touches many
 * sessions. `Map` iterates in insertion order, so the oldest entry is the first
 * key — re-inserting on every hit keeps the bound honest (LRU, not FIFO).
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
 * Turn the payload's rows into the transcript's `ChatMessage[]`, reusing the
 * previous materialization of the SAME cached payload (planning#467).
 *
 * The install itself is unconditional and stays that way — see
 * `loadSessionHistory`. What this removes is its *cost*, which was the whole of
 * the complaint: `data.messages.map(...)` allocated a fresh `ChatMessage` for
 * every row on every load, and `TranscriptRow` takes its message as the `anchor`
 * prop — "the row's catch-all change signal". A fresh object per row is a memo
 * miss per row, so every history load re-rendered the entire transcript: the
 * measured **92 ms at ~2,000 rows** that planning#375's memo work exists to
 * avoid (`transcript-row-memo.test.tsx`, `visual-elements.ts:reuseUnchanged`).
 * A foreground reconnect pays it on every alt-tab, and planning#324's cheap
 * validator made those reconnects *more* frequent, not fewer.
 *
 * On a `304` the payload object is the one already in the cache, so the rows it
 * produces are a pure function of an object we have already mapped. Memoizing
 * that map returns the identical array of identical rows, which means:
 * `useSessionStore`'s `messages` selector sees an `Object.is`-equal value and
 * does not re-render at all, and where it must (a switch-back, which cleared the
 * array) every row still bails out of its memo.
 *
 * Doing it this way rather than skipping the install keeps every guarantee the
 * install carries — the switch-back baseline restore, wiping client-only rows
 * such as `useConnectionSync`'s "connection lost" notice — and adds no state
 * whose validity depends on every future `setMessages` caller behaving.
 *
 * The one thing it does assume is what the client already does everywhere: rows
 * are treated as immutable (every handler rebuilds with `{...m}`). A row mutated
 * in place would now persist into the next install instead of being discarded by
 * a re-map.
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
 * Rehydrate the four authoritative card stores from the persisted rows
 * (docs/164 bug-report, docs/193 permission, docs/172 egress-prompt,
 * docs/177 issue-write).
 *
 * This runs on EVERY completed load, a `200` and a `304` alike, and must never
 * be conditioned on the transcript having changed (planning#467). The seeds are
 * not a consequence of installing the transcript; they are the correction for a
 * *different* channel. On every attach the orchestrator replays the turn-event
 * buffer, and that replay deliberately skips only `agent_event`, `turn_snapshot`,
 * `log_append`, the terminal messages and `background_tasks`
 * (`route-registry.ts:1112`) — card messages go through. A replayed card lands
 * via its store's non-clobbering `upsertCard`, i.e. as a fresh draft/pending
 * entry, and only this authoritative seed restores the persisted phase.
 *
 * So "the transcript is unchanged" says nothing about what the replay just wrote
 * into the card stores. Skipping the seed because the body was cached is exactly
 * what made a filed bug report render as an editable draft and a resolved
 * permission re-offer Approve/Deny — the closed PR #2536's failure mode, and the
 * one thing planning#467 rules out by name.
 *
 * The reverse order converges too: a replay landing *after* the seed is a no-op
 * against an existing entry, which is why `upsertCard` never overwrites.
 *
 * Guard test: "re-seeds the card stores on a 304 over a replay-created draft".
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

  // an unreachable file tree must never cost the user their transcript.
  const treePromise = fetchFileTree(sessionId, controller.signal).catch(() => null);
  try {
    const cached = historyCache.get(sessionId);
    const res = await fetch(`/api/sessions/${sessionId}/history`, {
      signal: controller.signal,

      cache: "no-store",
      ...(cached ? { headers: { "If-None-Match": cached.etag } } : {}),
    });
    if (res.status === 304 && cached) {

      // (`api-routes-session-spawn.ts`), so the cached object cannot be staler

      data = cached.data;
      cacheEntry = cached;
      touch(historyCache, sessionId);
    } else {
      data = await res.json() as HistoryResponse;

      // double). Never cache without a tag — the tag is the only thing that

      const etag = res.headers?.get("etag");
      if (etag) cacheEntry = remember(historyCache, sessionId, etag, data);
    }
  } catch (err) {

    if (controller.signal.aborted) return;
    throw err;
  } finally {
    if (inFlightHistoryLoad?.seq === seq) inFlightHistoryLoad = null;
  }
  // Still the newest load for this session? A superseded response must not

  const isStillActiveSession = () =>
    historyLoadSeq === seq && useSessionStore.getState().sessionId === sessionId;
  if (!isStillActiveSession()) {
    return;
  }
  const session = useSessionStore.getState();
  /**
   * Install the persisted transcript, unconditionally (planning#467).
   *
   * It is a wholesale replace, and during a running turn the payload is a
   * SUBSET of what is on screen: the in-memory array also holds everything the
   * turn has streamed since its last persist boundary. That gap is closed by
   * construction, not by luck. `historyLoaded` is false for the whole of this
   * load — `useConnectionSync` lowers it on the `closed`/`connecting`
   * transition, `resumeSessionInternal` lowers it on a switch — and
   * `useMessageHandler` queues `turn_snapshot` (with `agent_event` and
   * `sub_agent_spawn`) for exactly as long as it stays false. The attach sends
   * a fresh snapshot whenever the runner is running
   * (`route-registry.ts:attachToRunner`), `setHistoryLoaded(true)` below is
   * strictly after this line, and the queue drains on that flag — so the
   * snapshot always lands ON TOP of this baseline and its replace-filter
   * (`turn-snapshot.ts`) restores the live tail whichever order the two
   * arrived in on the wire.
   *
   * So there is no truncation window here, and none specific to the `304`.
   * Guards: `useMessageHandler.test.ts`, `useConnectionSync.session-switch.test.tsx`,
   * and the ordering test in this file's suite.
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
   * The context-dial fields are single-slot globals describing the session ON
   * SCREEN, so they are written here — synchronously, still inside the
   * `isStillActiveSession()` check above — and never after an `await`.
   *
   * They used to sit below `await treePromise`, which is a second suspension
   * point the guard does not cover: by then the load has already cleared
   * `inFlightHistoryLoad` (the `finally` above), so a switch that starts in
   * that window has nothing to abort and the outgoing session's continuation
   * resumes and overwrites the incoming session's model, context window and
   * spend. The user-visible symptom was a dial naming the previous session's
   * model and max context beside the current session's token count — the count
   * being scoped and self-correcting (`turn_usage_update` carries a
   * `sessionId`), while the model had no later writer to fix it.
   */
  const ui = useUiStore.getState();
  if (data.turnUsage) {
    session.setTurnUsageForSession(sessionId, data.turnUsage);

    // put there — a session that has never completed a turn occupies nothing,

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

  // for a session the user has already left cannot overwrite the current one.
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
  useSettingsStore.getState().setGithubStatus({
    authenticated: data.githubStatus.authenticated,
    username: data.githubStatus.username,
    avatarUrl: data.githubStatus.avatarUrl,
  });
  useSettingsStore.getState().setGithubOnboarded(data.githubStatus.onboarded);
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

  // `settings`, so a new one has to be wired by hand or it silently never

  // "cannot run" is the safe reading. The SSE event is an incremental push,

  // server old enough to omit the field cannot serve a client new enough to

  useSettingsStore.getState().setCanRunTurns(data.settings.canRunTurns ?? false);

  // the authoritative full snapshot, so an absent field means "never completed"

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
