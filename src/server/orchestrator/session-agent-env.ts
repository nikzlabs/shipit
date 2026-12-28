import { ensureOpenCodeAccountHome } from "../shared/opencode-account.js";
import { isOpenCodeHarness } from "../shared/opencode-harness.js";
import { perSessionCredentialsDir } from "./session-credentials-scaffold.js";
import { revokeOpenCodeAccount } from "./openai-account-delivery.js";
import type { ProviderRouteKind } from "../shared/types/domain-types/provider.js";
import fs from "node:fs";
import path from "node:path";
import type { SessionRunnerInterface, SystemTurnDeps } from "./session-runner.js";
import type { SessionManager } from "./sessions.js";
import type { CredentialStore } from "./credential-store.js";
import type { ServiceManager } from "./service-manager.js";
import type { AgentId, SessionInfo } from "../shared/types.js";
import { ContainerSessionRunner } from "./container-session-runner.js";
import {
  ensureLocalWorkspaceTrust,
  ensureSessionAgentUserConfig,
  ensureSessionAccountCredentials,
  provisionAgentCredentials,
  provisionRepoMemory,
  requireSessionAccountMarker,
  readSessionResidentRoute,
  syncAgentTokenIn,
  syncProviderAccountTokenIn,
  syncAgentTokenBack,
  syncProviderAccountTokenBack,
  syncMemoryBack,
  repushAgentToken,
  repushProviderAccountToken,
  writeSessionResidentRoute,
} from "./session-credentials.js";
import {
  startTokenWriteBackWatch,
  stopTokenWriteBackWatch,
} from "./session-token-publisher.js";
import {
  clearAgentHomeCredentialLinks,
  isLocalRuntime,
  linkAgentHomeToCredentials,
} from "./local-agent-credentials.js";
import { provisionSessionSshFromGrant } from "./ssh-provision.js";
import { repoUrlToHash } from "./git-utils.js";
import { agentHome, codexHome } from "../shared/agent-home.js";
import type { ProviderAccountManager, ProviderRoute } from "./provider-account-manager.js";
import { accountCredentialHarness, accountServiceForHarness, providerAccountCredentialRoot } from "./provider-account-manager.js";
import { routeFromSelection } from "./provider-route-preflight.js";
import {
  markCredentialRouteUsed,
  firstEligibleSelectionForHarness,
  selectRouteForSelection,
} from "./service-routing.js";
import type { ModelSelection } from "../shared/catalogue/index.js";
import { ensureCodexHomeInitialized } from "./agents/codex/home-init.js";
import { ensureLocalAgentOpsHost } from "./local-agent-ops.js";
import { refreshExpiredMcpOAuthTokens } from "./services/mcp-oauth.js";
import { collectAccountAgentEnv, collectServiceCredentialEnv } from "./secret-resolver.js";
import {
  credentialStorageEnvNames,
  getHarness,
  getService,
  loginIntegrationForService,
  nativeServiceForHarness,
} from "../shared/catalogue/index.js";
import { CREDENTIAL_ROUTE_ENV_PREFIX } from "../shared/types/domain-types/credential-route.js";
import { getErrorMessage } from "./validation.js";

const MCP_OAUTH_REFRESH_TIMEOUT_MS = 8_000;
export const PUSH_AGENT_SECRETS_TIMEOUT_MS = 12_000;
const ENSURE_TOKEN_FRESH_TIMEOUT_MS = 30_000;

const TIMEOUT = Symbol("env-prep-timeout");

// A timeout lets the turn proceed but does not cancel the underlying work.
async function withFailOpenTimeout(
  label: string,
  start: () => Promise<unknown>,
  ms: number,
): Promise<void> {
  const began = Date.now();
  let timer: NodeJS.Timeout | undefined;
  const work = (async (): Promise<unknown> => {
    try {
      await start();
      return undefined;
    } catch (err) {
      return err instanceof Error ? err : new Error(getErrorMessage(err));
    }
  })();
  const timeout = new Promise<typeof TIMEOUT>((resolve) => {
    timer = setTimeout(() => resolve(TIMEOUT), ms);
  });
  try {
    const result = await Promise.race([work, timeout]);
    if (result === TIMEOUT) {
      console.warn(`[env-prep] ${label} timed out after ${ms}ms — continuing without it (fail-open)`);
    } else if (result instanceof Error) {
      console.warn(`[env-prep] ${label} failed after ${Date.now() - began}ms:`, getErrorMessage(result));
    } else {
      console.log(`[env-prep] ${label} completed in ${Date.now() - began}ms`);
    }
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export interface SessionAgentEnvDeps {
  credentialsDir: string;
  credentialStore: CredentialStore;
  sessionManager: SessionManager;
  providerAccountManager?: ProviderAccountManager;
  ensureAgentTokenFresh?: (agentId: AgentId, accountId?: string) => Promise<boolean>;
}

type PrepareAgentEnvOpts = NonNullable<Parameters<
  NonNullable<SystemTurnDeps["prepareAgentEnv"]>
>[2]>;

/**
 * The per-turn half of `prepareSessionAgentEnvironment`'s arguments.
 *
 * Both wiring sites — `runner-registry-factory.ts` for dispatched turns and
 * `ws-handlers/agent-execution.ts` for interactive ones — rebuilt this object, and they
 * drifted: an option added to one was silently dropped by the other, so the fix reached
 * only half the turns. Add per-turn options here, not at a call site.
 */
export function agentEnvTurnArgs(envOpts: PrepareAgentEnvOpts | undefined): {
  reusingResidentAgent?: boolean;
  excludeRouteIds?: readonly string[];
  residentRoute?: { kind: ProviderRouteKind; id: string };
  previousRouteId?: string;
  requireResidentRoute?: boolean;
} {
  return {
    ...(envOpts?.reusingResidentAgent ? { reusingResidentAgent: true } : {}),
    ...(envOpts?.excludeRouteIds ? { excludeRouteIds: envOpts.excludeRouteIds } : {}),
    ...(envOpts?.residentRoute ? { residentRoute: envOpts.residentRoute } : {}),
    ...(envOpts?.previousRouteId ? { previousRouteId: envOpts.previousRouteId } : {}),
    ...(envOpts?.requireResidentRoute ? { requireResidentRoute: true } : {}),
  };
}

// Worker pushes replace the tracked set, so include Compose and account values together.
export function selectAgentEnvForPush(input: {
  serviceManager: Pick<ServiceManager, "getSecretsSnapshot"> | null;
  credentialStore: AccountAgentEnvSource;
}): Record<string, string> {
  if (input.serviceManager) {
    return withServiceCredentialsReconciled(
      input.serviceManager.getSecretsSnapshot(),
      input.credentialStore,
    );
  }
  return {
    ...input.credentialStore.getAllAgentEnv(),
    ...collectAccountAgentEnv(input.credentialStore),
  };
}

// Revocation must work even when invalid Compose YAML prevents a new secrets snapshot.
function withServiceCredentialsReconciled(
  snapshot: { agentValues: Record<string, string>; projectAgentNames: string[] },
  credentialStore: AccountAgentEnvSource,
): Record<string, string> {
  const delivered = collectServiceCredentialEnv(credentialStore);
  const suppliedByProject = new Set(snapshot.projectAgentNames);
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(snapshot.agentValues)) {
    const isCatalogueCredential =
      credentialStorageEnvNames().includes(name) || name.startsWith(CREDENTIAL_ROUTE_ENV_PREFIX);
    if (isCatalogueCredential && !suppliedByProject.has(name)) continue;
    out[name] = value;
  }
  // The store wins over the snapshot for everything the project did not supply itself.
  for (const [name, value] of Object.entries(delivered)) {
    if (!suppliedByProject.has(name)) out[name] = value;
  }
  return out;
}

export type AccountAgentEnvSource = Pick<
  CredentialStore,
  "getAllAgentEnv" | "getAllMcpOAuthTokens" | "listCredentialRoutes" | "getCredentialSecret"
>;

interface AgentSecretsCapableRunner {
  sessionId: string;
  serviceManager?: Pick<ServiceManager, "getSecretsSnapshot"> | null;
  tryPushAgentSecrets(values: Record<string, string>): Promise<void>;
}

export function isAgentSecretsCapable(runner: unknown): runner is AgentSecretsCapableRunner {
  return (
    !!runner
    && typeof (runner as AgentSecretsCapableRunner).tryPushAgentSecrets === "function"
  );
}

export function refreshAgentEnvForAllSessions(
  serviceManagers: Map<string, Pick<ServiceManager, "refreshSecrets">>,
): void {
  for (const [sessionId, mgr] of serviceManagers) {
    mgr.refreshSecrets().catch((err: unknown) => {
      console.warn(`[credentials] agent-env refresh failed for session ${sessionId}:`, getErrorMessage(err));
    });
  }
}

export interface PrepareSessionAgentEnvironmentResult {
  turnRoute?: ProviderRoute;
}

type TurnRouteDeps = Pick<SessionAgentEnvDeps, "credentialsDir" | "credentialStore" | "providerAccountManager">;

function selectTurnRoute(
  agentId: AgentId,
  session: SessionInfo,
  deps: TurnRouteDeps,
  opts: {
    excludeRouteIds?: readonly string[] | undefined;
    residentRoute?: { kind: ProviderRouteKind; id: string } | undefined;
    previousRouteId?: string | undefined;
    requireResidentRoute?: boolean;
  },
): ProviderRoute | undefined {
  const manager = deps.providerAccountManager;
  // Reused or busy processes must keep the credentials they already hold.
  if (opts.requireResidentRoute && opts.residentRoute) {
    const { kind, id } = opts.residentRoute;
    const stillExists =
      kind === "account"
        ? manager?.getByRouteId(id) !== undefined
        : !id.startsWith("cred_") || deps.credentialStore.getCredentialRoute(id) !== undefined;
    if (stillExists) return { kind, id };
  }
  // A process that ended between turns leaves no resident route. The spawn record also
  // covers a turn that died before its result; usage history covers local mode, which has none.
  const currentRouteId = opts.residentRoute?.id
    ?? readSessionResidentRoute(deps.credentialsDir, session.id)[agentId]?.id
    ?? opts.previousRouteId;
  // This turn attempts the result; only actual refusals in its exclusion list are final.
  const selection = selectRouteForSelection(
    agentId,
    modelSelectionOf(session),
    {
      credentialStore: deps.credentialStore,
      ...(manager ? { providerAccountManager: manager } : {}),
    },
    {
      optimistic: true,
      ...(opts.excludeRouteIds ? { exclude: opts.excludeRouteIds } : {}),
      ...(currentRouteId ? { currentRouteId } : {}),
    },
  );
  return routeFromSelection(agentId, selection, blockedSubjectFor(agentId, session));
}

/**
 * docs/333-idle-compaction — the route a turn's preparation would select now, without preparing
 * anything. Null when no route can run a turn.
 */
export function nextTurnRouteId(
  agentId: AgentId,
  session: SessionInfo,
  deps: TurnRouteDeps,
  runner: Pick<SessionRunnerInterface, "residentRoute"> | undefined,
  previousRouteId: string | undefined,
): string | null {
  // Not `requireResidentRoute`: a dispatch first retires a resident whose route this
  // selection would leave (`residentRouteNeedsRelease`), so the selection is the answer.
  try {
    return selectTurnRoute(agentId, session, deps, {
      residentRoute: runner?.residentRoute,
      previousRouteId,
    })?.id ?? null;
  } catch {
    return null;
  }
}

function blockedSubjectFor(agentId: AgentId, session: SessionInfo): string | undefined {
  const serviceId = session.serviceId;
  if (!serviceId) return undefined;
  const accountBackedNative =
    serviceId === nativeServiceForHarness(agentId)
    && loginIntegrationForService(serviceId) !== undefined;
  if (accountBackedNative) return undefined;
  return getService(serviceId)?.name ?? serviceId;
}

export function modelSelectionOf(session: SessionInfo): ModelSelection | undefined {
  if (!session.model || !session.serviceId || !session.billingMode) return undefined;
  return {
    serviceId: session.serviceId,
    billingMode: session.billingMode,
    modelId: session.model,
  };
}

export async function prepareSessionAgentEnvironment(
  runner: SessionRunnerInterface | null,
  args: {
    sessionId: string;
    agentId: AgentId;
    deps: SessionAgentEnvDeps;
    // Warm-ups omit this; routing failures must belong to a turn, not session creation.
    enforceAccountRouting?: boolean;
    excludeRouteIds?: readonly string[];
    residentRoute?: { kind: ProviderRouteKind; id: string };
    previousRouteId?: string;
    requireResidentRoute?: boolean;
    // Subtree repair removes files a live CLI can reread; defer repair until a fresh spawn.
    reusingResidentAgent?: boolean;
  },
): Promise<PrepareSessionAgentEnvironmentResult> {
  const { sessionId, agentId, deps } = args;
  let session = deps.sessionManager.get(sessionId);
  if (!session) return {};
  const isTurn = args.enforceAccountRouting === true;
  const preparing = isTurn ? runner?.getAgent() ?? null : null;
  // After an await, another turn, or another runner, can own the session's credentials and their watch.
  const replaced = (): boolean => {
    if (!runner) return false;
    // Each turn has its agent in the slot before it prepares, and leaves it only when it ends.
    return runner.disposed || (runner.getAgent() ?? null) !== preparing;
  };
  // Persist the default so credential routing and spawn parameters read the same selection.
  if (isTurn && !modelSelectionOf(session)) {
    const derived = firstEligibleSelectionForHarness(agentId, { credentialStore: deps.credentialStore });
    const nativeService = nativeServiceForHarness(agentId);
    // Keep native login defaults unless the harness pins the first row; key-only native
    // services still need explicit shaping.
    const nativeLogin = loginIntegrationForService(nativeService) !== undefined;
    const keepNativeDefault = nativeLogin && !getHarness(agentId)?.pinsCatalogueDefault;
    if (derived && (derived.serviceId !== nativeService || !keepNativeDefault)) {
      deps.sessionManager.setModelSelection(sessionId, derived);
      session = deps.sessionManager.get(sessionId) ?? session;
      runner?.emitMessage({
        type: "model_selection_changed",
        sessionId,
        agentId,
        selection: derived,
        modelId: derived.modelId,
        reasoningEffort: session.reasoningEffort ?? null,
        roleName: session.roleName ?? null,
        // No toast for the harness's own logged-in vendor: that is where the user expects to be.
        ...(derived.serviceId !== nativeService || !nativeLogin
          ? {
              notice: `No model was selected, so this session is running ${
                getService(derived.serviceId)?.name ?? derived.serviceId
              }.`,
            }
          : {}),
      });
    }
  }
  const selectedRoute = isTurn
    ? selectTurnRoute(agentId, session, deps, {
        excludeRouteIds: args.excludeRouteIds,
        residentRoute: args.residentRoute,
        previousRouteId: args.previousRouteId,
        requireResidentRoute: args.requireResidentRoute === true,
      })
    : undefined;

  const routeServiceId = selectedRoute?.kind === "account"
    ? deps.credentialStore.getCredentialRoute(selectedRoute.id)?.serviceId
    : undefined;
  // The files an account route places in the session belong to this harness.
  const credentialAgentId = selectedRoute?.kind === "account" ? accountCredentialHarness(agentId, routeServiceId) : agentId;

  // Refresh the source account before creating its cross-harness projection.
  if (isTurn && isOpenCodeHarness(agentId)) {
    if (isLocalRuntime()) ensureOpenCodeAccountHome(perSessionCredentialsDir(deps.credentialsDir, sessionId), agentId, agentHome());
    if (selectedRoute?.kind === "account" && credentialAgentId !== agentId) {
      // docs/340 — the turn's `claude` CLI reads Claude's own files; no ChatGPT credential may ride along.
      revokeOpenCodeAccount(perSessionCredentialsDir(deps.credentialsDir, sessionId), undefined, agentId);
      // Containers copy the files below. Local mode has no write-back, so `claude` runs on the
      // account's own files, as a local Claude Code turn does.
      if (isLocalRuntime()) {
        linkAgentHomeToCredentials({
          credentialsDir: deps.credentialsDir, agentId: credentialAgentId, accountId: selectedRoute.id,
          home: perSessionCredentialsDir(deps.credentialsDir, sessionId),
        });
      }
    } else if (selectedRoute?.kind === "account") {
      if (deps.ensureAgentTokenFresh && !await deps.ensureAgentTokenFresh("codex", selectedRoute.id)) throw new Error("ChatGPT account renewal failed. Reconnect the OpenAI account.");
      if (replaced()) return {};
      await ensureSessionAccountCredentials(deps.credentialsDir, sessionId, agentId, selectedRoute.id);
    } else {
      revokeOpenCodeAccount(perSessionCredentialsDir(deps.credentialsDir, sessionId), undefined, agentId);
    }
  }

  // Stamp before spawn: the HOME resolver and release check read this synchronously.
  if (isTurn && runner && selectedRoute) {
    runner.residentRoute = { kind: selectedRoute.kind, id: selectedRoute.id };
    if (runner instanceof ContainerSessionRunner) {
      try {
        writeSessionResidentRoute(deps.credentialsDir, sessionId, agentId, {
          kind: selectedRoute.kind, id: selectedRoute.id,
        });
      } catch (err) {
        console.warn("[credentials] resident-route record failed:", getErrorMessage(err));
      }
    }
  }

  if (selectedRoute?.kind === "account" && deps.providerAccountManager) {
    deps.providerAccountManager.markAccountUsed(routeServiceId ?? accountServiceForHarness(agentId), selectedRoute.id);
  }
  markCredentialRouteUsed(deps.credentialStore, selectedRoute);

  const routeLabel = selectedRoute ? `${selectedRoute.kind}:${selectedRoute.id}` : "none";
  const repairLabel = args.reusingResidentAgent ? "skipped(resident-agent)" : "run";
  console.log(
    `[env-prep] ${sessionId} agent=${agentId} route=${routeLabel} turn=${isTurn ? "yes" : "warm-up"} repair=${repairLabel}`,
  );

  if (isTurn && runner instanceof ContainerSessionRunner) {
    const assertStillOurs = (): void => {
      if (replaced()) throw new Error("Another turn or runner took the session while its credentials were copied.");
    };
    // Identity checks must throw on failure; the old files may belong to another account.
    if (selectedRoute?.kind === "account") {
      let outcome: Awaited<ReturnType<typeof ensureSessionAccountCredentials>>;
      try {
        outcome = await ensureSessionAccountCredentials(
          deps.credentialsDir, sessionId, credentialAgentId, selectedRoute.id, assertStillOurs,
        );
      } catch (err) {
        // The executor ends such a turn itself. No route: this account's files are not in the session.
        if (replaced()) return {};
        throw err;
      }
      if (outcome !== "match") {
        console.log(
          `[credentials] ${sessionId} account subtree ${outcome} for ${selectedRoute.id}`,
        );
      }
    }
    try {
      if (selectedRoute?.kind !== "account" && !session.agentPinned) {
        await provisionAgentCredentials(deps.credentialsDir, sessionId, agentId, assertStillOurs);
      }
      // eslint-disable-next-line no-restricted-syntax -- docs/155: Claude-only memory dir layout, see provisionRepoMemory
      if (!session.agentPinned && agentId === "claude" && session.remoteUrl) {
        provisionRepoMemory(deps.credentialsDir, sessionId, repoUrlToHash(session.remoteUrl));
      }
    } catch (err) {
      if (replaced()) return {};
      // Removed during the copy: the steps below would make its directory again, with a token.
      if (!fs.existsSync(perSessionCredentialsDir(deps.credentialsDir, sessionId))) throw err;
      console.warn("[credentials] provisioning failed:", getErrorMessage(err));
    }
    // docs/305 — derive ~/.ssh from the durable grant every turn, so a recreated
    // container has the current config without waiting for a grant edit.
    provisionSessionSshFromGrant(
      {
        credentialsDir: deps.credentialsDir,
        credentialStore: deps.credentialStore,
        sessionManager: deps.sessionManager,
      },
      sessionId,
    );
  }
  if (isTurn && !session.agentPinned) {
    deps.sessionManager.setAgentId(sessionId, agentId);
    // This flag records one-time scaffolding, not a pinned credential route.
    deps.sessionManager.setAgentPinned(sessionId);
  } else if (isTurn && runner instanceof ContainerSessionRunner) {
    try {
      ensureSessionAgentUserConfig(deps.credentialsDir, sessionId, agentId);
    } catch (err) {
      console.warn("[credentials] agent user-config normalization failed:", getErrorMessage(err));
    }
  }

  // Local fallback HOME is shared; other sessions may have changed its links.
  // OpenCode needs an access-only ChatGPT projection in a private XDG home.
  if (isLocalRuntime() && isTurn && !isOpenCodeHarness(agentId)) {
    const accountId = selectedRoute?.kind === "account" ? selectedRoute.id : undefined;
    try {
      const outcomes = selectedRoute?.kind === "reserved"
        ? clearAgentHomeCredentialLinks({ agentId })
        : linkAgentHomeToCredentials({
          credentialsDir: deps.credentialsDir,
          agentId,
          ...(accountId ? { accountId } : {}),
        });
      const linked = Object.entries(outcomes).filter(([, o]) => o === "linked");
      if (linked.length > 0) {
        console.log(
          `[local-credentials] ${sessionId} agent=${agentId} linked ${linked.map(([rel]) => rel).join(", ")}`
            + ` from ${accountId ? `account:${accountId}` : "the flat credentials root"}`,
        );
      }
      const cleared = Object.entries(outcomes).filter(([, o]) => o === "unlinked");
      if (cleared.length > 0) {
        console.log(
          `[local-credentials] ${sessionId} agent=${agentId} cleared ${cleared.map(([rel]) => rel).join(", ")}`
            + ` — routed to reserved:${selectedRoute?.id ?? "?"}, which authenticates from the environment`,
        );
      }
    } catch (err) {
      console.warn("[local-credentials] updating agent home links failed:", getErrorMessage(err));
    }

    // Serialize first-run initialization against other spawns using this same root.
    // eslint-disable-next-line no-restricted-syntax -- genuine per-CLI-shape exception (docs/155): the non-atomic first-run init of a `.codex` state directory is a property of the Codex CLI, not a capability any agent could declare.
    if (agentId === "codex") {
      await ensureCodexHomeInitialized(
        accountId
          ? path.join(providerAccountCredentialRoot(deps.credentialsDir, agentId, accountId), ".codex")
          : codexHome(),
      );
    }

    // The adapter reads the broker URL synchronously at spawn.
    await ensureLocalAgentOpsHost({ sessionId });

    // Trust must be written to the HOME and exact workspace the local CLI uses.
    if (runner) {
      try {
        ensureLocalWorkspaceTrust(
          accountId
            ? providerAccountCredentialRoot(deps.credentialsDir, agentId, accountId)
            : agentHome(),
          agentId,
          runner.sessionDir,
        );
      } catch (err) {
        console.warn("[local-credentials] workspace trust write failed:", getErrorMessage(err));
      }
    }
  }

  // Refresh before copying; deployment-provided OAuth tokens are not managed here.
  if (
    isTurn &&
    runner instanceof ContainerSessionRunner &&
    deps.ensureAgentTokenFresh &&
    selectedRoute?.id !== "claude-env-oauth"
  ) {
    const accountId = selectedRoute?.kind === "account" ? selectedRoute.id : undefined;
    const ensureFresh = deps.ensureAgentTokenFresh;
    await withFailOpenTimeout(
      "token-fresh",
      () => ensureFresh(credentialAgentId, accountId),
      ENSURE_TOKEN_FRESH_TIMEOUT_MS,
    );
  }

  if (isTurn && runner instanceof ContainerSessionRunner && replaced()) return {};

  // Warm-ups have no route and must not copy the flat token over an account's subtree.
  if (isTurn && runner instanceof ContainerSessionRunner) {
    try {
      // The CLI owns its conversations: nothing here reads them or touches the stored resume id.
      const syncOpts = { repairLeakedSubtrees: !args.reusingResidentAgent };
      if (selectedRoute?.kind === "account") {
        syncProviderAccountTokenIn(deps.credentialsDir, sessionId, credentialAgentId, selectedRoute.id, syncOpts);
      } else if (selectedRoute?.id !== "claude-env-oauth") {
        syncAgentTokenIn(deps.credentialsDir, sessionId, agentId, syncOpts);
      }
    } catch (err) {
      console.warn("[credentials] token sync-in failed:", getErrorMessage(err));
    }
  }

  // Publish rotations during the turn so other sessions do not copy invalidated tokens.
  if (runner instanceof ContainerSessionRunner && args.enforceAccountRouting) {
    if (selectedRoute?.kind === "account") {
      startTokenWriteBackWatch({
        credentialsDir: deps.credentialsDir, sessionId, agentId: credentialAgentId,
        accountId: selectedRoute.id, runner,
      });
    } else if (selectedRoute?.id !== "claude-env-oauth") {
      startTokenWriteBackWatch({ credentialsDir: deps.credentialsDir, sessionId, agentId, runner });
    }
  }

  await withFailOpenTimeout(
    "mcp-oauth-refresh",
    () => refreshExpiredMcpOAuthTokens({ credentialStore: deps.credentialStore }),
    MCP_OAUTH_REFRESH_TIMEOUT_MS,
  );

  // Bound worker readiness as well as the secrets request itself.
  if (runner instanceof ContainerSessionRunner) {
    const containerRunner = runner;
    await withFailOpenTimeout(
      "push-agent-secrets",
      () =>
        containerRunner.tryPushAgentSecrets(
          selectAgentEnvForPush({
            serviceManager: containerRunner.serviceManager,
            credentialStore: deps.credentialStore,
          }),
        ),
      PUSH_AGENT_SECRETS_TIMEOUT_MS,
    );
  }

  return selectedRoute ? { turnRoute: selectedRoute } : {};
}

// After a 401, bypass expiry ordering: a later expiry does not prove a token is still valid.
export function repushSessionAgentToken(
  runner: SessionRunnerInterface | null,
  args: { sessionId: string; agentId: AgentId; deps: Pick<SessionAgentEnvDeps, "credentialsDir" | "sessionManager"> },
): void {
  if (!(runner instanceof ContainerSessionRunner)) return;
  try {
    const markers = requireSessionAccountMarker(args.deps.credentialsDir, args.sessionId);
    const residentId = runner.residentRoute?.kind === "account" ? runner.residentRoute.id : undefined;
    // docs/340 — an OpenCode turn on a Claude account holds Claude's files under Claude's marker.
    const claudeHeld = isOpenCodeHarness(args.agentId) && residentId !== undefined && markers.claude === residentId;
    const marked = claudeHeld ? markers.claude : markers[args.agentId];
    if (marked) {
      repushProviderAccountToken(args.deps.credentialsDir, args.sessionId, claudeHeld ? "claude" : args.agentId, marked);
    } else if (runner.residentRoute?.id !== "claude-env-oauth") {
      repushAgentToken(args.deps.credentialsDir, args.sessionId, args.agentId);
    }
  } catch (err) {
    console.warn("[credentials] 401-recovery token repush failed:", getErrorMessage(err));
  }
}

export function finalizeSessionAgentEnvironment(
  runner: SessionRunnerInterface | null,
  args: {
    sessionId: string;
    agentId: AgentId;
    deps: SessionAgentEnvDeps;
    capturedRoute?: Pick<SessionInfo, "providerRouteKind" | "providerRouteId">;
  },
): void {
  // Resident processes can rotate tokens between turns; keep their watchers alive.
  const residentAgentAlive =
    runner instanceof ContainerSessionRunner && (runner.getAgent() ?? null) !== null;
  // A disposed runner has stopped its own watch; one that is there belongs to its replacement.
  if (!residentAgentAlive && !runner?.disposed) stopTokenWriteBackWatch(args.sessionId);
  if (!(runner instanceof ContainerSessionRunner)) return;
  const session = args.deps.sessionManager.get(args.sessionId);
  try {
    // Use the turn's captured route or the disk marker, never the mutable session row.
    const markerAccountId = args.capturedRoute
      ? undefined
      : requireSessionAccountMarker(args.deps.credentialsDir, args.sessionId)[args.agentId];
    const route = args.capturedRoute
      ?? (markerAccountId
        ? { providerRouteKind: "account" as const, providerRouteId: markerAccountId }
        : undefined);
    if (route?.providerRouteKind === "account" && route.providerRouteId) {
      const serviceId = args.deps.credentialStore.getCredentialRoute(route.providerRouteId)?.serviceId;
      syncProviderAccountTokenBack(
        args.deps.credentialsDir,
        args.sessionId,
        accountCredentialHarness(args.agentId, serviceId),
        route.providerRouteId,
        { sessionOwnRoute: true },
      );
    } else if (route?.providerRouteId !== "claude-env-oauth") {
      syncAgentTokenBack(args.deps.credentialsDir, args.sessionId, args.agentId);
    }
  } catch (err) {
    console.warn("[credentials] token sync-back failed:", getErrorMessage(err));
  }

  // eslint-disable-next-line no-restricted-syntax -- docs/155: Claude-only memory dir layout, see syncMemoryBack
  if (args.agentId === "claude" && session?.remoteUrl) {
    try {
      syncMemoryBack(args.deps.credentialsDir, args.sessionId, repoUrlToHash(session.remoteUrl));
    } catch (err) {
      console.warn("[credentials] memory sync-back failed:", getErrorMessage(err));
    }
  }
}
