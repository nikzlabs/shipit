import fs from "node:fs/promises";
import path from "node:path";
import { safeSimpleGit } from "../../shared/git-hooks-guard.js";
import {
  type GitRemoteCredentialResolver,
  credentialledGit,
  resolveTreeRemoteCredential,
  withPreemptiveAuthFallback,
} from "../../shared/git-remote-credential.js";
import type { SessionManager } from "../sessions.js";
import type { GitManager } from "../../shared/git.js";
import type { SessionInfo } from "../../shared/types.js";
import { graduateSession, type GraduateSessionDeps } from "./graduate-session.js";
import { ServiceError } from "./types.js";
import {
  chownTreeToSessionWorker,
  chownWorkspaceGitToSessionWorker,
  handWorkspaceBackToWorker,
} from "../session-worker-uid.js";
import { allocateAndSealSessionDir } from "../session-uid-allocator.js";
import { linkLfsObjectsIntoClone } from "../git-lfs-store.js";
import { ensureSharedTreeOwnedByShipIt } from "../shared-tree-ownership.js";
import {
  buildLfsUnresolvedAgentNotice,
  materializeLfsWithWarning,
  restoreLfsAfterTreeRewrite,
} from "../git-lfs.js";
import { stripRemoteUrlCredentials } from "../git-utils.js";
import { findSharedBranchRefusal, sharedBranchMessage } from "./push-target-guard.js";
import { resolveGitTreeUid } from "../../shared/git-tree-uid.js";
import { getErrorMessage } from "../../shared/utils.js";

async function readOriginHead(dir: string): Promise<string | null> {
  try {
    const ref = (await safeSimpleGit(dir).raw(["symbolic-ref", "refs/remotes/origin/HEAD"])).trim();
    return ref || null;
  } catch {
    return null;
  }
}

// Prefer the cache: older forks can have their parent's session branch as origin/HEAD.
// Read the raw ref so an absent cache cannot replace a valid parent value with "main".
async function resolveForkOriginHead(parentDir: string, bareCacheDir: string | null): Promise<string | null> {
  if (bareCacheDir) {
    try {
      const head = (await safeSimpleGit(bareCacheDir).raw(["symbolic-ref", "HEAD"])).trim();
      const match = /^refs\/heads\/(.+)$/.exec(head);
      if (match) return `refs/remotes/origin/${match[1]}`;
    } catch {
      // Fall back to the parent when the cache is unavailable.
    }
  }
  return readOriginHead(parentDir);
}

// Local clone sets origin/HEAD from the source's checked-out branch; fetch --prune
// does not correct it. Keep a known default even if its tracking ref is missing.
async function inheritOriginHead(parentDir: string, forkDir: string, bareCacheDir: string | null): Promise<void> {
  const originHead = await resolveForkOriginHead(parentDir, bareCacheDir);
  try {
    await safeSimpleGit(forkDir).raw(
      originHead
        ? ["symbolic-ref", "refs/remotes/origin/HEAD", originHead]
        : ["symbolic-ref", "--delete", "refs/remotes/origin/HEAD"],
    );
  } catch (err) {
    console.warn("[git] fork: could not align origin/HEAD (non-fatal):", String(err));
  }
}

export interface ForkReportSinks {
  warn?: (message: string) => void;
  noticeForAgent?: (sessionId: string, notice: string) => void;
}

/** `warnings` is for the fork's transcript, which the caller writes once the fork's history is in place. */
export function forkReportSinks(deps: {
  sessionManager: Pick<SessionManager, "appendPendingAgentNotice">;
}): ForkReportSinks & { warnings: string[] } {
  const warnings: string[] = [];
  return {
    warnings,
    warn: (message) => {
      console.warn(`[fork] ${message}`);
      warnings.push(message);
    },
    noticeForAgent: (sessionId, notice) => {
      // Preserve any pending branch-movement notice alongside the LFS warning.
      deps.sessionManager.appendPendingAgentNotice(sessionId, notice);
    },
  };
}

/** Give the fork its parent's view of origin, so that no local branch of the parent reads as published. */
async function inheritRemoteRefs(parentDir: string, forkDir: string): Promise<void> {
  const read = async (dir: string): Promise<Map<string, string>> => {
    const out = await safeSimpleGit(dir).raw([
      "for-each-ref", "--format=%(refname) %(objectname)", "refs/remotes/origin",
    ]);
    const refs = out.split("\n").filter(Boolean).map((line) => line.split(" ") as [string, string]);
    return new Map(refs.filter(([name]) => name !== "refs/remotes/origin/HEAD"));
  };
  const known = await read(parentDir);
  const forkGit = safeSimpleGit(forkDir);
  for (const name of (await read(forkDir)).keys()) {
    if (!known.has(name)) await forkGit.raw(["update-ref", "-d", name]);
  }
  for (const [name, sha] of known) await forkGit.raw(["update-ref", name, sha]);
}

export async function forkSession(
  sessionManager: SessionManager,
  getBareCacheDir: (repoUrl: string) => string,
  sessionsRoot: string,
  githubAuthManager: { authenticated: boolean; configureGitCredentials: (dir: string) => void },
  activeSessionId: string,
  activeSessionDir: string,
  branchName: string,
  startPoint: string | undefined,
  title: string | undefined,
  graduationDeps: GraduateSessionDeps,
  resolveRemoteCredential?: GitRemoteCredentialResolver,
  report: ForkReportSinks = {},
): Promise<{ session: SessionInfo }> {
  const trimmed = branchName.trim();
  if (!trimmed) throw new ServiceError(400, "Branch name is required");
  if (/[\s~^:?*[\\]/.test(trimmed) || trimmed.includes("..")) {
    throw new ServiceError(400, "Invalid branch name");
  }

  const activeSession = sessionManager.get(activeSessionId);

  let bareCacheDir: string | null = null;
  try {
    bareCacheDir = activeSession?.remoteUrl ? getBareCacheDir(activeSession.remoteUrl) : null;
  } catch {
    // An unmappable URL leaves the parent as the fallback source.
  }

  // A fork is the one path that takes its branch name from the caller, and the
  // clone has no local copy of the default branch to collide with — so
  // `checkout -b main` would succeed and leave the session aimed at the base
  // (docs/312-base-branch-push-protection req 8). Asked before the clone, so a
  // refusal leaves no workspace behind.
  //
  // Resolved through `resolveForkOriginHead`, not `getDefaultBranch()`: an older
  // parent's own `origin/HEAD` can point at its parent's feature branch, which is
  // the reason `inheritOriginHead` below prefers the bare cache. Reading the
  // weaker source here would let a fork named `main` past a guard that the very
  // next step then corrects.
  if (activeSession?.remoteUrl) {
    const originHead = await resolveForkOriginHead(activeSessionDir, bareCacheDir);
    const defaultBranch = originHead ? /^refs\/remotes\/origin\/(.+)$/.exec(originHead)?.[1] : undefined;
    if (defaultBranch && trimmed === defaultBranch) {
      throw new ServiceError(400, sharedBranchMessage(trimmed, "repository-default"));
    }
  }

  const crypto = await import("node:crypto");
  const newSessionId = crypto.randomUUID();
  const newSessionDir = path.join(sessionsRoot, newSessionId);
  const newWorkspaceDir = path.join(newSessionDir, "workspace");

  // Clone the session, since startPoint may not have reached the bare cache.
  // Give the destination to the same uid used to read the source, and seal it
  // during cloning so other sessions cannot traverse the copied workspace.
  await fs.mkdir(newWorkspaceDir, { recursive: true });
  const cloneUid = resolveGitTreeUid(activeSessionDir);
  if (cloneUid !== null) {
    await fs.chown(newSessionDir, cloneUid.uid, cloneUid.gid);
    await fs.chmod(newSessionDir, 0o700);
    await fs.chown(newWorkspaceDir, cloneUid.uid, cloneUid.gid);
  }
  // The dropped uid cannot hardlink root-owned cache objects; git does not fall
  // back to copying when protected_hardlinks rejects the link.
  await safeSimpleGit(activeSessionDir).raw([
    "clone",
    "--local",
    "--no-hardlinks",
    activeSessionDir,
    newWorkspaceDir,
  ]);

  // Transfer to the fork's identity after cloning but before its git operations.
  // Full chown is safe here because --no-hardlinks made every object private.
  allocateAndSealSessionDir(newSessionDir);
  chownTreeToSessionWorker(newWorkspaceDir);
  // Seed from the shared store after the full chown, which would take its inodes.
  // Never from the parent's store: the parent's session owns and can rewrite those files.
  if (bareCacheDir) {
    ensureSharedTreeOwnedByShipIt(bareCacheDir, "fork LFS seed from bare cache");
    linkLfsObjectsIntoClone(bareCacheDir, newWorkspaceDir);
    chownWorkspaceGitToSessionWorker(newWorkspaceDir);
  }

  const newGit = safeSimpleGit(newWorkspaceDir);
  await newGit.raw(["config", "gc.auto", "0"]);
  if (activeSession?.remoteUrl) {
    await newGit.raw(["remote", "set-url", "origin", stripRemoteUrlCredentials(activeSession.remoteUrl)]);
  }
  if (githubAuthManager.authenticated) {
    githubAuthManager.configureGitCredentials(newWorkspaceDir);
  }
  // Local clone's origin/* reflects the source's local branches, not upstream.
  const warn = report.warn ?? ((message: string) => console.warn(`[fork] ${message}`));
  let refreshed = false;
  if (activeSession?.remoteUrl) {
    try {
      const credential = await resolveTreeRemoteCredential(newWorkspaceDir, "origin", resolveRemoteCredential);
      await withPreemptiveAuthFallback(credential, "fork ref refresh", (cred) => (
        cred ? credentialledGit(newWorkspaceDir, cred) : newGit
      ).raw(["fetch", "origin", "--prune"]));
      refreshed = true;
    } catch (err) {
      warn(
        "ShipIt could not fetch the latest branches for this fork, so its diff may look larger than it is. "
        + `Ask the agent to run \`git fetch origin --prune\`. (${getErrorMessage(err).trim()})`,
      );
    }
  }
  // Correct origin/HEAD even without a remote or after a failed fetch.
  await inheritOriginHead(activeSessionDir, newWorkspaceDir, bareCacheDir);

  const branchArgs = ["checkout", "-b", trimmed];
  if (startPoint) branchArgs.push(startPoint);
  await newGit.raw(branchArgs);
  // After the checkout, whose start point can be one of the refs that this removes.
  if (!refreshed) await inheritRemoteRefs(activeSessionDir, newWorkspaceDir);

  // Orchestrator checkout disables smudge; the pull downloads what the store lacked.
  // Materialize only after the final checkout, using the fork's identity. The fork has
  // no session row yet, so it names its repository for a declared LFS host's secret.
  const lfs = await materializeLfsWithWarning(
    newWorkspaceDir,
    activeSession?.remoteUrl ?? newWorkspaceDir,
    () => { /* reported below, without the repository label */ },
    activeSession?.remoteUrl ? { repoUrl: activeSession.remoteUrl } : undefined,
  );
  if (lfs.warning) warn(lfs.warning);

  const resolvedTitle = title?.trim() || `${activeSession?.title ?? "Session"} (${trimmed})`;
  sessionManager.track(newSessionId, resolvedTitle, newWorkspaceDir);
  sessionManager.setBranch(newSessionId, trimmed);
  if (activeSession?.remoteUrl) {
    sessionManager.setRemoteUrl(newSessionId, activeSession.remoteUrl);
  }

  // The notice needs the session row created by track().
  if (lfs.usesLfs && lfs.status !== "materialized") {
    report.noticeForAgent?.(newSessionId, buildLfsUnresolvedAgentNotice(lfs));
  }

  graduateSession(graduationDeps, {
    sessionId: newSessionId,
    userText: "",
    agentId: activeSession?.agentId ?? "claude",
    explicitTitle: resolvedTitle,
    explicitBranch: trimmed,
    skipBranchRename: true,
  });

  // docs/303 — the fork starts from the parent's card, marked stale: it describes the
  // session the fork came from, and only the fork's own next turn can confirm it.
  if (activeSession?.sessionStatus) {
    sessionManager.setSessionStatus(newSessionId, { ...activeSession.sessionStatus, fresh: false });
  }

  const newSession = sessionManager.get(newSessionId)!;
  console.log("[server] Forked session:", newSessionId, "branch:", trimmed);
  return { session: newSession };
}

/** The source session's checkout, or undefined when it is not on disk. */
function openSourceCheckout(
  createGitManager: (dir: string) => GitManager,
  dir: string | undefined,
): GitManager | undefined {
  if (!dir) return undefined;
  try {
    return createGitManager(dir);
  } catch (err) {
    console.log(`[fork-merge] Source checkout unavailable at ${dir}; merging from origin:`, String(err));
    return undefined;
  }
}

export async function mergeSession(
  sessionManager: SessionManager,
  createGitManager: (dir: string) => GitManager,
  activeSessionDir: string,
  sourceSessionId: string,
  resolveRemoteCredential?: GitRemoteCredentialResolver,
): Promise<{ success: boolean; message: string; conflicts?: string[] }> {
  const trimmedId = sourceSessionId.trim();
  if (!trimmedId) throw new ServiceError(400, "Source session ID is required");

  const sourceSession = sessionManager.get(trimmedId);
  if (!sourceSession) throw new ServiceError(404, "Source session not found");
  if (!sourceSession.branch) throw new ServiceError(400, "Source session has no branch");

  const git = createGitManager(activeSessionDir);
  const sg = safeSimpleGit(activeSessionDir);

  let mergeRef = `origin/${sourceSession.branch}`;
  let fetched = false;

  // The source session's checkout is an OPTIMIZATION here: it lets the merge pick up
  // commits that have not reached the remote. `new GitManager(dir)` throws
  // SYNCHRONOUSLY from simple-git's gitInstanceFactory on an absent directory, and the
  // disk janitor reclaims an idle session's tree routinely (docs/161) — so outside this
  // guard an evicted source turned the whole merge into an HTTP 500, even when
  // `origin/<branch>` held everything the merge needed. Without the checkout, skip the
  // local fallbacks too and merge from origin.
  const sourceDir = sourceSession.workspaceDir;
  const sourceGit = openSourceCheckout(createGitManager, sourceDir);

  if (sourceDir && sourceGit) {
    try {
      // Refusing here costs nothing: the fallback below fetches the same commits
      // straight from the source checkout, so the merge still works without
      // publishing a shared branch (docs/312-base-branch-push-protection req 7).
      if (sourceSession.branch) {
        const shared = await findSharedBranchRefusal(
          sourceGit, sourceSession.branch, undefined, { requireVerifiedDefault: true },
        );
        if (shared) throw new ServiceError(400, shared.message);
      }
      await sourceGit.push("origin", sourceSession.branch);
      const credential = await resolveTreeRemoteCredential(activeSessionDir, "origin", resolveRemoteCredential);
      const originGit = credential ? credentialledGit(activeSessionDir, credential) : sg;
      await originGit.fetch("origin", sourceSession.branch);
      fetched = true;
    } catch {
      // Fall back to fetching the local clone.
    }

    if (!fetched) {
      const remoteName = `merge-source-${trimmedId.slice(0, 8)}`;
      try {
        await sg.addRemote(remoteName, sourceDir);
      } catch {
        // A previous attempt may have left the remote.
      }
      try {
        await sg.fetch(remoteName, sourceSession.branch);
        mergeRef = `${remoteName}/${sourceSession.branch}`;
        fetched = true;
      } catch {
        // Let merge report whether an existing ref is usable.
      }
    }
  } else {
    // No checkout to push from — but a checkout is only ever deleted once its branch
    // is on the remote (`ensureCheckoutDurable`), so origin holds the work. Refresh
    // the tracking ref, which the push branch above would otherwise have done.
    try {
      const credential = await resolveTreeRemoteCredential(activeSessionDir, "origin", resolveRemoteCredential);
      const originGit = credential ? credentialledGit(activeSessionDir, credential) : sg;
      await originGit.fetch("origin", sourceSession.branch);
    } catch {
      // Let merge report whether an existing ref is usable.
    }
  }

  let result: Awaited<ReturnType<typeof git.merge>>;
  try {
    result = await git.merge(mergeRef);
  } finally {
    try {
      const remotes = await sg.getRemotes();
      for (const r of remotes) {
        if (r.name.startsWith("merge-source-")) {
          await sg.removeRemote(r.name);
        }
      }
    } catch { /* ignore cleanup errors */ }
    // Both merge and conflict abort can leave LFS pointers after checkout.
    await restoreLfsAfterTreeRewrite(activeSessionDir, "Merge", (message) =>
      console.warn(`[fork-merge] ${message}`),
    );
    handWorkspaceBackToWorker(activeSessionDir);
  }

  if (result.success) {
    return {
      success: true,
      message: `Merged branch '${sourceSession.branch}' successfully`,
    };
  }
  return {
    success: false,
    message: `Merge conflict on branch '${sourceSession.branch}'`,
    conflicts: result.conflicts,
  };
}
