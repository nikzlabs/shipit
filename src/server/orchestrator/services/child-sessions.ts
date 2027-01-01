import { randomUUID } from "node:crypto";
import { safeSimpleGit } from "../../shared/git-hooks-guard.js";
import { isLiveMergeWatch, type SessionManager } from "../sessions.js";
import { addUnreportedPr, mergedAfterReport, samePrOutcome, unreportedPrs, withUnreportedPrs } from "../merge-watch-prs.js";
import type { SessionRunnerRegistry, SessionRunnerInterface } from "../session-runner.js";
import { REPOSITORY_UNTRUSTED_CODE, isAgentWorking } from "../session-runner.js";
import { ownerRepoFromRepoId, parseGitHubRemote, repoIdFromSpelling, stripUrlCredentials } from "../git-utils.js";
import type { RepoStore } from "../repo-store.js";
import { SANDBOX_GRANT_LABELS } from "../../shared/schedule-describe.js";
import type {
  SessionInfo,
  AgentId,
  SessionMergeWatch,
  SpawnTarget,
  SessionMessageOrigin,
  SessionReportCard,
} from "../../shared/types.js";
import type { BillingMode } from "../../shared/catalogue/index.js";
import { selectionExists } from "../../shared/catalogue/index.js";
import {
  implementerFor,
  resolveSpawnTargetForChild,
  type ResolvedSpawnTarget,
} from "./sub-agent-target.js";
import { joinRolePrompt, ROLE_PROMPT_LIMITS } from "./roles.js";
import { applyModelRetirement } from "../model-retirement.js";
import type { CredentialStore } from "../credential-store.js";
import type { ProviderAccountManager } from "../provider-account-manager.js";
import { agentIdForModel, getAgentCapabilities, KNOWN_AGENT_IDS } from "../../shared/agent-registry.js";
import { isHarnessInstalled } from "../../shared/installed-harnesses.js";
import { prepareSessionAgentEnvironment } from "../session-agent-env.js";
import { graduateSession, type GraduateSessionDeps } from "./graduate-session.js";
import { ServiceError } from "./types.js";
import type { ClaimSessionService } from "./claim-session.js";
import { handWorkspaceBackToWorker } from "../session-worker-uid.js";
import { restoreLfsAfterTreeRewrite } from "../git-lfs.js";
import { setLfsNotice, setStaleCodeNotice, type WorkspaceNoticeStore } from "../workspace-notices.js";
import { prepareDispatch } from "../prepared-dispatch.js";
import { isSessionDone } from "../../shared/session-resolution.js";
import type { InboxTold, SessionInbox } from "./session-inbox.js";
import { emitOutsideCard, type InProgressPersister } from "../chat-card-persistence.js";
import { getErrorMessage } from "../../shared/utils.js";
import { isArchived } from "../archived-session.js";

/** A watch on a resolved child that has nothing left to report would stay armed until disarmed by hand. */
export class ResolvedChildWatchError extends ServiceError {
  constructor(public readonly child: SessionInfo, lastPr: SessionMergeWatch["reportedPr"], told: boolean) {
    const which = lastPr ? `Its last pull request, #${lastPr.prNumber}, ${lastPr.outcome}` : "Its pull request merged or closed";
    const ended = child.markedDoneAt
      ? "It is marked done"
      : `${which} after its last turn${told ? ", and you were already told about it" : ""}`;
    super(
      409,
      `${child.title} is resolved; no watch was armed. ${ended}, so there is nothing to watch. `
        + "To give it more work, send it with `shipit session message`; "
        + "once the child is working again, arm the watch then.",
    );
  }
}

/** The resolved state of a child, for `shipit session view` and the merge watch (docs/196-session-notify-on-merge req 5). */
export function isChildResolved(
  sessionManager: SessionManager,
  runnerRegistry: Pick<SessionRunnerRegistry, "get">,
  child: SessionInfo,
): boolean {
  return isSessionDone(child, {
    hasUnfinishedDescendant: hasVisibleDirectChildren(sessionManager, child.id),
    agentWorking: isAgentWorking(runnerRegistry.get(child.id)),
  });
}

/** Refused before the claim, so no session, clone or container exists (docs/243). */
export class SpawnRepositoryUntrustedError extends ServiceError {
  readonly code = REPOSITORY_UNTRUSTED_CODE;

  constructor(public readonly repoUrl: string) {
    const parsed = parseGitHubRemote(repoUrl);
    const repo = parsed ? `${parsed.owner}/${parsed.repo}` : stripUrlCredentials(repoUrl);
    super(
      403,
      `ShipIt did not create the session: the repository ${repo} is not trusted, so an agent cannot `
        + `receive a message there. Trust is the user's decision: open a session on ${repo} in ShipIt `
        + 'and select "Trust this repository". Then try again.',
    );
  }
}

/** docs/363-child-session-limit — `limit` reaches the HTTP answer, so a client need not read the text. */
export class ChildLimitError extends ServiceError {
  readonly code = "child_limit";

  constructor(unfinished: number, public readonly limit: number) {
    super(
      429,
      `This session already has ${unfinished} unfinished spawned children (max ${limit}). `
        + "A child stops counting once its pull request merges or closes, until it runs again. "
        + "If a child's work is finished, mark it: `shipit session done <child-id>`. "
        + "To free a slot sooner, ask the user to archive a finished child from the sidebar. "
        + "Only the user can change the limit.",
    );
  }
}

/** An archived sandbox lends nothing: the user can no longer see or change its grants. */
function isBelowGrantedSandbox(sessionManager: SessionManager, session: SessionInfo): boolean {
  const seen = new Set([session.id]);
  let above = session.parentSessionId ? sessionManager.get(session.parentSessionId) : undefined;
  while (above && !seen.has(above.id)) {
    if (above.kind === "sandbox" && above.capabilities?.sessions === true && !isArchived(sessionManager, above.id)) {
      return true;
    }
    seen.add(above.id);
    above = above.parentSessionId ? sessionManager.get(above.parentSessionId) : undefined;
  }
  return false;
}

function requireSessionsGrant(sessionManager: SessionManager, session: SessionInfo): void {
  if (session.kind !== "sandbox") {
    if (session.kind !== "ops" && isBelowGrantedSandbox(sessionManager, session)) return;
    throw new ServiceError(
      400,
      "This session cannot name the repository of a session that it starts (--repo). Only a sandbox with the "
        + `grant "${SANDBOX_GRANT_LABELS.sessions}", and the repository sessions below it, can. A session `
        + "that you start from here is always on your own repository. For work that belongs in another "
        + "one, call the `propose_repo_session` tool: it posts a card that the user starts with one click.",
    );
  }
  if (session.capabilities?.sessions !== true) {
    throw new ServiceError(
      400,
      `This sandbox session cannot start other sessions: the grant "${SANDBOX_GRANT_LABELS.sessions}" is off. `
        + "Only the user can turn it on, with Change on the sandbox banner or in Session settings; it applies "
        + "at once. Until then, do the work in this session: in-turn subagents and `shipit agent run` still work here.",
    );
  }
}

/**
 * docs/359-sandbox-child-sessions — the repository that the caller names for its child, as the URL
 * ShipIt stored for it, never as the caller's text. Undefined when the child takes its parent's.
 */
export function resolveNamedSpawnRepo(
  sessionManager: SessionManager,
  repoStore: Pick<RepoStore, "find">,
  parentSessionId: string,
  named: unknown,
): string | undefined {
  const parent = sessionManager.get(parentSessionId);
  if (!parent) throw new ServiceError(404, "Parent session not found");
  if (parent.kind !== "sandbox" && named === undefined) return undefined;
  requireSessionsGrant(sessionManager, parent);
  if (typeof named !== "string" || !named.trim()) {
    throw new ServiceError(
      400,
      "Name the repository of the session that you start: pass --repo <owner/name>. "
        + "`shipit session repos` lists the ones you can name.",
    );
  }
  const repo = repoStore.find(named);
  if (!repo) {
    // The refusal is stored in the chat, and other text could carry a credential.
    const github = ownerRepoFromRepoId(repoIdFromSpelling(named) ?? "");
    const label = github ? `${github.owner}/${github.repo}` : "the text after --repo";
    throw new ServiceError(
      400,
      `ShipIt did not create the session: ${label} is not a repository that the user `
        + "added to ShipIt. `shipit session repos` lists the ones you can name. If the right one is not "
        + "there, ask the user to add it with Add Repository.",
    );
  }
  return repo.url;
}

/** What `--repo` takes for each repository that this session can name. */
export function listSpawnRepos(
  sessionManager: SessionManager,
  repoStore: Pick<RepoStore, "list" | "isStartable">,
  sessionId: string,
): { name: string }[] {
  const session = sessionManager.get(sessionId);
  if (!session) throw new ServiceError(404, "Session not found");
  requireSessionsGrant(sessionManager, session);
  const names = repoStore.list().filter((r) => repoStore.isStartable(r)).map(({ url }) => {
    const github = ownerRepoFromRepoId(repoIdFromSpelling(url) ?? "");
    return github ? `${github.owner}/${github.repo}` : url;
  });
  return [...new Set(names)].map((name) => ({ name }));
}

/** Removes a session that a failed spawn created. It must throw if the session still exists. */
export type DiscardSpawnedChild = (sessionId: string) => Promise<void>;

function hasVisibleDirectChildren(sessionManager: SessionManager, sessionId: string): boolean {
  return sessionManager.findChildren(sessionId).some(
    (child) => child.archived !== true && child.userArchived !== true,
  );
}

/**
 * Does this child still hold a slot against the per-parent cap?
 *
 * `isSessionDone` also decides `isChildResolved`; only its inputs differ here.
 * `agentBusy` is what the idle enforcer refuses to reclaim; here a non-empty queue also counts.
 * The walk recurses on liveness, unlike `hasVisibleDirectChildren`: finished
 * grandchildren must not hold a merged coordinator's slot.
 */
function isChildLive(
  sessionManager: Pick<SessionManager, "findChildren">,
  runnerRegistry: Pick<SessionRunnerRegistry, "get">,
  child: SessionInfo,
  seen: Set<string>,
): boolean {
  if (seen.has(child.id)) return false;
  seen.add(child.id);
  const runner = runnerRegistry.get(child.id);
  const busy = runner?.agentBusy === true || (runner?.queueLength ?? 0) > 0;
  if (!isSessionDone(child, { hasUnfinishedDescendant: false, agentWorking: busy })) return true;
  return sessionManager.findChildren(child.id)
    .some((grandchild) => isChildLive(sessionManager, runnerRegistry, grandchild, seen));
}

export function countLiveChildren(
  sessionManager: Pick<SessionManager, "findChildren">,
  runnerRegistry: Pick<SessionRunnerRegistry, "get">,
  children: readonly SessionInfo[],
): number {
  const seen = new Set<string>();
  return children.filter((child) => isChildLive(sessionManager, runnerRegistry, child, seen)).length;
}

function readPositiveIntEnv(name: string): number | undefined {
  const raw = process.env[name];
  if (!raw) return undefined;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed <= 0) {
    console.warn(`[child-sessions] ignoring ${name}=${raw} (must be a positive integer)`);
    return undefined;
  }
  return parsed;
}

// Bounds an ACCIDENTAL spawn loop across turns, which the per-turn cap cannot see.
// Not host admission control and not a defence against a determined agent: there is
// no global container ceiling (`app-lifecycle.ts:createContainerForRunner` gates only
// on the per-session OOM breaker), detached spawns are exempt, a grandchild gets a
// fresh allowance, and `gh pr close` lets an agent resolve its own children.
export const DEFAULT_MAX_ACTIVE_SPAWNED_SESSIONS =
  readPositiveIntEnv("MAX_SPAWNED_SESSIONS_PER_PARENT") ?? 16;

// Per-turn caps limit bursts, not recursive spawning or total host capacity.
export const DEFAULT_MAX_SPAWNED_SESSIONS_PER_TURN =
  readPositiveIntEnv("MAX_SPAWNED_SESSIONS_PER_TURN") ?? 6;

export const DEFAULT_MAX_SHIPIT_FIX_SESSIONS_PER_TURN =
  readPositiveIntEnv("MAX_SHIPIT_FIX_SESSIONS_PER_TURN") ?? 6;

export interface SpawnChildSessionOptions {
  prompt: string;
  title?: string;
  /** Internal inspected-build ref for Ops fixes; never an agent-supplied base. */
  base?: string;
  agent?: AgentId;
  model?: string;
  target?: SpawnTarget;
  spawnedByTurn?: string;
  maxSpawnedSessionsPerTurn?: number;
  repoUrlOverride?: string;
  /** No parent/root linkage; the originating turn still counts toward the spawn cap. */
  detached?: boolean;
  /**
   * Send the prompt unchanged: the role's standing instructions reach the agent with the
   * first turn, outside the transcript, as for a session the user starts on a role.
   */
  verbatimPrompt?: boolean;
  /**
   * Called once the child exists and before anything is sent to it, so a caller can record
   * the id durably. A throw fails the spawn and the child is removed.
   */
  onChildClaimed?: (sessionId: string) => void;
  /** Asked last, after the slow claim. A throw fails the spawn and the child is removed. */
  recheckAdmission?: () => void;
  /** Where the child's warning about its files goes, when `base` moves them after the claim. */
  workspaceNotices?: WorkspaceNoticeStore;
}

export interface SpawnChildSessionResult {
  session: SessionInfo;
  /** The returned session snapshot predates environment preparation's agent pin. */
  agentId: AgentId;
  sessionId: string;
  branch: string;
  sessions: SessionInfo[];
}

export async function spawnChildSession(
  sessionManager: SessionManager,
  runnerRegistry: SessionRunnerRegistry,
  claimService: ClaimSessionService,
  parentSessionId: string,
  opts: SpawnChildSessionOptions,
  defaultAgentId: AgentId,
  credentialsDir: string | undefined,
  credentialStore: CredentialStore | undefined,
  providerAccountManager: ProviderAccountManager | undefined,
  graduationDeps: GraduateSessionDeps,
  discardChild: DiscardSpawnedChild,
): Promise<SpawnChildSessionResult> {
  // Set by the claim. A failure after it would leave a session the caller was told had failed.
  const claimed: { sessionId?: string } = {};
  try {
    return await claimAndStartChild(
      sessionManager, runnerRegistry, claimService, parentSessionId, opts, defaultAgentId,
      credentialsDir, credentialStore, providerAccountManager, graduationDeps, claimed,
    );
  } catch (err) {
    const childId = claimed.sessionId;
    if (!childId) throw err;
    try {
      await discardChild(childId);
    } catch (discardErr) {
      console.error(`[spawn-child] Could not remove ${childId} after its spawn failed:`, discardErr);
      const message = `${getErrorMessage(err)}\nThe session ${childId} was created before this failure and still `
        + `exists: ShipIt did not remove it (${getErrorMessage(discardErr)}).`;
      // The same error, so that a typed refusal keeps its fields.
      if (err instanceof ServiceError) {
        err.message = message;
        throw err;
      }
      throw new ServiceError(500, message);
    }
    throw err;
  }
}

function requireSpawnQuota(
  sessionManager: SessionManager,
  runnerRegistry: SessionRunnerRegistry,
  parentSessionId: string,
  opts: Pick<SpawnChildSessionOptions, "detached" | "spawnedByTurn" | "maxSpawnedSessionsPerTurn">,
): void {
  const children = sessionManager.findChildren(parentSessionId);
  const limit = sessionManager.childLimit(parentSessionId) ?? DEFAULT_MAX_ACTIVE_SPAWNED_SESSIONS;
  if (!opts.detached && limit !== "unlimited") {
    const unfinished = countLiveChildren(sessionManager, runnerRegistry, children);
    if (unfinished >= limit) throw new ChildLimitError(unfinished, limit);
  }

  // Detached sessions have no parent link, but must not bypass the per-turn cap.
  if (opts.spawnedByTurn) {
    const maxPerTurn = opts.maxSpawnedSessionsPerTurn ?? DEFAULT_MAX_SPAWNED_SESSIONS_PER_TURN;
    const linkedThisTurn = children.filter((c) => c.spawnedByTurn === opts.spawnedByTurn).length;
    const detachedThisTurn = sessionManager.countDetachedSpawnedInTurn(opts.spawnedByTurn);
    if (linkedThisTurn + detachedThisTurn >= maxPerTurn) {
      throw new ServiceError(
        429,
        `Per-turn spawn limit reached (${maxPerTurn}). Wait for the current turn to end before spawning more sessions.`,
      );
    }
  }
}

async function claimAndStartChild(
  sessionManager: SessionManager,
  runnerRegistry: SessionRunnerRegistry,
  claimService: ClaimSessionService,
  parentSessionId: string,
  opts: SpawnChildSessionOptions,
  defaultAgentId: AgentId,
  credentialsDir: string | undefined,
  credentialStore: CredentialStore | undefined,
  providerAccountManager: ProviderAccountManager | undefined,
  graduationDeps: GraduateSessionDeps,
  claimed: { sessionId?: string },
): Promise<SpawnChildSessionResult> {
  const parent = sessionManager.get(parentSessionId);
  if (!parent) throw new ServiceError(404, "Parent session not found");
  if (parent.archived) throw new ServiceError(400, "Parent session is archived");
  if (!parent.workspaceDir) {
    throw new ServiceError(400, "Parent session has no workspace");
  }

  const target: SpawnTarget = opts.target ?? {
    kind: "inherit",
    overrides: {
      ...(opts.agent ? { harnessId: opts.agent } : {}),
      ...(opts.model ? { modelId: opts.model } : {}),
    },
  };

  // Resolve starting parameters once, without freezing an account route across future turns.
  const seeded = ((): ResolvedSpawnTarget | undefined => {
    if (target.kind === "inherit") return undefined;
    if (!credentialStore) {
      throw new ServiceError(
        500,
        "This runtime cannot resolve a role or an explicit target (no credential store).",
      );
    }
    return resolveSpawnTargetForChild(
      target,
      implementerFor(
        parent,
        parent.agentId ?? defaultAgentId,
        runnerRegistry.get(parentSessionId)?.appliedSpawnIdentity,
      ),
      {
        credentialStore,
        ...(providerAccountManager ? { providerAccountManager } : {}),
      },
    );
  })();
  const overrides = target.kind === "inherit" ? target.overrides : {};

  // Inherit the current role's brief, not its original parameters or a role the parent has left.
  const inheritedRole = ((): { roleName: string; rolePrompt?: string } | undefined => {
    if (target.kind !== "inherit" || target.noRole) return undefined;
    if (!parent.roleName) return undefined;
    const role = credentialStore?.getRole(parent.roleName);
    if (!role) return undefined;
    const prompt = role.prompt?.trim();
    return { roleName: parent.roleName, ...(prompt ? { rolePrompt: prompt } : {}) };
  })();

  const roleForChild = seeded ?? inheritedRole;

  // Check the task before joining: standing instructions alone must not make an empty task valid.
  const task = opts.prompt?.trim();
  if (!task) {
    throw new ServiceError(400, "prompt is required");
  }
  const trimmedPrompt = roleForChild && !opts.verbatimPrompt
    ? joinRolePrompt(task, roleForChild, ROLE_PROMPT_LIMITS.child)
    : task;
  if (trimmedPrompt.length > ROLE_PROMPT_LIMITS.child) {
    throw new ServiceError(400, "prompt exceeds 50,000 characters");
  }

  if (overrides.harnessId && !getAgentCapabilities(overrides.harnessId)) {
    throw new ServiceError(
      400,
      `Unknown agent '${overrides.harnessId}'. Valid agents: ${KNOWN_AGENT_IDS.join(", ")}.`,
    );
  }
  // Membership matters: more than one harness can offer the same model.
  const parentAgentId: AgentId = parent.agentId ?? defaultAgentId;
  const harnessOffersModel = (harnessId: AgentId, modelId: string): boolean =>
    (getAgentCapabilities(harnessId)?.models ?? []).includes(modelId);
  let agentOverride: AgentId | undefined = overrides.harnessId;
  if (overrides.modelId) {
    const modelOwner = agentIdForModel(overrides.modelId);
    if (modelOwner && !agentOverride) {
      // Set even when unchanged so the installed-harness check still runs.
      agentOverride = harnessOffersModel(parentAgentId, overrides.modelId) ? parentAgentId : modelOwner;
    } else if (modelOwner && agentOverride && !harnessOffersModel(agentOverride, overrides.modelId)) {
      throw new ServiceError(
        400,
        `Model '${overrides.modelId}' belongs to agent '${modelOwner}', not '${agentOverride}'. ` +
          `Pass --agent ${modelOwner}, or omit --agent to derive it from the model.`,
      );
    }
  }

  const namedHarness = seeded?.harnessId ?? agentOverride;
  if (namedHarness && !isHarnessInstalled(namedHarness)) {
    throw new ServiceError(400, `Agent '${namedHarness}' is not installed in this deployment.`);
  }

  // Invalid explicit effort is an error; incompatible inherited effort is dropped below.
  const namedReasoning = overrides.reasoningEffort;
  if (namedReasoning) {
    const childHarness = agentOverride ?? parentAgentId;
    const options = getAgentCapabilities(childHarness)?.reasoning?.options ?? [];
    if (!options.some((o) => o.value === namedReasoning)) {
      const valid = options.length > 0
        ? `Valid levels: ${options.map((o) => o.value).join(", ")}.`
        : "That agent declares no reasoning levels.";
      throw new ServiceError(
        400,
        `Invalid --effort '${namedReasoning}' for agent '${childHarness}'. ${valid}`,
      );
    }
  }

  requireSpawnQuota(sessionManager, runnerRegistry, parentSessionId, opts);

  const explicitTitle = opts.title?.trim();
  const claimUrl = opts.repoUrlOverride ?? parent.remoteUrl;
  if (!claimUrl) {
    throw new ServiceError(
      400,
      "Cannot spawn a child session: the parent has no remote URL. Spawn requires the parent's repo to be registered.",
    );
  }

  if (!explicitTitle) {
    throw new ServiceError(
      400,
      "A session title is required when spawning a session (pass --title). " +
        "Give it a short, human-readable name describing what the session is for.",
    );
  }
  // docs/243: the child's first dispatch is refused for an untrusted remote. Refuse here,
  // before the claim creates the session, its clone and its container.
  if (!graduationDeps.repoStore.isTrusted(claimUrl)) {
    throw new SpawnRepositoryUntrustedError(claimUrl);
  }
  // Fetch recent merges; exclude the parent and any draft the user is still composing.
  const claim = await claimService.claim(claimUrl, {
    forceFetch: true,
    skipReuse: true,
    // The repo's one warm session is kept for a person opening a session (docs/288 req 12).
    skipWarm: true,
    excludeSessionIds: [parentSessionId],
  });
  claimed.sessionId = claim.sessionId;
  opts.onChildClaimed?.(claim.sessionId);
  const newSessionId = claim.sessionId;
  const newWorkspaceDir = claim.workspaceDir;

  let branchName: string;
  try {
    branchName = (await safeSimpleGit(newWorkspaceDir).raw(["branch", "--show-current"])).trim();
    if (!branchName) {
      throw new Error("claim produced an empty branch name");
    }
  } catch (err) {
    throw new ServiceError(500, `Failed to read claimed branch: ${String(err)}`);
  }

  if (opts.base) {
    try {
      await safeSimpleGit(newWorkspaceDir).raw(["reset", "--hard", opts.base]);
    } catch (err) {
      throw new ServiceError(400, `Failed to reset to base '${opts.base}': ${String(err)}`);
    }
    // Reset runs with smudge disabled; restore LFS content for the pinned commit.
    const lfs = await restoreLfsAfterTreeRewrite(newWorkspaceDir, `Pin to ${opts.base}`, (message) =>
      console.warn(`[spawn] ${message}`),
    );
    // The claim's warnings were about the default branch, not about this commit.
    if (opts.workspaceNotices) {
      setStaleCodeNotice(opts.workspaceNotices, newSessionId, null);
      setLfsNotice(opts.workspaceNotices, newSessionId, lfs);
    }
    await handWorkspaceBackToWorker(newWorkspaceDir);
  }

  if (isArchived(sessionManager, parentSessionId)) throw new ServiceError(400, "Parent session is archived");
  opts.recheckAdmission?.();
  // Again: spawns that ran side by side during the claim each saw the same free slot.
  requireSpawnQuota(sessionManager, runnerRegistry, parentSessionId, opts);
  // Read again: the parent can have moved during the claim (docs/361-session-parent).
  const rootSessionId = sessionManager.get(parentSessionId)?.rootSessionId ?? parentSessionId;
  const childAgentId: AgentId = seeded?.harnessId ?? agentOverride ?? parentAgentId;
  const inherited = ((): { model?: string; serviceId?: string; billingMode?: BillingMode } => {
    if (seeded) {
      return {
        model: seeded.selection.modelId,
        serviceId: seeded.selection.serviceId,
        billingMode: seeded.selection.billingMode,
      };
    }
    // A named model must not acquire an unrequested service or billing mode from the parent.
    if (overrides.modelId) {
      return {
        model: overrides.modelId,
        ...(overrides.serviceId ? { serviceId: overrides.serviceId } : {}),
        ...(overrides.billingMode ? { billingMode: overrides.billingMode } : {}),
      };
    }
    if (childAgentId !== parentAgentId) return {};
    // Resolve retirement before copying the full selection, preserving its service and billing mode.
    applyModelRetirement(sessionManager, parent, parentAgentId);
    const fresh = sessionManager.get(parentSessionId) ?? parent;
    const serviceId = overrides.serviceId ?? fresh.serviceId;
    const billingMode = overrides.billingMode ?? fresh.billingMode;
    return {
      ...(fresh.model ? { model: fresh.model } : {}),
      ...(serviceId ? { serviceId } : {}),
      ...(billingMode ? { billingMode } : {}),
    };
  })();
  if ((overrides.serviceId || overrides.billingMode) && !seeded) {
    const named = inherited.model && inherited.serviceId && inherited.billingMode
      ? {
          serviceId: inherited.serviceId,
          billingMode: inherited.billingMode,
          modelId: inherited.model,
        }
      : undefined;
    if (!named || !selectionExists(named)) {
      throw new ServiceError(
        400,
        `No model '${inherited.model ?? "(none)"}' is offered by `
          + `'${inherited.serviceId ?? "(no service)"}' on the `
          + `'${inherited.billingMode ?? "(no billing mode)"}' billing mode. `
          + "Name --service, --billing-mode and --model together, or omit them to inherit "
          + "the parent's selection.",
      );
    }
  }
  // Drop an incompatible inherited triple. Seeded targets are already validated; unknown IDs pass through.
  const inheritedModel = inherited.model;
  const childHarnessOffersModel =
    seeded !== undefined
    || inheritedModel === undefined
    || harnessOffersModel(childAgentId, inheritedModel)
    || agentIdForModel(inheritedModel) === undefined;
  const selection: { model?: string; serviceId?: string; billingMode?: BillingMode } =
    childHarnessOffersModel ? inherited : {};
  const inheritedReasoning = ((): string | undefined => {
    if (seeded) return seeded.reasoningEffort;
    if (namedReasoning) return namedReasoning;
    const level = parent.reasoningEffort;
    if (!level) return undefined;
    const options = getAgentCapabilities(childAgentId)?.reasoning?.options;
    return options?.some((o) => o.value === level) ? level : undefined;
  })();
  // Before graduation, whose session-list broadcast is what the child's composer reads.
  // The live role can later clear; originRoleName remains the creation record.
  if (roleForChild?.roleName) sessionManager.setRoleName(newSessionId, roleForChild.roleName);
  graduateSession(graduationDeps, {
    sessionId: newSessionId,
    userText: trimmedPrompt,
    agentId: childAgentId,
    skipBranchRename: true,
    ...(explicitTitle ? { explicitTitle } : {}),
    ...(selection.model ? { model: selection.model } : {}),
    ...(selection.serviceId ? { serviceId: selection.serviceId } : {}),
    ...(selection.billingMode ? { billingMode: selection.billingMode } : {}),
    ...(inheritedReasoning ? { reasoning: inheritedReasoning } : {}),
    // Left unset for a verbatim prompt: the first turn sets it when it delivers the brief.
    ...(roleForChild?.roleName && !opts.verbatimPrompt ? { originRoleName: roleForChild.roleName } : {}),
    ...(opts.detached ? {} : { parentSessionId, rootSessionId }),
    ...(opts.spawnedByTurn ? { spawnedByTurn: opts.spawnedByTurn } : {}),
  });

  const child = sessionManager.get(newSessionId);
  if (!child) throw new ServiceError(500, "Failed to read back spawned child session");

  const runner = runnerRegistry.getOrCreate(newSessionId, newWorkspaceDir, childAgentId);
  if (credentialsDir && credentialStore) {
    await prepareSessionAgentEnvironment(runner, {
      sessionId: newSessionId,
      agentId: childAgentId,
      deps: {
        credentialsDir,
        credentialStore,
        sessionManager,
        ...(providerAccountManager ? { providerAccountManager } : {}),
      },
    });
  } else {
    sessionManager.setAgentId(newSessionId, childAgentId);
    sessionManager.setAgentPinned(newSessionId);
  }

  runner.dispatch(prepareDispatch({
    text: trimmedPrompt,
    agentInterface: undefined,
    ...(!opts.detached ? {
      messageOrigin: {
        sessionId: parent.id,
        sessionTitle: parent.title,
        relation: "parent" as const,
      },
    } : {}),
    execution: undefined,
    activity: undefined,
    images: undefined,
    files: undefined,
    uploads: undefined,
    permissionMode: undefined,
    postTurn: undefined,
    automatic: undefined,
    heldId: undefined,
    onTurnComplete: undefined,
    deliveryId: undefined,
    dictated: undefined,
    resetMergedBranch: undefined,
    compactContext: undefined,
    silent: undefined,
  }));

  console.log(
    `[spawn-child] Spawned session ${newSessionId} under parent ${parentSessionId}: branch=${branchName} title="${child.title}"`,
  );

  return {
    session: child,
    sessionId: child.id,
    agentId: childAgentId,
    branch: branchName,
    sessions: sessionManager.list(),
  };
}

export interface ChildSessionView {
  id: string;
  title: string;
  branch?: string;
  status: "running" | "idle" | "error";
  queueLength: number;
  parentSessionId: string;
  spawnedAt: string;
  spawnedByTurn?: string;
  prUrl?: string;
  latestAssistantMessage?: string;
  agent?: AgentId;
  model?: string;
  originRoleName?: string;
  /** Its PR merged or closed after its last turn, or it is marked done; information only, it is still reachable. */
  resolved?: true;
}

export interface ChildViewProjections {
  chatHistoryManager?: { loadLatestAssistantText(sessionId: string): string | undefined };
  prStatusPoller?: { getStatus(sessionId: string): { prUrl: string } | undefined };
}

export function listSpawnedChildren(
  sessionManager: SessionManager,
  runnerRegistry: SessionRunnerRegistry,
  parentSessionId: string,
  currentTurn?: string,
  projections: ChildViewProjections = {},
): ChildSessionView[] {
  const children = sessionManager.findChildren(parentSessionId);
  const views = children.map((c) => buildParentChildView(sessionManager, c, runnerRegistry, projections));
  if (currentTurn) {
    return views.sort((a, b) => {
      const aIn = a.spawnedByTurn === currentTurn ? 0 : 1;
      const bIn = b.spawnedByTurn === currentTurn ? 0 : 1;
      if (aIn !== bIn) return aIn - bIn;
      return b.spawnedAt.localeCompare(a.spawnedAt);
    });
  }
  return views;
}

export function getSpawnedChild(
  sessionManager: SessionManager,
  runnerRegistry: SessionRunnerRegistry,
  parentSessionId: string,
  childSessionId: string,
  projections: ChildViewProjections = {},
): ChildSessionView {
  const child = assertChildOfParent(sessionManager, parentSessionId, childSessionId);
  return buildParentChildView(sessionManager, child, runnerRegistry, projections);
}

function buildParentChildView(
  sessionManager: SessionManager,
  child: SessionInfo,
  runnerRegistry: SessionRunnerRegistry,
  projections: ChildViewProjections,
): ChildSessionView {
  const view = buildChildView(child, runnerRegistry, projections);
  if (isChildResolved(sessionManager, runnerRegistry, child)) view.resolved = true;
  return view;
}

// Use the same 404 for missing and foreign children to avoid disclosing their existence.
export function assertChildOfParent(
  sessionManager: SessionManager,
  parentSessionId: string,
  childSessionId: string,
): SessionInfo {
  const child = sessionManager.get(childSessionId);
  if (child?.parentSessionId !== parentSessionId) {
    throw new ServiceError(404, "Spawned session not found");
  }
  return child;
}

export function buildChildView(
  child: SessionInfo,
  runnerRegistry: SessionRunnerRegistry,
  projections: ChildViewProjections,
): ChildSessionView {
  const runner = runnerRegistry.get(child.id);
  const errored = (runner?.lastTurnErrored ?? false) || child.lastTurnErrored === true;
  const view: ChildSessionView = {
    id: child.id,
    title: child.title,
    status: runner?.running ? "running" : errored ? "error" : "idle",
    queueLength: runner?.queueLength ?? 0,
    parentSessionId: child.parentSessionId ?? "",
    spawnedAt: child.createdAt,
  };
  if (child.branch) view.branch = child.branch;
  if (child.spawnedByTurn) view.spawnedByTurn = child.spawnedByTurn;
  if (child.agentId) view.agent = child.agentId;
  if (child.model) view.model = child.model;
  if (child.originRoleName) view.originRoleName = child.originRoleName;
  const latest = projections.chatHistoryManager?.loadLatestAssistantText(child.id);
  if (latest) view.latestAssistantMessage = latest;
  const pr = projections.prStatusPoller?.getStatus(child.id);
  if (pr?.prUrl) view.prUrl = pr.prUrl;
  return view;
}

export interface SendChildMessageResult {
  /** Kept for a container whose shim predates the inbox; a message is never queued now. */
  queuePosition: number;
  enqueued: boolean;
  /** docs/328-session-message-inbox — how the recipient's agent learns of the message. */
  told: InboxTold;
  /** Why the recipient could not be started, when `told` is `failed`. */
  error?: string;
}

export interface SessionCardDeps {
  runnerRegistry: Pick<SessionRunnerRegistry, "get">;
  chatHistoryManager: InProgressPersister;
}

export interface SessionMessageDeps extends SessionCardDeps {
  sessionInbox: Pick<SessionInbox, "post">;
}

/**
 * The user's record, in the recipient's transcript, of what another session sent. A card
 * with no text: a row with text is replayed to an agent as its own conversation.
 */
export function surfaceSessionCard(deps: SessionCardDeps, recipientId: string, card: SessionReportCard): void {
  emitOutsideCard(
    deps.runnerRegistry.get(recipientId),
    { type: "session_report_card", sessionId: recipientId, card },
    { role: "assistant", text: "", sessionReport: card },
    { chatHistoryManager: deps.chatHistoryManager, sessionId: recipientId },
  );
}

function requireMessageText(text: unknown): string {
  const trimmed = typeof text === "string" ? text.trim() : "";
  if (!trimmed) throw new ServiceError(400, "Message text is required");
  if (trimmed.length > 50_000) {
    throw new ServiceError(400, "Message text exceeds 50,000 characters");
  }
  return trimmed;
}

/**
 * docs/328-session-message-inbox req 8 — a message that a trusted API client carries from the
 * agent of `from`. The client is what admits it; no agent can call this.
 */
export async function postSessionMessage(
  deps: SessionMessageDeps & { sessionManager: SessionManager },
  sessionId: string,
  from: unknown,
  text: unknown,
): Promise<Pick<SendChildMessageResult, "told" | "error">> {
  const { sessionManager } = deps;
  if (typeof from !== "string" || !from) throw new ServiceError(400, "from must be a session id");
  const trimmed = requireMessageText(text);
  const target = sessionManager.get(sessionId);
  // A pool session is nobody's work yet, and the inbox would start a turn in it.
  if (!target || target.warm) throw new ServiceError(404, "Session not found");
  const sender = sessionManager.get(from);
  if (!sender) throw new ServiceError(404, "The session in `from` was not found");
  if (from === sessionId) throw new ServiceError(400, "A session cannot send a message to itself");
  if (isArchived(sessionManager, sessionId)) throw new ServiceError(400, "Session is archived");
  if (isArchived(sessionManager, from)) throw new ServiceError(400, "The session in `from` is archived");
  const { told, error } = await deliverSessionMessage(deps, target, trimmed, {
    sessionId: sender.id,
    sessionTitle: sender.title,
    relation: "other",
  });
  return { told, ...(error ? { error } : {}) };
}

export async function sendChildMessage(
  deps: SessionMessageDeps & { sessionManager: SessionManager },
  parentSessionId: string,
  childSessionId: string,
  text: string,
): Promise<SendChildMessageResult> {
  const { sessionManager } = deps;
  const trimmed = requireMessageText(text);
  const child = assertChildOfParent(sessionManager, parentSessionId, childSessionId);
  // A resolved child is reached too (docs/233-child-session-report req 1): its inbox starts it.
  if (child.archived || child.userArchived) {
    throw new ServiceError(400, "Child session is archived");
  }

  return deliverSessionMessage(deps, child, trimmed, {
    sessionId: parentSessionId,
    sessionTitle: sessionManager.get(parentSessionId)?.title ?? "Parent session",
    relation: "parent",
  });
}

/**
 * The delivery half of `sendChildMessage`, with no admission rule of its own.
 *
 * Every caller decides separately who is allowed to reach `target`:
 * `sendChildMessage` allows a direct child, docs/314's proposal card allows
 * anything the user approved by clicking, and `postSessionMessage` serves an API client. The message goes to the target's inbox
 * (docs/328-session-message-inbox); it is not a turn.
 */
export async function deliverSessionMessage(
  deps: SessionMessageDeps,
  target: SessionInfo,
  text: string,
  origin: SessionMessageOrigin,
): Promise<SendChildMessageResult> {
  if (!target.workspaceDir) {
    throw new ServiceError(400, "Target session has no workspace");
  }
  // The agent reads the inbox; this is what the user of that session sees
  // (docs/314-session-message-proposal req 6).
  surfaceSessionCard(deps, target.id, {
    cardId: `session-message-${randomUUID()}`,
    fromSessionId: origin.sessionId,
    fromTitle: origin.sessionTitle,
    relation: origin.relation,
    body: text,
    createdAt: new Date().toISOString(),
  });
  const { told, error } = await deps.sessionInbox.post(target, { origin, body: text });
  const toldNow = told === "steered" || told === "started";
  return { queuePosition: 0, enqueued: !toldNow, told, ...(error ? { error } : {}) };
}

export interface RegisterMergeWatchResult {
  childId: string;
  state: SessionMergeWatch["state"];
  alreadyArmed: boolean;
  /** The parent was already told about this PR, or its notice is on its way: the watch does not fire for it. */
  skipsPr?: number;
  /** The child has no open PR and no ended one is owed to the parent: the watch waits for its next PR. */
  noOpenPr: boolean;
  /** No turn or background work runs in the child, and none is queued. */
  childIdle: boolean;
}

function childNow(
  sessionManager: SessionManager,
  runnerRegistry: Pick<SessionRunnerRegistry, "get">,
  child: SessionInfo,
  owesPr: boolean,
): Pick<RegisterMergeWatchResult, "noOpenPr" | "childIdle"> {
  const runner = runnerRegistry.get(child.id);
  return {
    noOpenPr: !owesPr && sessionManager.getPrStatus(child.id)?.prState !== "open",
    childIdle: !isAgentWorking(runner) && (runner?.queueLength ?? 0) === 0,
  };
}

/** The last PR of the child that merged or closed, from the two places that keep one. */
function lastEndedPr(sessionManager: SessionManager, child: SessionInfo): SessionMergeWatch["reportedPr"] {
  const status = sessionManager.getPrStatus(child.id);
  if (status?.prNumber && (status.prState === "merged" || status.prState === "closed")) {
    return { prNumber: status.prNumber, outcome: status.prState };
  }
  const previous = child.previousMergedPr;
  return previous ? { prNumber: previous.number, outcome: "merged" } : undefined;
}

// Would the register-time `checkAndFireNow` report a PR at once? Mirrors
// `MergeWatchManager.unreportedPrFor`; a resolved child with one is not refused (req 5).
function hasPrToReport(
  sessionManager: SessionManager,
  child: SessionInfo,
  reportedPr: SessionMergeWatch["reportedPr"],
  owed: readonly unknown[],
): boolean {
  if (owed.length > 0) return true;
  const previous = child.previousMergedPr;
  if (previous && reportedPr && mergedAfterReport(previous.number, reportedPr)) return true;
  const status = sessionManager.getPrStatus(child.id);
  return status?.prState === "merged" || status?.prState === "closed"
    ? !samePrOutcome(reportedPr, { prNumber: status.prNumber, outcome: status.prState })
    : false;
}

// The child's own `--self` watch is stored apart (`selfMergeWatch`); this never writes it, and
// reads it only for the log line.
export function registerMergeWatch(
  sessionManager: SessionManager,
  runnerRegistry: Pick<SessionRunnerRegistry, "get">,
  parentSessionId: string,
  childSessionId: string,
): RegisterMergeWatchResult {
  const child = assertChildOfParent(sessionManager, parentSessionId, childSessionId);
  if (child.archived) {
    throw new ServiceError(400, "Child session is archived");
  }
  const parent = sessionManager.get(parentSessionId);
  if (!parent || parent.archived || parent.userArchived) {
    throw new ServiceError(400, "Parent session is archived");
  }
  const existing = child.mergeWatch;
  const own = existing?.parentSessionId === parentSessionId ? existing : undefined;
  if (own?.state === "armed") {
    console.log(
      `[merge-watch] parent ${parentSessionId} armed its watch on ${childSessionId} again: `
      + "already armed, nothing changed",
    );
    return {
      childId: childSessionId,
      state: "armed",
      alreadyArmed: true,
      ...(own.reportedPr ? { skipsPr: own.reportedPr.prNumber } : {}),
      ...childNow(sessionManager, runnerRegistry, child, hasPrToReport(sessionManager, child, own.reportedPr, unreportedPrs(own))),
    };
  }
  if (own?.state === "merge-observed") {
    // docs/196-session-notify-on-merge req 3 — only a watch that an older ShipIt left with a
    // wake turn in delivery is here. It keeps its record, and the manager arms the watch that
    // follows when this one ends.
    const deliveringPr = own.mergedPr?.prNumber;
    const alreadyQueued = own.rearmedAt !== undefined;
    if (!alreadyQueued) {
      sessionManager.setMergeWatch(childSessionId, { ...own, rearmedAt: new Date().toISOString() });
    }
    const result = alreadyQueued ? "an arm for the next PR was already queued" : "armed for the next PR";
    console.log(
      `[merge-watch] parent ${parentSessionId} armed its watch on ${childSessionId} before the notice `
      + `about PR #${deliveringPr ?? "?"} was stored: ${result}`,
    );
    return {
      childId: childSessionId,
      state: "merge-observed",
      alreadyArmed: alreadyQueued,
      ...(deliveringPr !== undefined ? { skipsPr: deliveringPr } : {}),
      // The PR in delivery is not the next one; only the PRs kept for this arm are owed.
      ...childNow(sessionManager, runnerRegistry, child, unreportedPrs(own).length > 0),
    };
  }
  // A terminal watch can be armed again. It hands over the PR that its parent already knows
  // (req 4) and the ones that it kept for this arm (req 2). A watch whose delivery failed told
  // nobody, so its own merge goes in front of them.
  const disarmed = own?.state === "cancelled";
  // docs/354-session-timers — the user said not to tell, so what ended before this arm counts as told.
  const reportedPr = (disarmed ? lastEndedPr(sessionManager, child) : undefined) ?? own?.reportedPr;
  let owed = own && !disarmed ? unreportedPrs(own) : [];
  if (own?.state === "delivery-failed" && own.mergedPr) {
    owed = addUnreportedPr(owed, { outcome: "merged", ...own.mergedPr }, "first");
  }
  const owesPr = hasPrToReport(sessionManager, child, reportedPr, owed);
  if (!owesPr && isChildResolved(sessionManager, runnerRegistry, child)) {
    const lastPr = lastEndedPr(sessionManager, child) ?? reportedPr;
    // After a disarm, `reportedPr` can name a PR the parent was never told about.
    throw new ResolvedChildWatchError(child, lastPr, !!lastPr && samePrOutcome(own?.reportedPr, lastPr));
  }
  const registeredAt = new Date().toISOString();
  const watch = withUnreportedPrs(
    {
      parentSessionId,
      watchId: randomUUID(),
      state: "armed",
      registeredAt,
      ...(reportedPr ? { reportedPr } : {}),
      // ShipIt can learn of such a PR after this arm.
      ...(disarmed ? { ignoresPrsEndedBefore: registeredAt } : {}),
    },
    owed,
  );
  sessionManager.setMergeWatch(childSessionId, watch);
  const self = child.selfMergeWatch;
  const replaces = existing ? ` (replaces its ${existing.state} watch)` : "";
  const skips = reportedPr ? `; PR #${reportedPr.prNumber} was already reported` : "";
  const beside = self && isLiveMergeWatch(self)
    ? `; the child also watches its own PR #${self.prNumber ?? "?"}`
    : "";
  console.log(
    `[merge-watch] parent ${parentSessionId} armed a watch on ${childSessionId}${replaces}${skips}${beside}`,
  );
  return {
    childId: childSessionId,
    state: "armed",
    alreadyArmed: false,
    ...(reportedPr ? { skipsPr: reportedPr.prNumber } : {}),
    ...childNow(sessionManager, runnerRegistry, child, owesPr),
  };
}

function isRunnerIdle(runner: SessionRunnerInterface | undefined): boolean {
  if (!runner) return true;
  return !runner.running && runner.queueLength === 0;
}

export const MAX_WAIT_FOR_CHILD_IDLE_MS = 60 * 60 * 1000;
export const DEFAULT_WAIT_FOR_CHILD_IDLE_MS = 5 * 60 * 1000;

export type WaitOutcome = "idle" | "error" | "archived" | "pending" | "timed-out";

export interface WaitForChildIdleResult {
  outcome: WaitOutcome;
  idle: boolean;
  timedOut: boolean;
  pending: boolean;
  child: ChildSessionView;
}

export interface WaitForChildIdleOptions {
  timeoutMs: number;
  /** Return pending after this segment; the caller owns the overall retry deadline. */
  segmentMs?: number;
  projections?: ChildViewProjections;
}

async function deriveTerminalOutcome(
  sessionManager: SessionManager,
  runnerRegistry: SessionRunnerRegistry,
  parentSessionId: string,
  childSessionId: string,
): Promise<"idle" | "error" | "archived" | "running"> {
  const child = sessionManager.get(childSessionId);
  if (child?.parentSessionId !== parentSessionId) return "archived";
  if (child.archived || child.userArchived || sessionManager.isArchiving(childSessionId)) return "archived";

  let runner = runnerRegistry.get(childSessionId);
  if (!isRunnerIdle(runner) && runner) {
    // Probe even without a viewer, so a missed worker event cannot leave the running flag stuck.
    await runner.verifyRunningState();
    runner = runnerRegistry.get(childSessionId);
  }
  // A restart can still hand queued messages, or a follow-up turn, to the runner it makes.
  if (runner?.sessionHold || runnerRegistry.isBeingReplaced(childSessionId)) return "running";
  if (isRunnerIdle(runner)) {
    const errored = (runner?.lastTurnErrored ?? false) || child.lastTurnErrored === true;
    return errored ? "error" : "idle";
  }
  return "running";
}

export async function waitForChildIdle(
  sessionManager: SessionManager,
  runnerRegistry: SessionRunnerRegistry,
  parentSessionId: string,
  childSessionId: string,
  opts: WaitForChildIdleOptions,
): Promise<WaitForChildIdleResult> {
  assertChildOfParent(sessionManager, parentSessionId, childSessionId);
  const projections = opts.projections ?? {};
  const segmented = opts.segmentMs !== undefined && opts.segmentMs > 0;
  const waitMs = segmented
    ? Math.min(opts.segmentMs!, Math.max(0, opts.timeoutMs))
    : Math.min(Math.max(0, opts.timeoutMs), MAX_WAIT_FOR_CHILD_IDLE_MS);

  const buildResult = (outcome: WaitOutcome): WaitForChildIdleResult => {
    let child: ChildSessionView;
    try {
      child = getSpawnedChild(sessionManager, runnerRegistry, parentSessionId, childSessionId, projections);
    } catch {
      // Deletion between readiness and snapshot must still allow a terminal result.
      child = {
        id: childSessionId,
        title: "",
        status: "idle",
        queueLength: 0,
        parentSessionId,
        spawnedAt: "",
      };
    }
    return {
      outcome,
      idle: outcome === "idle" || outcome === "archived",
      timedOut: outcome === "timed-out",
      pending: outcome === "pending",
      child,
    };
  };

  const derive = (): Promise<"idle" | "error" | "archived" | "running"> =>
    deriveTerminalOutcome(sessionManager, runnerRegistry, parentSessionId, childSessionId);

  const initial = await derive();
  if (initial !== "running") return buildResult(initial);

  const runner = runnerRegistry.get(childSessionId);
  return new Promise<WaitForChildIdleResult>((resolve) => {
    let settled = false;
    const finish = (outcome: WaitOutcome): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      runner?.off("idle", onIdle);
      runner?.off("disposed", onDisposed);
      resolve(buildResult(outcome));
    };
    const reDerive = (): void => {
      if (settled) return;
      void (async () => {
        const o = await derive();
        if (o !== "running") finish(o);
      })();
    };
    const onIdle = (): void => reDerive();
    // A restart or a failed start disposes the runner too, and the child's state settles only
    // after it. An archive disposes the runner before the row says so.
    const onDisposed = (): void => {
      if (segmented && !sessionManager.isArchiving(childSessionId)) finish("pending");
      else reDerive();
    };
    const timer = setTimeout(() => {
      // Recheck at the deadline in case the idle event was missed.
      void (async () => {
        const o = await derive();
        if (o !== "running") {
          finish(o);
          return;
        }
        finish(segmented ? "pending" : "timed-out");
      })();
    }, waitMs);

    // Create the timer before attaching: a synchronous event must be able to clear it.
    runner?.on("idle", onIdle);
    runner?.on("disposed", onDisposed);
  });
}

