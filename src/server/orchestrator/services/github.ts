import path from "node:path";
import { SecretPushRefusedError, type GitManager } from "../../shared/git.js";
import type { GitHubAuthManager } from "../github-auth.js";
import type { WorkflowRunSummary, WorkflowJobSummary, WorkflowSummary } from "../github-auth-actions.js";
import type { PullRequestDetail, PrConversation, PrListState, ListedPullRequest, PrLookupOptions, MergeAttempt } from "../github-auth-prs.js";
import type { ChatHistoryManager, PersistedMessage } from "../chat-history.js";
import type { AutoMergeManagedReason, AutoMergeState, PrAutoMergeError } from "../../shared/types/github-types.js";
import type { PrStatusPoller } from "../pr-status-poller.js";
import type { SessionRunnerRegistry } from "../session-runner.js";
import type { SessionManager } from "../sessions.js";
import { parseGitHubRemote } from "../git-utils.js";
import type { GitRemoteCredentialResolver } from "../../shared/git-remote-credential.js";
import { isWorkflowScopeRefusal, resolvePrBaseBranch } from "./git.js";
import { findSharedBranchRefusal, findUnownedPushRefusal, isForeignBranch } from "./push-target-guard.js";
import { rankRepoSearchResults } from "./repo-search-ranking.js";
import { ServiceError } from "./types.js";
import { validateNonEmptyString } from "./validation.js";
import { withAgentCommentPrefix } from "../../shared/agent-comment-prefix.js";
import { getErrorMessage } from "../validation.js";
import type { GitHubStatus } from "./types.js";
import { logMergePerformed } from "./merge-attribution.js";
import {
  decideMerge, describeBackgroundWork, githubRefusalClearsByItself, readMergeObservation,
  RETRYABLE_REFUSALS,
} from "./merge-gate.js";
import { describeMergeCheckFailure, type MergeCheckFailure, type MergeCheckGate, type MergeCheckGatekeeper } from "./merge-check.js";
import { formatUnresolvedConflictNotice } from "./conflict-marker-notice.js";
import { formatSecretScanNotice } from "./secret-scan-notice.js";
import { freshenBaseRef } from "./freshen-base-ref.js";
import type { SupersededMergedPr } from "./pr-rearm.js";
import { formatCommitHookNotice } from "./commit-hook-notice.js";
import { formatUnreadableWorkspaceNotice } from "./unreadable-workspace-notice.js";
import { emitNoticePostTurn, persistNoticeUnattached } from "../chat-card-persistence.js";
import type { GenerateText } from "../non-turn-model.js";

/** Repair only local-cache origins. Reads with --repo must not create or replace a push target. */
async function resolveGitHubRemote(
  git: GitManager,
  remoteUrl?: string,
): Promise<{ owner: string; repo: string } | { error: string }> {
  if (remoteUrl) {
    const parsed = parseGitHubRemote(remoteUrl);
    if (parsed) {
      const remotes = await git.getRemotes();
      const origin = remotes.find((r) => r.name === "origin");
      if (origin && origin.url !== remoteUrl && path.isAbsolute(origin.url)) {
        await git.addRemote("origin", remoteUrl);
      }
      return parsed;
    }
  }
  const remotes = await git.getRemotes();
  const origin = remotes.find((r) => r.name === "origin");
  if (!origin) return { error: "No 'origin' remote configured" };
  const parsed = parseGitHubRemote(origin.url);
  if (!parsed) return { error: "Remote URL is not a GitHub repository" };
  return parsed;
}

async function requireGitHubRemote(
  git: GitManager,
  githubAuthManager: GitHubAuthManager,
  remoteUrl?: string,
): Promise<{ owner: string; repo: string }> {
  if (!githubAuthManager.authenticated) throw new ServiceError(401, "Not authenticated with GitHub");
  const resolved = await resolveGitHubRemote(git, remoteUrl);
  if ("error" in resolved) throw new ServiceError(400, resolved.error);
  return resolved;
}

/**
 * Include terminal PRs so a merged branch does not appear PR-less and cause duplicates. For the same
 * reason, a lookup that GitHub refuses throws.
 */
async function findBranchPr(
  githubAuthManager: GitHubAuthManager,
  owner: string,
  repo: string,
  head: string,
): Promise<{
  number: number; url: string; base: string; title: string; body: string;
  state: "open" | "closed"; merged: boolean; headSha: string | null;
} | null> {
  const open = await githubAuthManager.findPullRequest(owner, repo, head, { throwOnRefusal: true });
  if (open) return { ...open, state: "open", merged: false, headSha: null };

  const any = await githubAuthManager.findPullRequestAnyState(owner, repo, head, { throwOnRefusal: true });
  if (!any) return null;
  return {
    number: any.number,
    url: any.url,
    base: any.base,
    title: any.title,
    body: any.body,
    state: any.state,
    merged: any.merged_at !== null,
    headSha: any.head_sha ?? null,
  };
}

/** Release preflight: check the existing PR's base before agentCreatePr can push to it. */
export async function findBranchPullRequest(
  git: GitManager,
  githubAuthManager: GitHubAuthManager,
  head: string,
  remoteUrl?: string,
): Promise<{ number: number; base: string; state: "open" | "closed"; merged: boolean } | null> {
  if (!githubAuthManager.authenticated) throw new ServiceError(401, "Not authenticated with GitHub");
  const resolved = await resolveGitHubRemote(git, remoteUrl);
  if ("error" in resolved) return null;
  const pr = await findBranchPr(githubAuthManager, resolved.owner, resolved.repo, head);
  if (!pr) return null;
  return { number: pr.number, base: pr.base, state: pr.state, merged: pr.merged };
}

export {
  fetchCIFailureLogs,
  buildCIFixPrompt,
  dispatchAutoFix,
  triggerCIFix,
} from "./github-ci-fix.js";

/** Recent personal repos shown before anything is typed, and right after connecting. */
const DEFAULT_REPO_LIST_SIZE = 15;

export function getGitHubStatus(githubAuthManager: GitHubAuthManager): GitHubStatus {
  return githubAuthManager.getStatus();
}

export async function listGitHubOrgs(
  githubAuthManager: GitHubAuthManager,
): Promise<{ login: string; avatarUrl: string }[]> {
  if (!githubAuthManager.authenticated) return [];
  return githubAuthManager.listOrgs();
}

/**
 * GitHub's repo search regularly omits the caller's own repos — its index lags,
 * and `in:name` relevance buries them under public repos. So the personal list
 * is always fetched alongside the search and ranked first, rather than trusting
 * the search API to return it (docs/027-github-import).
 */
export async function searchGitHubRepos(
  githubAuthManager: GitHubAuthManager,
  query: string,
) {
  if (!githubAuthManager.authenticated) return [];

  const trimmed = query.trim();
  if (trimmed.length < 2) {
    return (await githubAuthManager.listUserRepos()).slice(0, DEFAULT_REPO_LIST_SIZE);
  }

  const [personalRepos, searchResults] = await Promise.all([
    githubAuthManager.listUserRepos(),
    githubAuthManager.searchRepos(trimmed),
  ]);
  return rankRepoSearchResults(trimmed, personalRepos, searchResults);
}

/** `null` means that the branch has no pull request. A lookup that could not be made throws. */
export async function getPrStatus(
  githubAuthManager: GitHubAuthManager,
  git: GitManager,
  remoteUrl?: string,
) {
  if (!githubAuthManager.authenticated) {
    // Not `resolveGitHubRemote`: it can repoint origin.
    const remotes = await git.getRemotes().catch(() => []);
    const origin = remotes.find((r) => r.name === "origin")?.url;
    if (![remoteUrl, origin].some((url) => url && parseGitHubRemote(url))) return null;
    throw new ServiceError(401, "Not authenticated with GitHub");
  }
  const resolved = await resolveGitHubRemote(git, remoteUrl);
  if ("error" in resolved) return null;

  const head = await git.getCurrentBranch();
  const pr = await findBranchPr(githubAuthManager, resolved.owner, resolved.repo, head);
  if (!pr) return null;

  const stats = await git.diffStatVsBranch(pr.base);
  const checks = await githubAuthManager.getCheckStatus(resolved.owner, resolved.repo, head);

  return {
    url: pr.url,
    number: pr.number,
    title: pr.title,
    baseBranch: pr.base,
    headBranch: head,
    state: pr.state,
    merged: pr.merged,
    insertions: stats.insertions,
    deletions: stats.deletions,
    checks,
    autoMergeEnabled: false,
    // The poller fills these fields; this read does not fetch them.
    mergeable: "unknown",
    reviewDecision: "none",
  };
}

export function getGitCredential(
  githubAuthManager: GitHubAuthManager,
  host: string | undefined,
): { username: string; password: string } | null {
  const normalizedHost = (host ?? "").trim().toLowerCase();
  // Never give the GitHub token to an arbitrary remote host.
  if (normalizedHost !== "github.com") return null;
  const token = githubAuthManager.getToken();
  if (!token) return null;
  return { username: "x-access-token", password: token };
}

export async function getRepoScopedGitCredential(
  githubAuthManager: GitHubAuthManager,
  args: { host: string | undefined; owner?: string; repo?: string },
): Promise<{ username: string; password: string } | null> {
  const normalizedHost = (args.host ?? "").trim().toLowerCase();
  if (normalizedHost !== "github.com") return null;

  if (args.owner && args.repo && githubAuthManager.appTokensEnabled()) {
    const minted = await githubAuthManager.mintRepoScopedToken(args.owner, args.repo);
    if (minted) return { username: "x-access-token", password: minted };
    console.warn(
      `[github] App-token mint failed for ${args.owner}/${args.repo}; falling back to PAT for the git credential broker`,
    );
  }
  return getGitCredential(githubAuthManager, args.host);
}

const REMOTE_CREDENTIAL_DEADLINE_MS = 5_000;

/** Bound App-token minting so it cannot stall post-turn push; fall back to the configured PAT. */
export async function resolveOrchestratorGitRemoteCredential(
  githubAuthManager: GitHubAuthManager,
  args: { host: string | undefined; owner?: string; repo?: string },
  deadlineMs: number = REMOTE_CREDENTIAL_DEADLINE_MS,
): Promise<{ username: string; password: string } | null> {
  const pat = getGitCredential(githubAuthManager, args.host);
  if (!args.owner || !args.repo || !githubAuthManager.appTokensEnabled()) return pat;

  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<typeof TIMED_OUT>((resolve) => {
    timer = setTimeout(() => { resolve(TIMED_OUT); }, deadlineMs);
    timer.unref?.();
  });
  try {
    const resolved = await Promise.race([
      getRepoScopedGitCredential(githubAuthManager, args),
      deadline,
    ]);
    if (resolved === TIMED_OUT) {
      console.warn(
        `[github] repo-scoped git credential for ${args.owner}/${args.repo} did not resolve within `
        + `${deadlineMs}ms — using the PAT so the remote operation is not held up`,
      );
      return pat;
    }
    return resolved;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

const TIMED_OUT = Symbol("credential-deadline");

export function gitRemoteCredentialResolver(
  githubAuthManager: GitHubAuthManager,
): GitRemoteCredentialResolver {
  return (remote) => resolveOrchestratorGitRemoteCredential(githubAuthManager, {
    host: remote.host,
    owner: remote.owner,
    repo: remote.repo,
  });
}

export async function createPullRequest(
  git: GitManager,
  githubAuthManager: GitHubAuthManager,
  title: string,
  body: string,
  base: string,
  draft?: boolean,
  remoteUrl?: string,
): Promise<{
  success: boolean;
  url?: string;
  number?: number;
  message?: string;
  owner: string;
  repo: string;
}> {
  if (!githubAuthManager.authenticated) throw new ServiceError(401, "Not authenticated with GitHub");
  const trimmedTitle = title.trim();
  const trimmedBase = base.trim();
  if (!trimmedTitle) throw new ServiceError(400, "PR title is required");
  if (trimmedTitle.length > 256) throw new ServiceError(400, "PR title too long (max 256 characters)");
  if (!trimmedBase) throw new ServiceError(400, "Base branch is required");

  const resolved = await resolveGitHubRemote(git, remoteUrl);
  if ("error" in resolved) throw new ServiceError(400, resolved.error);

  const head = await git.getCurrentBranch();
  const result = await githubAuthManager.createPullRequest({
    owner: resolved.owner,
    repo: resolved.repo,
    title: trimmedTitle,
    body: body.trim(),
    head,
    base: trimmedBase,
    draft,
  });
  return {
    success: result.success,
    url: result.url,
    number: result.number,
    message: result.message,
    owner: resolved.owner,
    repo: resolved.repo,
  };
}

/** GitHub's own auto-merge cannot run the command. Also true when nobody can tell: ShipIt then decides at the merge. */
async function namesCheckCommand(
  mergeCheck: Pick<MergeCheckGatekeeper, "lookup"> | undefined,
  pr: { owner: string; repo: string; number: number },
): Promise<boolean> {
  const check = await mergeCheck?.lookup({ owner: pr.owner, repo: pr.repo, prNumber: pr.number });
  return check?.kind !== "none";
}

/** The caller records managed auto-merge state when a pending-check response requests it. */
export async function mergePullRequest(
  git: GitManager,
  githubAuthManager: GitHubAuthManager,
  method: string | undefined,
  remoteUrl: string | undefined,
  opts: {
    preferManaged?: boolean;
    sessionId: string;
    mergeCheck: Pick<MergeCheckGatekeeper, "guard" | "lookup">;
    /** What the failed check that the user saw is about; they merge it anyway. */
    despiteCheckOf?: { prNumber: number; headSha: string };
    /** Why the session must not merge now; read right before the merge, which can have waited. */
    blockedBy?: () => string | null;
    /** Whether checks can still register for a commit that has none. */
    graceSaysWait?: (prNumber: number, headSha: string) => Promise<boolean>;
  },
): Promise<{
  success: boolean;
  message: string;
  autoMergeEnabled?: boolean;
  managed?: boolean;
  managedReason?: AutoMergeManagedReason;
  prNumber?: number;
  checkFailure?: MergeCheckFailure;
  /** The command that runs now, and then the merge. */
  checkCommand?: string;
}> {
  if (!githubAuthManager.authenticated) throw new ServiceError(401, "Not authenticated with GitHub");

  const resolved = await resolveGitHubRemote(git, remoteUrl);
  if ("error" in resolved) return { success: false, message: resolved.error };

  const head = await git.getCurrentBranch();
  let pr;
  try {
    pr = await githubAuthManager.findPullRequest(resolved.owner, resolved.repo, head, { throwOnRefusal: true });
  } catch (err) {
    return { success: false, message: getErrorMessage(err) };
  }
  if (!pr) return { success: false, message: "No active PR for current branch" };

  const mergeMethod = (method || "merge") as "merge" | "squash" | "rebase";
  const { number } = pr;
  if (opts.despiteCheckOf && opts.despiteCheckOf.prNumber !== number) {
    return { success: false, message: `The failed check was for #${opts.despiteCheckOf.prNumber}, and the open pull request is now #${number}.` };
  }
  if (opts.despiteCheckOf) {
    // It passes over the check command only, and the card can be older than what GitHub says now.
    const { headSha } = opts.despiteCheckOf;
    const decision = await decideMerge({
      observation: await readMergeObservation(githubAuthManager, resolved.owner, resolved.repo, number),
      prNumber: number,
      localHead: { kind: "head", sha: headSha },
      graceSaysWait: async () => await opts.graceSaysWait?.(number, headSha) === true,
    });
    if (decision.action !== "merge") {
      return { success: false, message: decision.action === "refuse" ? decision.message : `PR #${number} is already merged.` };
    }
  }
  let blocked: string | null = null;
  const merge = async (checkedSha: string | undefined, baseMoved?: () => void) => {
    const sent = await githubAuthManager.mergePullRequest(
      resolved.owner, resolved.repo, number, mergeMethod, checkedSha,
      () => { blocked = opts.blockedBy?.() ?? null; return blocked; },
    );
    if (sent.success || sent.indeterminate) baseMoved?.();
    return sent;
  };
  const gate: MergeCheckGate<Awaited<ReturnType<typeof merge>>> = !opts.despiteCheckOf
    ? await opts.mergeCheck.guard(
      { sessionId: opts.sessionId, owner: resolved.owner, repo: resolved.repo, prNumber: number },
      { gitDir: git.dir, asker: "card", merge },
    )
    : { gate: "open", result: await merge(opts.despiteCheckOf.headSha) };
  if (gate.gate === "unreadable") return { success: false, message: `${gate.message}. Try again in a moment.` };
  if (gate.gate === "failed") return { success: false, message: gate.summary, checkFailure: gate };
  if (gate.gate === "running") {
    return {
      success: true,
      message: `ShipIt is running the repository's check command, \`${gate.command}\`, and merges when it succeeds.`,
      autoMergeEnabled: true,
      managed: true,
      managedReason: "merge-check",
      prNumber: number,
      checkCommand: gate.command,
    };
  }
  const { result } = gate;

  if (result.success) {
    logMergePerformed({
      owner: resolved.owner,
      repo: resolved.repo,
      prNumber: pr.number,
      sessionId: opts.sessionId,
      via: "the ShipIt merge button",
      method: mergeMethod,
    });
    return { success: true, message: "Pull request merged" };
  }

  // Not GitHub's refusal, so nothing below, which can arm auto-merge, is an answer to it.
  if (blocked !== null) return { success: false, message: blocked };

  const checks = await githubAuthManager.getCheckStatus(resolved.owner, resolved.repo, head);
  if (checks.state === "pending") {
    if (opts.despiteCheckOf) {
      return { success: false, message: "The checks on GitHub are still running. Merge again when they have passed." };
    }
    if (opts.preferManaged || await namesCheckCommand(opts.mergeCheck, { ...resolved, number })) {
      return {
        success: true,
        message: "Checks are still running — ShipIt will merge this PR once they pass and this session finishes.",
        autoMergeEnabled: true,
        managed: true,
        managedReason: opts.preferManaged ? "session-live" : "merge-check",
        prNumber: pr.number,
      };
    }
    const graphqlMethod = mergeMethod === "merge" ? "MERGE" as const : mergeMethod === "squash" ? "SQUASH" as const : "REBASE" as const;
    const autoResult = await githubAuthManager.enableAutoMerge(resolved.owner, resolved.repo, pr.number, graphqlMethod);
    return { success: autoResult.success, message: autoResult.message, autoMergeEnabled: autoResult.success };
  }

  return { success: false, message: result.message };
}

// Below the two minutes after which an agent's shell tool commonly ends a command.
const CHECK_WAIT_MS = 60_000;
const CALLER_LEFT = "Not merged — the turn that asked for this merge has ended.";

async function endsWithin(done: Promise<void>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<false>((resolve) => { timer = setTimeout(() => { resolve(false); }, Math.max(0, ms)); });
  try {
    const ended = (async () => { await done; return true; })();
    return await Promise.race([ended, late]);
  } finally {
    clearTimeout(timer);
  }
}

export async function agentMergePullRequest(
  git: GitManager,
  githubAuthManager: GitHubAuthManager,
  opts: {
    number: number;
    sessionId: string;
    method?: string;
    auto?: boolean;
    remoteUrl?: string;
    repoBound?: boolean;
    localHead?: { kind: "head"; sha: string } | { kind: "unreadable"; reason: string };
    /** Read again right before the merge, which can have waited for the check command or another merge. */
    readLocalHead?: () => Promise<{ kind: "head"; sha: string } | { kind: "unreadable"; reason: string }>;
    graceSaysWait?: (headSha: string) => Promise<boolean>;
    /** Recheck authorization and persist the claim immediately before the merge call. */
    beforeMerge?: (expectedSha: string) => string | null;
    onMerged?: (expectedSha: string) => Promise<"settled" | "deferred">;
    onRefused?: (expectedSha: string) => Promise<void>;
    /** Keep the claim until reconciliation resolves the uncertain outcome. */
    onIndeterminate?: (expectedSha: string) => Promise<void>;
    onArm?: (expectedSha: string) => string | null;
    mergeCheck: Pick<MergeCheckGatekeeper, "guard" | "lookup">;
    /** Read after a wait for the check command: a caller that is gone must not merge. */
    stillWanted?: () => boolean;
    /** When this command stops waiting for a check command that still runs. */
    checkDeadline?: number;
    /** Why the merge may no longer go out, read just before a request to GitHub that causes one. */
    withdrawn?: () => string | null;
    /** What the session's agent has running in the background, read as the request is recorded. */
    backgroundWork?: () => string[];
  },
): Promise<{ success: boolean; message: string; autoMergeEnabled?: boolean; retryable?: boolean }> {
  if (!githubAuthManager.authenticated) throw new ServiceError(401, "Not authenticated with GitHub");

  const resolved = await resolveGitHubRemote(git, opts.remoteUrl);
  if ("error" in resolved) return { success: false, message: resolved.error };

  const { owner, repo } = resolved;
  const mergeMethod = (opts.method || "merge") as "merge" | "squash" | "rebase";

  const arming = opts.auto === true && opts.repoBound === true;

  const observation = await readMergeObservation(githubAuthManager, owner, repo, opts.number);

  const decision = await decideMerge({
    observation,
    prNumber: opts.number,
    ...(arming ? { arming: true } : {}),
    localHead: opts.repoBound ? (opts.localHead ?? { kind: "unreadable", reason: "no local commit was supplied" }) : { kind: "sandbox" },
    graceSaysWait: async () => {
      if (!opts.graceSaysWait || observation.kind !== "read") return false;
      return opts.graceSaysWait(observation.headRefOid);
    },
  });

  if (decision.action === "already-merged") {
    return { success: true, message: `PR #${opts.number} is already merged` };
  }

  // Repo-bound --auto records an exact-commit request, even when checks are already green.
  if (decision.action === "arm") {
    const refusal = opts.onArm?.(decision.sha);
    if (refusal) return { success: false, message: refusal };
    const lines = [
      `ShipIt will merge PR #${opts.number} at ${decision.sha.slice(0, 8)} once its checks pass `
      + "and this session is idle. It merges that exact commit — pushing again cancels the "
      + "request, and so does withdrawing the permission to merge. A rebase ShipIt "
      + "makes itself moves the request to the rebased commit. The result appears in this "
      + "session's transcript, and a request that ends without a merge also reaches your inbox. The user can disarm it; "
      + "your next prompt then says so, and no turn starts.",
      "Idle means all of: no turn is running, no background command or sub-agent is still "
      + "running, no message is queued, and ShipIt has no work of its own in progress on the "
      + "branch. So end this turn. Do not wait for the merge in it, and do not start a background "
      + "command (a `sleep`, a poll) to check on it: each one keeps the session busy and holds "
      + "the merge back until it ends. Only if planned work must wait for the merge, run "
      + "`shipit session notify-on-merge --self` first: it starts a new turn when the pull "
      + "request merges.",
    ];
    lines.push(
      "If `shipit.yaml` on the base branch names a check command (`merge.check`), ShipIt runs it first, on the "
        + "merge of this commit into the current base. If it fails, the request ends and you get the end of its output.",
    );
    const work = opts.backgroundWork?.() ?? [];
    if (work.length > 0) {
      lines.push(
        `Background work is running in this session now (${describeBackgroundWork(work)}). `
        + "ShipIt will not merge until it ends, so stop it if it is not necessary.",
      );
    }
    return { success: true, message: lines.join("\n"), autoMergeEnabled: true };
  }

  if (decision.action === "refuse") {
    if (decision.reason === "checks-pending" && opts.auto && !opts.repoBound) {
      // GitHub performs this merge by itself, so nothing could run the command first.
      const check = await opts.mergeCheck.lookup({ owner, repo, prNumber: opts.number });
      if (check.kind !== "none") {
        return {
          success: false,
          message: check.kind === "command"
            ? `Not armed — this repository names a check command, \`${check.command}\`, and GitHub's auto-merge would `
              + "merge without it. Run `gh pr merge` without --auto once the checks on GitHub have passed."
            : `Not armed — ShipIt cannot tell whether this repository names a check command: ${check.reason}.`,
          ...(check.kind === "unreadable" ? { retryable: true } : {}),
        };
      }
      const graphqlMethod =
        mergeMethod === "merge" ? ("MERGE" as const)
        : mergeMethod === "squash" ? ("SQUASH" as const)
        : ("REBASE" as const);
      const autoResult = await githubAuthManager.enableAutoMerge(
        owner, repo, opts.number, graphqlMethod, opts.withdrawn,
      );
      return {
        success: autoResult.success,
        message: autoResult.success
          ? `Auto-merge enabled for PR #${opts.number} — it will merge once checks pass.`
          : autoResult.message,
        autoMergeEnabled: autoResult.success,
      };
    }
    const retryable = RETRYABLE_REFUSALS.has(decision.reason) ? { retryable: true } : {};
    if (decision.reason === "checks-pending" && !opts.repoBound) {
      return {
        success: false,
        message: `${decision.message} Or pass --auto to merge when checks pass, unless the repository names a check command.`,
        ...retryable,
      };
    }
    return { success: false, message: decision.message, ...retryable };
  }

  const merge = async (
    _checkedSha: string | undefined, baseMoved: () => void,
  ): Promise<MergeAttempt | { outcome: "not-sent"; message: string }> => {
    // The check command, or another merge, can take longer than the turn that asked, or the permission.
    const lastLook = () => (opts.stillWanted?.() === false ? CALLER_LEFT : opts.withdrawn?.() ?? null);
    const localHead = await opts.readLocalHead?.();
    if (localHead && (localHead.kind !== "head" || localHead.sha !== decision.sha)) {
      return { outcome: "not-sent", message: `Not merged — this workspace has moved past ${decision.sha.slice(0, 8)} since the merge was asked for. Merge again.` };
    }
    // No await between the final authorization/claim and the merge request.
    const refusal = lastLook() ?? opts.beforeMerge?.(decision.sha);
    if (refusal) return { outcome: "not-sent", message: refusal };
    // GitHub rejects atomically if the examined head has moved.
    const sent = await githubAuthManager.mergePullRequestAttempt(
      owner, repo, opts.number, mergeMethod, decision.sha, opts.stillWanted || opts.withdrawn ? lastLook : undefined,
    );
    if (sent.outcome !== "refused") baseMoved();
    return sent;
  };
  const gate: MergeCheckGate<Awaited<ReturnType<typeof merge>>> = await opts.mergeCheck.guard(
    { sessionId: opts.sessionId, owner, repo, prNumber: opts.number, headSha: decision.sha },
    { gitDir: git.dir, asker: "command", merge },
  );
  if (gate.gate === "failed") return { success: false, message: `Not merged — ${describeMergeCheckFailure(gate)}` };
  if (gate.gate === "unreadable") return { success: false, message: `Not merged — ${gate.message}. Merge again in a moment.`, retryable: true };
  if (gate.gate === "running") {
    const checkDeadline = opts.checkDeadline ?? Date.now() + CHECK_WAIT_MS;
    const ended = await endsWithin(gate.done, checkDeadline - Date.now());
    if (opts.stillWanted && !opts.stillWanted()) {
      return { success: false, message: CALLER_LEFT };
    }
    // First, because GitHub can refuse for another reason now, and that answer would hide this one.
    const failure = ended && gate.failure();
    if (failure) return { success: false, message: `Not merged — ${describeMergeCheckFailure(failure)}` };
    // From the start again: the pull request can have changed while the command ran.
    if (ended) return agentMergePullRequest(git, githubAuthManager, { ...opts, checkDeadline });
    return {
      success: false,
      message:
        `Not merged yet — ShipIt is running the repository's check command, \`${gate.command}\`, on the merge of `
        + `PR #${opts.number} into the current base. Run the same command again: it waits for this run, and merges `
        + "when the command succeeds.",
      retryable: true,
    };
  }
  const attempt = gate.result;
  if (attempt.outcome === "not-sent") return { success: false, message: attempt.message };

  if (attempt.outcome === "indeterminate") {
    await opts.onIndeterminate?.(decision.sha);
    return { success: false, message: attempt.message };
  }
  if (attempt.outcome === "refused") {
    await opts.onRefused?.(decision.sha);
    return {
      success: false,
      message: attempt.message,
      ...(githubRefusalClearsByItself(attempt.message) ? { retryable: true } : {}),
    };
  }

  logMergePerformed({
    owner,
    repo,
    prNumber: opts.number,
    sessionId: opts.sessionId,
    via: "gh pr merge",
    method: mergeMethod,
  });
  // Settle before the next branch-reset call can inspect local merge state.
  const settlement = await opts.onMerged?.(decision.sha);
  if (settlement === "deferred") {
    return {
      success: true,
      message:
        `Merged PR #${opts.number} — but ShipIt could not finish recording it, so this session's `
        + "state may not show the merge yet. Wait a moment before running "
        + "`shipit branch reset-to-base`; ShipIt retries the recording on its own.",
    };
  }
  return { success: true, message: `Merged PR #${opts.number}` };
}

export async function quickCreatePr(
  git: GitManager,
  githubAuthManager: GitHubAuthManager,
  chatHistoryManager: ChatHistoryManager,
  generateText: GenerateText,
  sessionId: string,
  sessionTitle: string,
  sessionDir: string,
  remoteUrl?: string,
  /** Caller-gated recovery for a rewritten branch whose old remote may survive. */
  reArm?: { baseBranch?: string; forceWithLease?: boolean; sessionBranch?: string | undefined },
): Promise<{
  number: number;
  url: string;
  title: string;
  body: string;
  baseBranch: string;
  headBranch: string;
  insertions: number;
  deletions: number;
  /** Discovering a PR does not establish that this session created it. */
  alreadyExisted: boolean;
  owner: string;
  repo: string;
}> {
  const resolved = await requireGitHubRemote(git, githubAuthManager, remoteUrl);

  const head = await git.getCurrentBranch();

  let refusal: Error | undefined;
  const existingPr = await githubAuthManager
    .findPullRequest(resolved.owner, resolved.repo, head, { throwOnRefusal: true })
    .catch((err: unknown) => {
      // A re-armed branch is still pushed first: the auto-push cannot replace its old remote branch.
      if (!reArm?.forceWithLease) throw err;
      refusal = err instanceof Error ? err : new Error(getErrorMessage(err));
      return null;
    });
  if (existingPr) {
    const stats = await git.diffStatVsBranch(existingPr.base);
    return {
      number: existingPr.number,
      url: existingPr.url,
      title: existingPr.title,
      body: existingPr.body,
      baseBranch: existingPr.base,
      headBranch: head,
      insertions: stats.insertions,
      deletions: stats.deletions,
      alreadyExisted: true,
      owner: resolved.owner,
      repo: resolved.repo,
    };
  }

  const shared = await findSharedBranchRefusal(git, head, reArm?.baseBranch);
  if (shared) throw new ServiceError(409, shared.message);
  const unowned = await findUnownedPushRefusal(git, head, reArm?.sessionBranch);
  if (unowned) throw new ServiceError(409, unowned);

  await pushPrBranch(async () => {
    // A branch that is not the session's own has nothing new here: `findUnownedPushRefusal` passed it.
    if (await isForeignBranch(git, head, reArm?.sessionBranch)) return;
    await (reArm?.forceWithLease ? git.forcePush("origin", head) : git.push("origin", head));
  }).catch((err: unknown) => {
    if (!refusal || !(err instanceof ServiceError)) throw err;
    throw new ServiceError(err.statusCode, `${err.message}\nThe pull request lookup failed too: ${refusal.message}`);
  });
  if (refusal) throw refusal;

  let baseBranch = reArm?.baseBranch?.trim();
  if (!baseBranch) {
    baseBranch = await resolvePrBaseBranch(git, await git.listRemoteBranches());
  }

  const title = sessionTitle || head;

  await freshenBaseRef(git, baseBranch, `pr-create ${sessionId}`);
  const description = await generatePrDescriptionFromContext(
    git, chatHistoryManager, generateText, sessionId, baseBranch, sessionDir,
  );

  const result = await githubAuthManager.createPullRequest({
    owner: resolved.owner,
    repo: resolved.repo,
    title,
    body: description,
    head,
    base: baseBranch,
  });

  if (!result.success || !result.url || !result.number) {
    throw new ServiceError(500, result.message ?? "Failed to create pull request");
  }

  const stats = await git.diffStatVsBranch(baseBranch);

  return {
    number: result.number,
    url: result.url,
    title,
    body: description,
    baseBranch,
    headBranch: head,
    insertions: stats.insertions,
    deletions: stats.deletions,
    alreadyExisted: false,
    owner: resolved.owner,
    repo: resolved.repo,
  };
}

/** Read live: the poller's snapshot may still describe a previous merged PR. */
export async function resolveSessionPr(
  git: GitManager,
  githubAuthManager: GitHubAuthManager,
  remoteUrl?: string,
  opts?: PrLookupOptions,
): Promise<{ owner: string; repo: string; head: string; pr: { number: number; url: string; base: string; title: string } | null }> {
  const resolved = await requireGitHubRemote(git, githubAuthManager, remoteUrl);
  const head = await git.getCurrentBranch();
  const pr = await githubAuthManager.findPullRequest(resolved.owner, resolved.repo, head, opts);
  return { owner: resolved.owner, repo: resolved.repo, head, pr };
}

/** Label failures are warnings; the PR operation has already succeeded. */
async function applyPrLabels(
  githubAuthManager: GitHubAuthManager,
  owner: string,
  repo: string,
  prNumber: number,
  labels: string[] | undefined,
): Promise<string | undefined> {
  const normalized = (labels ?? []).map((l) => l.trim()).filter(Boolean);
  if (normalized.length === 0) return undefined;
  const result = await githubAuthManager.addLabelsToPullRequest(owner, repo, prNumber, normalized);
  if (!result.success) {
    return `Warning: could not apply label(s) ${normalized.join(", ")}: ${result.message ?? "unknown error"}. The PR was still created/updated.`;
  }
  return undefined;
}

async function pushPrBranch(push: () => Promise<unknown>): Promise<void> {
  try {
    await push();
  } catch (err) {
    if (err instanceof SecretPushRefusedError) throw new ServiceError(422, err.message);
    const msg = getErrorMessage(err);
    if (isWorkflowScopeRefusal(err)) {
      throw new ServiceError(403,
        "Your GitHub token is missing the `workflow` scope, which is required because this branch modifies GitHub Actions workflow files.\n" +
        "Please update your token at https://github.com/settings/tokens to include the `workflow` scope, then reconnect.");
    }
    throw new ServiceError(500, `Push failed: ${msg}`);
  }
}

async function removePrLabels(
  githubAuthManager: GitHubAuthManager,
  owner: string,
  repo: string,
  prNumber: number,
  labels: string[] | undefined,
): Promise<string | undefined> {
  const normalized = (labels ?? []).map((l) => l.trim()).filter(Boolean);
  if (normalized.length === 0) return undefined;
  const failed: string[] = [];
  let lastMessage = "unknown error";
  for (const label of normalized) {
    const result = await githubAuthManager.removeLabelFromPullRequest(owner, repo, prNumber, label);
    if (!result.success) {
      failed.push(label);
      lastMessage = result.message ?? "unknown error";
    }
  }
  if (failed.length > 0) {
    return `Warning: could not remove label(s) ${failed.join(", ")}: ${lastMessage}. The PR was still updated.`;
  }
  return undefined;
}

/** Only committed and nothing-to-commit confirm that the whole tree is on the branch. */
export type TurnCommitFlush =
  | { kind: "committed"; commitHash: string }
  | { kind: "nothing-to-commit" }
  | { kind: "blocked-secret" }
  | { kind: "blocked-unreadable" }
  | { kind: "blocked-conflict"; conflictedFiles: string[]; rebaseInProgress: boolean }
  | { kind: "partial-unreadable"; commitHash: string | null };

export async function flushPendingTurnCommit(
  git: GitManager,
  deps: {
    sessionId?: string;
    runnerRegistry?: SessionRunnerRegistry;
    chatHistory?: { append(sessionId: string, message: PersistedMessage): unknown };
    /** Outside-turn callers must override the previous turn's summary. */
    summary?: string;
  },
): Promise<TurnCommitFlush> {
  const runner = deps.sessionId && deps.runnerRegistry
    ? deps.runnerRegistry.get(deps.sessionId)
    : null;

  const summary =
    deps.summary?.split("\n")[0]?.slice(0, 120)
    || runner?.turnSummary?.split("\n")[0]?.slice(0, 120)
    || "Agent turn";
  const parentHash = await git.getHeadHash();
  const { commitHash, conflictedFiles, rebaseInProgress, secretFindings, unreadable, hookFailure } =
    await git.autoCommit(summary);
  const secretBlocked = secretFindings.length > 0;
  const warn = (message: string): void => {
    if (deps.chatHistory && deps.sessionId) {
      if (runner) {
        emitNoticePostTurn((m) => runner.emitMessage(m), deps.chatHistory, deps.sessionId, message, "warn");
      } else {
        // A late consult can outlive its runner; persist its notice without one.
        persistNoticeUnattached(deps.chatHistory, deps.sessionId, message, "warn");
      }
    } else {
      runner?.emitMessage({ type: "system_notice", sessionId: runner.sessionId, level: "warn", message });
    }
  };
  if (hookFailure) warn(formatCommitHookNotice(hookFailure));
  if (unreadable) {
    warn(formatUnreadableWorkspaceNotice(unreadable, { committed: commitHash !== null, what: "This work" }));
  }
  if (secretBlocked && runner) warn(formatSecretScanNotice(secretFindings));
  if ((conflictedFiles.length > 0 || rebaseInProgress) && runner) {
    warn(formatUnresolvedConflictNotice({ conflictedFiles, rebaseInProgress }));
  }
  const unreadableBlocked = unreadable?.kind === "blocked";

  if (commitHash) {
    if (runner && parentHash) {
      // Link after history rows are final; in-progress rows can be replaced.
      runner.pendingCommitLink = { commitHash, parentCommitHash: parentHash };
    }
    runner?.emitMessage({ type: "git_committed", hash: commitHash, message: summary });
  }

  // Preserve this precedence if failures overlap.
  if (secretBlocked) return { kind: "blocked-secret" };
  if (unreadableBlocked) return { kind: "blocked-unreadable" };
  if (conflictedFiles.length > 0 || rebaseInProgress) {
    return { kind: "blocked-conflict", conflictedFiles, rebaseInProgress };
  }
  if (unreadable) return { kind: "partial-unreadable", commitHash };
  if (!commitHash) return { kind: "nothing-to-commit" };
  return { kind: "committed", commitHash };
}

export async function agentCreatePr(
  git: GitManager,
  githubAuthManager: GitHubAuthManager,
  options: {
    title?: string;
    body?: string;
    base?: string;
    draft?: boolean;
    fill?: boolean;
    labels?: string[];
    sessionTitle?: string;
    remoteUrl?: string;
    sessionId?: string;
    /** The branch recorded for the session: only it, or one this clone published, is force-pushed. */
    sessionBranch?: string | undefined;
    runnerRegistry?: SessionRunnerRegistry;
    /** Cancel only after a synchronous push has replaced the scheduled push. */
    cancelAutoPush?: (sessionId: string) => void;
    chatHistory?: ChatHistoryManager;
  },
): Promise<{
  number: number;
  url: string;
  title: string;
  baseBranch: string;
  headBranch: string;
  insertions: number;
  deletions: number;
  alreadyExisted: boolean;
  /** Resolved destination, which --repo can override. */
  owner: string;
  repo: string;
  alreadyExistedReason?: "open" | "merged-not-progressed" | "closed-not-progressed";
  notProgressedBecause?: "base-not-contained" | "no-new-work" | "base-unknown" | "fetch-failed";
  labelWarning?: string;
  /** The branch's merged PR that the new PR replaces. */
  supersededMergedPr?: SupersededMergedPr;
}> {
  const resolved = await requireGitHubRemote(git, githubAuthManager, options.remoteUrl);

  // Mid-turn PR creation must include edits not yet committed by post-turn work.
  const flush = await flushPendingTurnCommit(git, {
    sessionId: options.sessionId,
    runnerRegistry: options.runnerRegistry,
    ...(options.chatHistory ? { chatHistory: options.chatHistory } : {}),
  });
  if (flush.kind === "blocked-secret") {
    throw new ServiceError(
      422,
      "Refused to create the PR: a likely secret was found in the staged changes, so they were not committed. " +
        "Remove the secret (use an env var / ShipIt secret) — or add a `gitleaks:allow` comment to the line if it's a false positive — then try again.",
    );
  }
  if (flush.kind === "blocked-unreadable") {
    throw new ServiceError(
      422,
      "Refused to create the PR: ShipIt could not read part of the workspace, so `git add` staged "
        + "nothing and this turn's changes are not committed. Fix that path's permissions (or "
        + "gitignore it — a compose service running as its own `user:` is the usual cause), then "
        + "try again. The chat transcript names the exact path.",
    );
  }

  const head = await git.getCurrentBranch();

  // Before the existing-PR lookup: a shared branch must not become a PR head at
  // all, and both exits below this point push it.
  const sharedHead = await findSharedBranchRefusal(git, head, options.base);
  if (sharedHead) throw new ServiceError(409, sharedHead.message);
  const unowned = await findUnownedPushRefusal(git, head, options.sessionBranch);
  if (unowned) throw new ServiceError(409, unowned);
  // Such a branch has nothing new here, or it was refused above.
  const foreign = await isForeignBranch(git, head, options.sessionBranch);

  // Leave the scheduled push armed on paths that return without pushing.
  const { sessionId, cancelAutoPush } = options;
  const dropPendingAutoPush = (): void => {
    if (sessionId && !foreign) cancelAutoPush?.(sessionId);
  };

  // Reuse an open PR; require new work on the current base to replace a terminal PR.
  const existingPr = await findBranchPr(githubAuthManager, resolved.owner, resolved.repo, head);
  let reArmBase: string | undefined;
  let reArmedPastDeadPr = false;
  let supersededMergedPr: SupersededMergedPr | undefined;
  if (existingPr) {
    const returnExistingPr = async (
      alreadyExistedReason: "open" | "merged-not-progressed" | "closed-not-progressed",
      notProgressedBecause?: "base-not-contained" | "no-new-work" | "base-unknown" | "fetch-failed",
    ) => {
      const stats = await git.diffStatVsBranch(existingPr.base);
      const labelWarning = await applyPrLabels(
        githubAuthManager, resolved.owner, resolved.repo, existingPr.number, options.labels,
      );
      return {
        number: existingPr.number,
        url: existingPr.url,
        title: existingPr.title,
        baseBranch: existingPr.base,
        headBranch: head,
        insertions: stats.insertions,
        deletions: stats.deletions,
        alreadyExisted: true as const,
        owner: resolved.owner,
        repo: resolved.repo,
        alreadyExistedReason,
        ...(notProgressedBecause ? { notProgressedBecause } : {}),
        labelWarning,
      };
    };

    if (existingPr.state === "open") {
      if (!foreign) await pushPrBranch(() => git.push("origin", head));
      dropPendingAutoPush();
      return await returnExistingPr("open");
    }

    // A stale base ref can make already-shipped work appear new. Fetch before checking.
    const baseRefIsFresh = await freshenBaseRef(
      git, existingPr.base, `pr-create ${options.sessionId ?? head}`,
    );
    const progress = baseRefIsFresh
      ? await git.mergedBaseProgress(existingPr.base)
      : ("fetch-failed" as const);
    // A deleted prior base must not block creation against an explicit or default base.
    if (progress !== "progressed" && progress !== "base-unknown") {
      return await returnExistingPr(
        existingPr.merged ? "merged-not-progressed" : "closed-not-progressed",
        progress,
      );
    }
    if (progress === "progressed") reArmBase = existingPr.base;
    reArmedPastDeadPr = true;
    if (existingPr.merged) {
      supersededMergedPr = {
        number: existingPr.number,
        url: existingPr.url,
        title: existingPr.title,
        baseBranch: existingPr.base,
        ...(existingPr.headSha ? { headSha: existingPr.headSha } : {}),
      };
    }
  }

  // The remote branch can retain old commits after a merged session returns to base.
  if (!foreign) {
    await pushPrBranch(() => (reArmedPastDeadPr ? git.forcePush("origin", head) : git.push("origin", head)));
  }
  dropPendingAutoPush();

  let baseBranch = options.base?.trim() || reArmBase;
  if (!baseBranch) {
    baseBranch = await resolvePrBaseBranch(git, await git.listRemoteBranches());
  }

  const title = options.title?.trim() || options.sessionTitle || head;
  if (!title) throw new ServiceError(400, "PR title is required");
  if (title.length > 256) throw new ServiceError(400, "PR title too long (max 256 characters)");

  let body = options.body?.trim() ?? "";
  if (!body && options.fill) {
    await freshenBaseRef(git, baseBranch, `pr-create ${options.sessionId ?? head}`);
    body = await basicPrDescription(git, baseBranch, 10);
  }

  const result = await githubAuthManager.createPullRequest({
    owner: resolved.owner,
    repo: resolved.repo,
    title,
    body,
    head,
    base: baseBranch,
    draft: options.draft ?? false,
  });

  if (!result.success || !result.url || !result.number) {
    throw new ServiceError(500, result.message ?? "Failed to create pull request");
  }

  const labelWarning = await applyPrLabels(
    githubAuthManager, resolved.owner, resolved.repo, result.number, options.labels,
  );

  const stats = await git.diffStatVsBranch(baseBranch);
  return {
    number: result.number,
    url: result.url,
    title,
    baseBranch,
    headBranch: head,
    insertions: stats.insertions,
    deletions: stats.deletions,
    alreadyExisted: false,
    owner: resolved.owner,
    repo: resolved.repo,
    labelWarning,
    ...(supersededMergedPr ? { supersededMergedPr } : {}),
  };
}

/** Label removals win when a label appears in both lists, matching gh. */
export async function editPullRequest(
  git: GitManager,
  githubAuthManager: GitHubAuthManager,
  options: {
    number?: number;
    title?: string;
    body?: string;
    addLabels?: string[];
    removeLabels?: string[];
    remoteUrl?: string;
  },
): Promise<{ number: number; url: string; labelWarning?: string }> {
  const resolved = await resolveSessionPr(git, githubAuthManager, options.remoteUrl);

  let prNumber = options.number;
  if (typeof prNumber !== "number") {
    if (!resolved.pr) throw new ServiceError(404, "No open PR for the current branch");
    prNumber = resolved.pr.number;
  }

  const addLabels = (options.addLabels ?? []).map((l) => l.trim()).filter(Boolean);
  const removeLabels = (options.removeLabels ?? []).map((l) => l.trim()).filter(Boolean);
  const hasTitleOrBody = typeof options.title === "string" || typeof options.body === "string";
  if (!hasTitleOrBody && addLabels.length === 0 && removeLabels.length === 0) {
    throw new ServiceError(400, "Provide a title, body, or label to update");
  }

  let url: string;
  let number: number;
  if (hasTitleOrBody) {
    const update = await githubAuthManager.updatePullRequest(
      resolved.owner, resolved.repo, prNumber,
      { title: options.title, body: options.body },
    );
    if (!update.success || !update.url || !update.number) {
      throw new ServiceError(500, update.message ?? "Failed to update PR");
    }
    url = update.url;
    number = update.number;
  } else {
    url = resolved.pr?.number === prNumber
      ? resolved.pr.url
      : `https://github.com/${resolved.owner}/${resolved.repo}/pull/${prNumber}`;
    number = prNumber;
  }

  const warnings: string[] = [];
  const addWarning = await applyPrLabels(githubAuthManager, resolved.owner, resolved.repo, prNumber, addLabels);
  if (addWarning) warnings.push(addWarning);
  const removeWarning = await removePrLabels(githubAuthManager, resolved.owner, resolved.repo, prNumber, removeLabels);
  if (removeWarning) warnings.push(removeWarning);

  return { number, url, labelWarning: warnings.length > 0 ? warnings.join("\n") : undefined };
}

export async function commentOnPullRequest(
  git: GitManager,
  githubAuthManager: GitHubAuthManager,
  body: string,
  options: { number?: number; remoteUrl?: string; agentPrefix?: string } = {},
): Promise<{ number: number; commentUrl: string }> {
  const given = validateNonEmptyString(body, "Comment body");
  // Not trimmed with a prefix: a prefix that starts with a space, typed by the agent, must still match.
  const text = options.agentPrefix === undefined
    ? given.trim()
    : withAgentCommentPrefix(options.agentPrefix, given);

  const resolved = await resolveSessionPr(git, githubAuthManager, options.remoteUrl, {
    throwOnRefusal: options.number === undefined,
  });
  let prNumber = options.number;
  if (typeof prNumber !== "number") {
    if (!resolved.pr) throw new ServiceError(404, "No open PR for the current branch");
    prNumber = resolved.pr.number;
  }

  const result = await githubAuthManager.addPullRequestComment(
    resolved.owner, resolved.repo, prNumber, text,
  );
  if (!result.success || !result.url) {
    throw new ServiceError(500, result.message ?? "Failed to add comment");
  }
  return { number: prNumber, commentUrl: result.url };
}

export async function addIssueComment(
  git: GitManager,
  githubAuthManager: GitHubAuthManager,
  body: string,
  options: { remoteUrl?: string } = {},
): Promise<{ number: number; commentUrl: string }> {
  return commentOnPullRequest(git, githubAuthManager, body, { remoteUrl: options.remoteUrl });
}

export async function markPrReady(
  git: GitManager,
  githubAuthManager: GitHubAuthManager,
  options: { number?: number; remoteUrl?: string } = {},
): Promise<{ number: number; message: string }> {
  const resolved = await resolveSessionPr(git, githubAuthManager, options.remoteUrl);
  let prNumber = options.number;
  if (typeof prNumber !== "number") {
    if (!resolved.pr) throw new ServiceError(404, "No open PR for the current branch");
    prNumber = resolved.pr.number;
  }
  const result = await githubAuthManager.markPullRequestReady(resolved.owner, resolved.repo, prNumber);
  if (!result.success) throw new ServiceError(500, result.message);
  return { number: prNumber, message: result.message };
}

export async function markPrDraft(
  git: GitManager,
  githubAuthManager: GitHubAuthManager,
  options: { number: number; remoteUrl?: string },
): Promise<{ number: number; message: string }> {
  const remote = await requireGitHubRemote(git, githubAuthManager, options.remoteUrl);
  const result = await githubAuthManager.convertPullRequestToDraft(remote.owner, remote.repo, options.number);
  if (!result.success) throw new ServiceError(500, result.message);
  return { number: options.number, message: result.message };
}

export async function closePullRequest(
  git: GitManager,
  githubAuthManager: GitHubAuthManager,
  options: { number?: number; remoteUrl?: string } = {},
): Promise<{ number: number; url: string }> {
  const resolved = await resolveSessionPr(git, githubAuthManager, options.remoteUrl);
  let prNumber = options.number;
  if (typeof prNumber !== "number") {
    if (!resolved.pr) throw new ServiceError(404, "No open PR for the current branch");
    prNumber = resolved.pr.number;
  }
  const result = await githubAuthManager.updatePullRequest(
    resolved.owner, resolved.repo, prNumber, { state: "closed" },
  );
  if (!result.success || !result.url || !result.number) {
    throw new ServiceError(500, result.message ?? "Failed to close PR");
  }
  return { number: result.number, url: result.url };
}

export async function reopenPullRequest(
  git: GitManager,
  githubAuthManager: GitHubAuthManager,
  options: { number?: number; remoteUrl?: string } = {},
): Promise<{ number: number; url: string }> {
  if (typeof options.number !== "number") {
    throw new ServiceError(400, "PR number is required to reopen");
  }
  const remote = await requireGitHubRemote(git, githubAuthManager, options.remoteUrl);
  const result = await githubAuthManager.updatePullRequest(
    remote.owner, remote.repo, options.number, { state: "open" },
  );
  if (!result.success || !result.url || !result.number) {
    throw new ServiceError(500, result.message ?? "Failed to reopen PR");
  }
  return { number: result.number, url: result.url };
}

export type PullRequestView =
  & PullRequestDetail
  & Partial<PrConversation>
  & { conversationError?: string };

export async function viewPullRequest(
  git: GitManager,
  githubAuthManager: GitHubAuthManager,
  options: { number?: number; remoteUrl?: string; comments?: boolean } = {},
): Promise<PullRequestView | null> {
  const remote = await requireGitHubRemote(git, githubAuthManager, options.remoteUrl);

  let prNumber = options.number;
  if (typeof prNumber !== "number") {
    const head = await git.getCurrentBranch();
    const pr = await findBranchPr(githubAuthManager, remote.owner, remote.repo, head);
    if (!pr) return null;
    prNumber = pr.number;
  }
  // Keep lookup failures distinct from an absent PR.
  const read = await githubAuthManager.viewPullRequestResult(remote.owner, remote.repo, prNumber);
  if (!read.ok) throw new ServiceError(502, `Failed to read PR #${prNumber}: ${read.error}`);
  const pr = read.pr;
  if (!pr || options.comments !== true) return pr;

  // A failed conversation fetch must not look like an empty conversation.
  const conversation = await githubAuthManager.viewPullRequestConversation(
    remote.owner, remote.repo, prNumber,
  );
  if (!conversation.ok) return { ...pr, conversationError: conversation.error };
  return { ...pr, ...conversation.conversation };
}

export async function listPullRequests(
  git: GitManager,
  githubAuthManager: GitHubAuthManager,
  options: { state?: PrListState; limit?: number; remoteUrl?: string } = {},
): Promise<ListedPullRequest[]> {
  const remote = await requireGitHubRemote(git, githubAuthManager, options.remoteUrl);
  const read = await githubAuthManager.listPullRequests(
    remote.owner, remote.repo, options.state ?? "open", options.limit,
  );
  if (!read.ok) throw new ServiceError(502, `Failed to list pull requests: ${read.error}`);
  return read.prs;
}

const RUN_LOG_TAIL_LINES = 200;
const RUN_LOG_MAX_CHARS = 50_000;
const RUN_LOG_MARKER_CHARS = 60;
const RUN_LOG_SEPARATOR = "\n\n";
const RUN_LOG_MIN_BODY_CHARS = 200;
const RUN_LOG_SAVED_LINE_MAX_CHARS = 1_000;

const FAILED_CONCLUSIONS = new Set(["failure", "cancelled", "timed_out", "action_required", "startup_failure"]);

function isDirectWorkflowRef(ref: string): boolean {
  return /^\d+$/.test(ref) || /\.ya?ml$/i.test(ref);
}

function lastLines(lines: string[], n: number): string {
  if (lines.length <= n) return lines.join("\n");
  return `… (the last ${n} of ${lines.length} lines)\n${lines.slice(-n).join("\n")}`;
}

async function resolveWorkflowFile(
  githubAuthManager: GitHubAuthManager,
  owner: string,
  repo: string,
  ref: string,
): Promise<string> {
  if (isDirectWorkflowRef(ref)) {
    return ref.includes("/") ? (ref.split("/").pop() ?? ref) : ref;
  }
  const all = await githubAuthManager.listWorkflows(owner, repo);
  const match = all.find(
    (w) => w.name === ref || w.path === ref || w.path.split("/").pop() === ref,
  );
  if (!match) {
    throw new ServiceError(404, `No workflow matching "${ref}" found in ${owner}/${repo}`);
  }
  return String(match.id);
}

export type SaveRunLog = (job: WorkflowJobSummary, text: string) => string;

function savedLogLine(saveLog: SaveRunLog | undefined, job: WorkflowJobSummary, text: string, lineCount: number): string {
  if (!saveLog) return "";
  try {
    const line = `\n(whole log, ${lineCount} lines: ${saveLog(job, text)})`;
    return line.length <= RUN_LOG_SAVED_LINE_MAX_CHARS ? line : "\n(the whole log was saved, but its path is too long to print)";
  } catch (err) {
    return `\n(the whole log could not be saved: ${getErrorMessage(err)})`.slice(0, RUN_LOG_SAVED_LINE_MAX_CHARS);
  }
}

async function collectRunLogs(
  githubAuthManager: GitHubAuthManager,
  owner: string,
  repo: string,
  jobs: WorkflowJobSummary[],
  onlyFailed: boolean,
  saveLog: SaveRunLog | undefined,
): Promise<string> {
  const selected = onlyFailed
    ? jobs.filter((j) => j.conclusion !== null && FAILED_CONCLUSIONS.has(j.conclusion))
    : jobs;
  const parts: string[] = [];
  let total = 0;
  for (const [index, job] of selected.entries()) {
    const title = `===== ${job.name} (${job.conclusion ?? job.status}) =====`;
    const separator = parts.length > 0 ? RUN_LOG_SEPARATOR.length : 0;
    // Room is kept for the marker that names the jobs a later pass leaves out.
    const reserve = index < selected.length - 1 ? RUN_LOG_MARKER_CHARS + RUN_LOG_SEPARATOR.length : 0;
    const roomFor = (header: string) =>
      RUN_LOG_MAX_CHARS - total - separator - header.length - 1 - RUN_LOG_MARKER_CHARS - reserve;
    // Keep the end of a log, where a failure is, and never leave a header without a body.
    if (roomFor(title) - RUN_LOG_SAVED_LINE_MAX_CHARS < RUN_LOG_MIN_BODY_CHARS) {
      parts.push(`… (log output truncated: ${selected.length - index} more job(s) not shown)`);
      break;
    }
    const log = await githubAuthManager.readJobLog(owner, repo, job.databaseId);
    const lines = log.ok ? log.text.replace(/\n+$/, "").split("\n") : [];
    const header = log.ok ? `${title}${savedLogLine(saveLog, job, log.text, lines.length)}` : title;
    const room = roomFor(header);
    let body = log.ok ? lastLines(lines, RUN_LOG_TAIL_LINES) : `(no log: ${log.reason})`;
    if (body.length > room) body = `… (cut to its last ${room} characters)\n${body.slice(body.length - room)}`;
    const chunk = `${header}\n${body}`;
    parts.push(chunk);
    total += separator + chunk.length;
  }
  return parts.join(RUN_LOG_SEPARATOR);
}

export async function listWorkflowRuns(
  git: GitManager,
  githubAuthManager: GitHubAuthManager,
  options: { workflow?: string; branch?: string; status?: string; limit?: number; remoteUrl?: string } = {},
): Promise<WorkflowRunSummary[]> {
  const remote = await requireGitHubRemote(git, githubAuthManager, options.remoteUrl);

  const workflowFile = options.workflow
    ? await resolveWorkflowFile(githubAuthManager, remote.owner, remote.repo, options.workflow)
    : undefined;

  return githubAuthManager.listWorkflowRuns(remote.owner, remote.repo, {
    ...(workflowFile ? { workflowFile } : {}),
    ...(options.branch ? { branch: options.branch } : {}),
    ...(options.status ? { status: options.status } : {}),
    ...(typeof options.limit === "number" ? { limit: options.limit } : {}),
  });
}

export async function viewWorkflowRun(
  git: GitManager,
  githubAuthManager: GitHubAuthManager,
  options: {
    runId?: number; attempt?: number; log?: boolean; logFailed?: boolean; remoteUrl?: string; saveLog?: SaveRunLog;
  } = {},
): Promise<{ run: WorkflowRunSummary; jobs: WorkflowJobSummary[]; logs: string } | null> {
  const remote = await requireGitHubRemote(git, githubAuthManager, options.remoteUrl);

  let runId = options.runId;
  if (typeof runId !== "number") {
    const head = await git.getCurrentBranch();
    let recent = await githubAuthManager.listWorkflowRuns(remote.owner, remote.repo, { branch: head, limit: 1 });
    if (recent.length === 0) {
      recent = await githubAuthManager.listWorkflowRuns(remote.owner, remote.repo, { limit: 1 });
    }
    if (recent.length === 0) return null;
    runId = recent[0].databaseId;
  }

  const run = await githubAuthManager.getWorkflowRun(remote.owner, remote.repo, runId, options.attempt);
  if (!run) return null;
  const jobs = await githubAuthManager.listWorkflowRunJobs(remote.owner, remote.repo, runId, options.attempt);
  const wantLogs = options.log === true || options.logFailed === true;
  const logs = wantLogs
    ? await collectRunLogs(githubAuthManager, remote.owner, remote.repo, jobs, options.logFailed === true, options.saveLog)
    : "";
  return { run, jobs, logs };
}

// Exclude manually dispatched and scheduled runs; retry only CI that pushes can trigger.
const RERUNNABLE_RUN_EVENTS = new Set(["push", "pull_request"]);

/** Require matching branch, commit, and event; each check excludes a different out-of-scope run. */
export async function rerunWorkflowRun(
  git: GitManager,
  githubAuthManager: GitHubAuthManager,
  options: { runId?: number; onlyFailed?: boolean; remoteUrl?: string } = {},
): Promise<{ run: WorkflowRunSummary; onlyFailed: boolean }> {
  const remote = await requireGitHubRemote(git, githubAuthManager, options.remoteUrl);

  // Require an actual branch, with no fallback for detached HEAD.
  const branch = await git.currentBranchOrNull();
  if (!branch) {
    throw new ServiceError(
      409,
      "HEAD is detached (a rebase or cherry-pick may be in progress), so there is no branch to scope the re-run to. " +
        "Finish or abort it, then re-run.",
    );
  }
  const head = await git.getHeadHash();
  if (!head) throw new ServiceError(409, "Could not resolve HEAD, so there is no commit to scope the re-run to.");

  let run: WorkflowRunSummary | null;
  if (typeof options.runId === "number") {
    run = await githubAuthManager.getWorkflowRun(remote.owner, remote.repo, options.runId);
    if (!run) throw new ServiceError(404, `No workflow run ${options.runId} in ${remote.owner}/${remote.repo}`);
  } else {
    const recent = await githubAuthManager.listWorkflowRuns(remote.owner, remote.repo, { branch, limit: 1 });
    if (recent.length === 0) {
      throw new ServiceError(404, `No workflow run found for branch "${branch}" — pass a run id explicitly.`);
    }
    run = recent[0];
  }

  const refusal = rerunRefusal(run, branch, head);
  if (refusal) throw new ServiceError(403, refusal);

  const onlyFailed = options.onlyFailed === true;
  const result = await githubAuthManager.rerunWorkflowRun(remote.owner, remote.repo, run.databaseId, { onlyFailed });
  if (!result.ok) throw new ServiceError(result.status, rerunErrorMessage(result, run, onlyFailed));
  return { run, onlyFailed };
}

function rerunRefusal(run: WorkflowRunSummary, branch: string, head: string): string | null {
  const scope = "gh run rerun only covers CI your own branch's pushes caused";
  if (run.headBranch !== branch) {
    return `Run ${run.databaseId} is on branch "${run.headBranch}", not the branch you are working on ("${branch}"). ` +
      `${scope} — re-running a run on another branch could re-execute a deploy or release workflow. ` +
      `If that is what the user wants, they can re-run it from GitHub.`;
  }
  if (run.headSha !== head) {
    return `Run ${run.databaseId} is for commit ${run.headSha.slice(0, 8)}, but HEAD is ${head.slice(0, 8)}. ` +
      `${scope}, at the commit you are on — GitHub re-runs against the run's original commit, so this would replay ` +
      `an older tree. Push the current branch and let CI run on it instead.`;
  }
  if (!RERUNNABLE_RUN_EVENTS.has(run.event)) {
    return `Run ${run.databaseId} was triggered by "${run.event}", not a push or pull request. ` +
      `${scope} — a run someone started by hand is theirs to re-run.`;
  }
  return null;
}

/** A 403 has several possible causes; preserve GitHub's message without asserting one. */
function rerunErrorMessage(
  result: { status: number; message: string },
  run: WorkflowRunSummary,
  onlyFailed: boolean,
): string {
  const what = onlyFailed ? "re-run the failed jobs in" : "re-run";
  const base = `Could not ${what} run ${run.databaseId} (${run.workflowName}): ${result.message}`;
  if (result.status === 403) {
    return `${base}\n\nCommon causes, most actionable first:\n` +
      `- The connected GitHub token lacks Actions write access. A fine-grained PAT needs the repository's "Actions" permission set to Read and write; a classic token needs \`repo\`. Ask the user to reconnect GitHub or widen the token.\n` +
      `- GitHub refused this particular run: still in progress, more than 30 days old, past its 50-re-run limit, or (with --failed) no failed jobs to re-run. \`gh run view ${run.databaseId}\` shows its state.\n` +
      `- An organization policy or SSO requirement applies to the token.`;
  }
  return base;
}

export async function listWorkflows(
  git: GitManager,
  githubAuthManager: GitHubAuthManager,
  options: { remoteUrl?: string } = {},
): Promise<WorkflowSummary[]> {
  const remote = await requireGitHubRemote(git, githubAuthManager, options.remoteUrl);
  return githubAuthManager.listWorkflows(remote.owner, remote.repo);
}

export async function viewWorkflow(
  git: GitManager,
  githubAuthManager: GitHubAuthManager,
  options: { workflow: string; remoteUrl?: string },
): Promise<{ workflow: WorkflowSummary; runs: WorkflowRunSummary[] } | null> {
  if (!githubAuthManager.authenticated) throw new ServiceError(401, "Not authenticated with GitHub");
  const ref = (options.workflow ?? "").trim();
  if (!ref) throw new ServiceError(400, "A workflow name, filename, or id is required");
  const remote = await resolveGitHubRemote(git, options.remoteUrl);
  if ("error" in remote) throw new ServiceError(400, remote.error);

  const file = await resolveWorkflowFile(githubAuthManager, remote.owner, remote.repo, ref);
  const workflow = await githubAuthManager.getWorkflow(remote.owner, remote.repo, file);
  if (!workflow) return null;
  const runs = await githubAuthManager.listWorkflowRuns(remote.owner, remote.repo, {
    workflowFile: String(workflow.id),
    limit: 10,
  });
  return { workflow, runs };
}

async function generatePrDescriptionFromContext(
  git: GitManager,
  chatHistoryManager: ChatHistoryManager,
  generateText: GenerateText,
  sessionId: string,
  baseBranch: string,
  sessionDir: string,
): Promise<string> {
  try {
    const messages = chatHistoryManager.load(sessionId);
    const firstUserMsg = messages.find((m) => m.role === "user")?.text ?? "";

    const exchanges: string[] = [];
    let charCount = 0;
    for (let i = messages.length - 1; i >= 0 && charCount < 2000; i--) {
      const msg = messages[i];
      if (msg.notice) continue;
      const prefix = msg.role === "user" ? "User" : "Assistant";
      const text = msg.text.slice(0, 500);
      exchanges.unshift(`${prefix}: ${text}`);
      charCount += text.length;
    }

    const commits = await prCommits(git, baseBranch, 20);
    const diff = await git.diffSummary(`${prBaseRef(baseBranch)}...HEAD`);
    const total = (key: "insertions" | "deletions"): number => diff.reduce((sum, f) => sum + f[key], 0);
    const diffStatLine = diff.length > 0 ? `+${total("insertions")} -${total("deletions")}` : "";

    const prompt = [
      "Generate a pull request description for the following changes.",
      "",
      "## What the user asked for",
      `"${firstUserMsg.slice(0, 300)}"`,
      "",
      "## Key conversation exchanges",
      ...exchanges,
      "",
      "## Code changes",
      ...(diff.length > 0
        ? diff.map((f) => `- ${f.file} (+${f.insertions} -${f.deletions})`)
        : ["(no file-level diff available)"]),
      diffStatLine ? `Total: ${diffStatLine}` : "",
      "",
      "## Commit log",
      ...commits.map((c) => `- ${c.subject}`),
      "",
      "Write a concise GitHub PR description in markdown:",
      '1. A "## Summary" section (2-3 sentences explaining why)',
      '2. A "## Changes" section (bullet list of key changes)',
      '3. A "## Test plan" section (how to verify)',
      "Return ONLY the markdown description, no extra commentary.",
    ].join("\n");

    const generated = await generateText(prompt, sessionDir, {
      sessionId,
      purpose: "pr-description",
    });
    if (generated.trim()) return generated;
    console.warn("[pr] Description generation returned nothing; using the generic fallback");
    return await basicPrDescription(git, baseBranch, 5);
  } catch (err) {
    console.warn("[pr] Failed to generate description:", err);
    return await basicPrDescription(git, baseBranch, 5);
  }
}

// No fallback to another branch: a missing base must not put its commits into the description.
const prBaseRef = (baseBranch: string): string => `refs/remotes/origin/${baseBranch}`;

/** Empty when the base branch is not known here. */
function prCommits(git: GitManager, baseBranch: string, max: number): Promise<{ subject: string }[]> {
  return git.commitSubjects(`${prBaseRef(baseBranch)}..HEAD`, max);
}

async function basicPrDescription(git: GitManager, baseBranch: string, maxCommits: number): Promise<string> {
  try {
    const commits = await prCommits(git, baseBranch, maxCommits);
    if (commits.length === 0) return "Changes from ShipIt session.";
    return [
      "## Summary",
      "Changes from ShipIt session.",
      "",
      "## Changes",
      ...commits.map((c) => `- ${c.subject}`),
    ].join("\n");
  } catch {
    return "Changes from ShipIt session.";
  }
}

const GRAPHQL_MERGE_METHOD = {
  merge: "MERGE",
  squash: "SQUASH",
  rebase: "REBASE",
} as const;

function parseRepoFromPrUrl(prUrl: string): { owner: string; repo: string } | null {
  const urlMatch = /github\.com\/([^/]+)\/([^/]+)/.exec(prUrl);
  if (!urlMatch) return null;
  return { owner: urlMatch[1], repo: urlMatch[2] };
}

// Do not restore arming after an awaited call outlives the PR.
// Match the number: the poller can still hold an older, terminal PR.
function prWentTerminalDuringCall(
  prStatusPoller: PrStatusPoller,
  sessionId: string,
  prNumber: number,
): boolean {
  const current = prStatusPoller.getStatus(sessionId);
  if (current?.prNumber !== prNumber) return false;
  return current.prState === "merged" || current.prState === "closed";
}

function branchIsUnsynced(prStatusPoller: PrStatusPoller, sessionId: string): boolean {
  const state = prStatusPoller.getStatus(sessionId)?.branchSync?.state;
  return state === "ahead" || state === "diverged";
}

const autoMergeChanges = new Map<string, Promise<unknown>>();

/** Two overlapping changes could leave GitHub armed while ShipIt shows auto-merge as off. */
function oneAtATimePerSession<A extends [GitHubAuthManager, PrStatusPoller, string, ...unknown[]], R>(
  change: (...args: A) => Promise<R>,
): (...args: A) => Promise<R> {
  return async (...args) => {
    const sessionId = args[2];
    const earlier = autoMergeChanges.get(sessionId);
    const current = (async () => {
      if (earlier) await Promise.allSettled([earlier]);
      return change(...args);
    })();
    autoMergeChanges.set(sessionId, current);
    try {
      return await current;
    } finally {
      if (autoMergeChanges.get(sessionId) === current) autoMergeChanges.delete(sessionId);
    }
  };
}

export const activatePendingAutoMergeForPr = oneAtATimePerSession(applyPendingAutoMerge);
export const toggleAutoMerge = oneAtATimePerSession(applyAutoMergeToggle);
export const updateMergeMethod = oneAtATimePerSession(applyMergeMethod);

async function applyPendingAutoMerge(
  githubAuth: GitHubAuthManager,
  prStatusPoller: PrStatusPoller,
  sessionId: string,
  prUrl: string,
  prNumber: number,
): Promise<void> {
  const autoMergeState = prStatusPoller.getAutoMergeState(sessionId);
  // What GitHub already holds is not a request to arm this PR.
  if (!autoMergeState?.enabled || autoMergeState.followsGitHub) return;

  const resolved = parseRepoFromPrUrl(prUrl);
  if (!resolved) return;

  // `gh pr create --repo` can open one in another repository, while the session's own still waits.
  const own = parseRepoFromPrUrl(prStatusPoller.getStatus(sessionId)?.prUrl ?? "");
  const elsewhere = own && `${own.owner}/${own.repo}`.toLowerCase() !== `${resolved.owner}/${resolved.repo}`.toLowerCase();
  if (autoMergeState.prNumber !== undefined && elsewhere) return;
  if (prStatusPoller.turnOffAutoMergeForOtherPr(sessionId, prNumber)) return;

  // Only the managed loop can wait for work that GitHub cannot see.
  if (prStatusPoller.hasLiveRunner(sessionId) || autoMergeState.unseenWork) {
    prStatusPoller.setAutoMergeManaged(sessionId, true, { prNumber, managedReason: "session-live" });
    return;
  }

  if (branchIsUnsynced(prStatusPoller, sessionId)) {
    prStatusPoller.setAutoMergeManaged(sessionId, true, { prNumber, managedReason: "branch-unsynced" });
    return;
  }

  if (await namesCheckCommand(prStatusPoller.mergeCheck, { ...resolved, number: prNumber })) {
    if (prWentTerminalDuringCall(prStatusPoller, sessionId, prNumber)) return;
    prStatusPoller.setAutoMergeManaged(sessionId, true, { prNumber, managedReason: "merge-check" });
    return;
  }

  const result = await armNativeAutoMerge(
    githubAuth, { ...resolved, number: prNumber }, autoMergeState.mergeMethod,
  );

  if (prWentTerminalDuringCall(prStatusPoller, sessionId, prNumber)) return;

  prStatusPoller.setAutoMergeEnabled(sessionId, true).nativePr = result.nativePr;
  if (!result.success) {
    const branchSettingsUrl = `https://github.com/${resolved.owner}/${resolved.repo}/settings/branches`;
    prStatusPoller.setAutoMergeManaged(sessionId, true, { prNumber, settingsUrl: branchSettingsUrl });
    return;
  }

  prStatusPoller.setAutoMergeManaged(sessionId, false);
}

type NativePr = NonNullable<AutoMergeState["nativePr"]>;

/** `nativePr` is set unless GitHub refused: without an answer, GitHub can hold the auto-merge all the same. */
async function armNativeAutoMerge(
  githubAuth: GitHubAuthManager,
  pr: NativePr,
  mergeMethod: AutoMergeState["mergeMethod"],
): Promise<{ success: boolean; message: string; nativePr?: NativePr }> {
  try {
    const result = await githubAuth.enableAutoMerge(pr.owner, pr.repo, pr.number, GRAPHQL_MERGE_METHOD[mergeMethod]);
    return result.success || result.unanswered ? { ...result, nativePr: pr } : result;
  } catch (err) {
    return { success: false, message: getErrorMessage(err), nativePr: pr };
  }
}

/** The PR on which GitHub can hold an auto-merge. A state without a record, unless managed, means the current PR. */
function nativeAutoMergePr(prStatusPoller: PrStatusPoller, sessionId: string): NativePr | undefined {
  const state = prStatusPoller.getAutoMergeState(sessionId);
  if (state?.nativePr) return state.nativePr;
  const prStatus = state?.managed && !state.unreadGitHub ? undefined : prStatusPoller.getStatus(sessionId);
  const resolved = prStatus && parseRepoFromPrUrl(prStatus.prUrl);
  return resolved ? { ...resolved, number: state?.prNumber ?? prStatus.prNumber } : undefined;
}

/** A method change needs confirmation before re-arming. An explicit Off stays off either way. */
async function disarmNativeAutoMerge(
  githubAuth: GitHubAuthManager,
  prStatusPoller: PrStatusPoller,
  sessionId: string,
  pr: NativePr,
): Promise<void> {
  const result = await githubAuth.disableAutoMerge(pr.owner, pr.repo, pr.number);
  if (!result.success && !prWentTerminalDuringCall(prStatusPoller, sessionId, pr.number)) {
    throw new ServiceError(
      502,
      `Auto-merge is still on for PR #${pr.number}: GitHub did not turn it off (${result.message}). Try again.`,
    );
  }
  delete prStatusPoller.getAutoMergeState(sessionId)?.nativePr;
}

async function applyAutoMergeToggle(
  githubAuth: GitHubAuthManager,
  prStatusPoller: PrStatusPoller,
  sessionId: string,
  enabled: boolean,
  /** The open pull request on the card that the user clicked. */
  shownPr?: number,
): Promise<{
  enabled: boolean;
  mergeMethod: "squash" | "merge" | "rebase";
  managed?: boolean;
  managedReason?: AutoMergeManagedReason;
  reason?: string;
  warning?: string;
} | { error: PrAutoMergeError }> {
  const prStatus = prStatusPoller.getStatus(sessionId);
  const autoMergeState = prStatusPoller.getAutoMergeState(sessionId);
  const mergeMethod = autoMergeState?.mergeMethod ?? "squash";

  if (enabled) {
    if (!githubAuth.authenticated) throw new ServiceError(401, "Not authenticated with GitHub");
    // The card in the browser can be out of date, and the user did not mean another pull request than the one on it.
    if (prStatus && shownPr !== undefined
      && (prStatus.prState === "open" ? shownPr !== prStatus.prNumber : shownPr <= prStatus.prNumber)) {
      throw new ServiceError(409, `Auto-merge is not on: #${shownPr} is no longer this session's open pull request.`);
    }
    // Turned on from the card of a finished pull request, it is for the next one.
    if (prStatus?.prState !== "open") {
      const state = prStatusPoller.setAutoMergeEnabled(sessionId, true);
      return {
        enabled: state.enabled,
        mergeMethod: state.mergeMethod,
        managed: state.managed,
        managedReason: state.managedReason,
      };
    }

    const resolved = parseRepoFromPrUrl(prStatus.prUrl);
    if (!resolved) throw new ServiceError(400, "Cannot parse repository from PR URL");
    const { owner, repo } = resolved;

    const pr = { owner, repo, number: prStatus.prNumber };
    // Without a state no poll has read GitHub yet, so it can still hold an auto-merge from before a restart.
    const unreadPr = autoMergeState ? undefined : pr;
    const { prNumber } = prStatus;
    const takeOver = () => {
      const state = prStatusPoller.setAutoMergeEnabled(sessionId, true);
      state.nativePr ??= unreadPr;
    };
    if (prStatusPoller.hasLiveRunner(sessionId)) {
      takeOver();
      prStatusPoller.setAutoMergeManaged(sessionId, true, { prNumber, managedReason: "session-live" });
      return { enabled: true, mergeMethod, managed: true, managedReason: "session-live" };
    }

    // Hold the merge until the remote branch includes this session's work.
    if (branchIsUnsynced(prStatusPoller, sessionId)) {
      takeOver();
      prStatusPoller.setAutoMergeManaged(sessionId, true, { prNumber, managedReason: "branch-unsynced" });
      return { enabled: true, mergeMethod, managed: true, managedReason: "branch-unsynced" };
    }

    if (await namesCheckCommand(prStatusPoller.mergeCheck, pr)) {
      if (prWentTerminalDuringCall(prStatusPoller, sessionId, prNumber)) return { enabled: false, mergeMethod };
      takeOver();
      prStatusPoller.setAutoMergeManaged(sessionId, true, { prNumber, managedReason: "merge-check" });
      return { enabled: true, mergeMethod, managed: true, managedReason: "merge-check" };
    }

    const result = await armNativeAutoMerge(githubAuth, pr, mergeMethod);

    if (prWentTerminalDuringCall(prStatusPoller, sessionId, prStatus.prNumber)) {
      return { enabled: false, mergeMethod };
    }

    const state = prStatusPoller.setAutoMergeEnabled(sessionId, true);
    state.nativePr = result.nativePr ?? state.nativePr ?? unreadPr;
    if (!result.success) {
      const settingsUrl = `https://github.com/${owner}/${repo}/settings`;

      prStatusPoller.setAutoMergeManaged(sessionId, true, { prNumber, settingsUrl, reason: result.message });
      return {
        enabled: true,
        mergeMethod,
        managed: true,
        managedReason: "native-unavailable",
        reason: result.message,
      };
    }

    prStatusPoller.setAutoMergeManaged(sessionId, false);
    return { enabled: true, mergeMethod };
  }

  if (!autoMergeState && (prStatus?.prState === "merged" || prStatus?.prState === "closed")) {
    return { enabled: false, mergeMethod };
  }
  // Resolve the target before disabling clears managed ownership. Keep it until GitHub confirms.
  const nativePr = nativeAutoMergePr(prStatusPoller, sessionId);
  const state = prStatusPoller.setAutoMergeEnabled(sessionId, false);
  if (nativePr) {
    state.nativePr = nativePr;
    try {
      await disarmNativeAutoMerge(githubAuth, prStatusPoller, sessionId, nativePr);
    } catch (err) {
      if (!prWentTerminalDuringCall(prStatusPoller, sessionId, nativePr.number)) {
        console.warn(`[auto-merge] Could not confirm cancellation for ${sessionId}:`, getErrorMessage(err));
        return {
          enabled: false,
          mergeMethod,
          warning: `Auto-merge is off in ShipIt. GitHub may still merge PR #${nativePr.number}.`,
        };
      }
    }
  }
  return { enabled: false, mergeMethod };
}

async function applyMergeMethod(
  githubAuth: GitHubAuthManager,
  prStatusPoller: PrStatusPoller,
  sessionId: string,
  method: "squash" | "merge" | "rebase",
): Promise<{ mergeMethod: "squash" | "merge" | "rebase" }> {
  const autoMergeState = prStatusPoller.getAutoMergeState(sessionId);
  // The managed loop reads the method at merge time; do not arm a second executor.
  const native = autoMergeState?.enabled && !autoMergeState.managed;
  const pr = native ? nativeAutoMergePr(prStatusPoller, sessionId) : undefined;
  if (!pr) {
    const unreadPr = autoMergeState ? undefined : nativeAutoMergePr(prStatusPoller, sessionId);
    prStatusPoller.setMergeMethod(sessionId, method);
    const state = prStatusPoller.getAutoMergeState(sessionId);
    if (state && unreadPr) state.nativePr = unreadPr;
    return { mergeMethod: method };
  }

  await disarmNativeAutoMerge(githubAuth, prStatusPoller, sessionId, pr);
  if (prWentTerminalDuringCall(prStatusPoller, sessionId, pr.number)) return { mergeMethod: method };
  prStatusPoller.setMergeMethod(sessionId, method);

  // A session that became live must move from native to managed merging.
  if (prStatusPoller.hasLiveRunner(sessionId)) {
    // A poll can have read GitHub as off since the call above.
    prStatusPoller.setAutoMergeEnabled(sessionId, true);
    prStatusPoller.setAutoMergeManaged(sessionId, true, { prNumber: pr.number, managedReason: "session-live" });
    return { mergeMethod: method };
  }

  if (await namesCheckCommand(prStatusPoller.mergeCheck, pr)) {
    if (prWentTerminalDuringCall(prStatusPoller, sessionId, pr.number)) return { mergeMethod: method };
    prStatusPoller.setAutoMergeEnabled(sessionId, true);
    prStatusPoller.setAutoMergeManaged(sessionId, true, { prNumber: pr.number, managedReason: "merge-check" });
    return { mergeMethod: method };
  }

  const result = await armNativeAutoMerge(githubAuth, pr, method);
  if (prWentTerminalDuringCall(prStatusPoller, sessionId, pr.number)) return { mergeMethod: method };
  prStatusPoller.setAutoMergeEnabled(sessionId, true).nativePr = result.nativePr;
  if (!result.success) {
    const settingsUrl = `https://github.com/${pr.owner}/${pr.repo}/settings`;
    prStatusPoller.setAutoMergeManaged(sessionId, true, { prNumber: pr.number, settingsUrl, reason: result.message });
  } else {
    prStatusPoller.setAutoMergeManaged(sessionId, false);
  }
  return { mergeMethod: method };
}

/** Existing workspaces need a credential helper when authentication arrives after creation. */
export async function setGitHubToken(
  githubAuthManager: GitHubAuthManager,
  token: string,
  sessionManager?: SessionManager,
): Promise<{
  status: GitHubStatus;
  repos: { fullName: string; description: string | null; private: boolean; defaultBranch: string; cloneUrl: string }[];
}> {
  const trimmed = typeof token === "string" ? token.trim() : "";
  if (!trimmed) throw new ServiceError(400, "GitHub token cannot be empty");
  const success = await githubAuthManager.setToken(trimmed);
  if (!success) throw new ServiceError(400, "Invalid GitHub token");

  if (sessionManager) {
    for (const s of sessionManager.list()) {
      if (!s.workspaceDir) continue;
      try {
        githubAuthManager.configureGitCredentials(s.workspaceDir);
      } catch (err) {
        console.error(`[github-auth] Failed to configure credentials for session ${s.id}:`, getErrorMessage(err));
      }
    }
  }

  // Through the search service, not a second listing: this seeds the very state
  // the Add Repository dialog renders, so it must not drift from an empty query.
  const repos = await searchGitHubRepos(githubAuthManager, "");
  return { status: githubAuthManager.getStatus(), repos };
}

export function gitHubLogout(
  githubAuthManager: GitHubAuthManager,
): { status: GitHubStatus } {
  githubAuthManager.logout();
  return { status: githubAuthManager.getStatus() };
}
