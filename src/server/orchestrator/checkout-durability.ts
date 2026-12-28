import { lstat } from "node:fs/promises";
import type { GitManager, UnreadableWorkspace, WorkingTreeState } from "../shared/git.js";
import type { SecretFinding } from "../shared/secret-scan.js";
import { getErrorMessage } from "../shared/utils.js";
import type { EvictBlockReason } from "./services/evict-blocked-notice.js";
import { findUnownedPushRefusal } from "./services/push-target-guard.js";

/** The branch a checkout was on, and the commit on GitHub that was seen to hold all of its commits. */
export interface PublishedBranch {
  branch: string;
  sha: string;
}

/**
 * Whether a checkout can be deleted without losing work that exists nowhere else.
 *
 * `durable` means every byte worth keeping is on the remote: the working tree was
 * clean or has just been auto-committed, and the branch tip is an ancestor of (or
 * equal to) its tracking ref. Anything else is a refusal to delete, split the way
 * the disk janitor counts it — `blocked-by-dirty` for work that could not be
 * committed, `blocked-by-push` for commits that could not be sent to origin.
 */
export type CheckoutDurability =
  | { state: "durable"; published?: PublishedBranch }
  | { state: "blocked-by-dirty"; reason: EvictBlockReason }
  | { state: "blocked-by-push"; cause: "detached-head" }
  | { state: "blocked-by-push"; cause: "shared-branch"; message: string }
  | { state: "blocked-by-push"; cause: "push-failed"; message: string };

function describeBlock(r: {
  secretFindings: SecretFinding[];
  conflictedFiles: string[];
  rebaseInProgress: boolean;
  unreadable?: UnreadableWorkspace | null;
}): EvictBlockReason {
  if (r.secretFindings.length > 0) return { kind: "secret", findings: r.secretFindings };
  if (r.conflictedFiles.length > 0 || r.rebaseInProgress) {
    return { kind: "conflict", conflictedFiles: r.conflictedFiles, rebaseInProgress: r.rebaseInProgress };
  }
  if (r.unreadable) return { kind: "unreadable", unreadable: r.unreadable };
  return { kind: "unknown" };
}

/**
 * Classify an already-inspected tree, plus the sequencer state a clean tree can
 * still hide (`rebase-merge`, `MERGE_HEAD`, `CHERRY_PICK_HEAD`, `REVERT_HEAD`).
 * Reads only.
 */
export async function classifyInspectedTree(
  git: GitManager,
  tree: WorkingTreeState,
): Promise<EvictBlockReason | null> {
  const rebaseInProgress = await git.isRebaseInProgress();
  if (
    tree.conflictedFiles.length > 0
    || rebaseInProgress
    || await git.isMergeOrSequencerInProgress()
  ) {
    return { kind: "conflict", conflictedFiles: tree.conflictedFiles, rebaseInProgress };
  }
  if (tree.unreadable) return { kind: "unreadable", unreadable: tree.unreadable };
  return null;
}

/**
 * What inspection alone can find wrong with a checkout. Read-only, because session activation calls
 * it, and opening a session must not commit or push (docs/298-broken-workspace-visibility).
 *
 * `null` does not mean durable: it cannot see secrets or push failures, and it misses an unreadable
 * FILE, which `git status` reports as modified.
 */
export async function inspectCheckoutBlock(git: GitManager): Promise<EvictBlockReason | null> {
  return await classifyInspectedTree(git, await git.inspectWorkingTree());
}

// Use the tracking ref: merged branches may be deleted remotely after a successful push.
async function originTipWith(git: GitManager, branch: string, head: string): Promise<string | null> {
  const remoteTip = await git.getRefHash(`refs/remotes/origin/${branch}`);
  if (!remoteTip) return null;
  return remoteTip === head || await git.isAncestor(head, remoteTip) ? remoteTip : null;
}

// Permission/I/O failures are not absence; a broken .git symlink still needs protection.
export async function pathState(p: string): Promise<"present" | "absent" | "unknown"> {
  try {
    await lstat(p);
    return "present";
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR" ? "absent" : "unknown";
  }
}

async function ensureBranchTipOnOrigin(
  git: GitManager,
  sessionBranch: string | undefined,
): Promise<CheckoutDurability> {
  // Check the actual branch, even on a clean tree: an earlier push may have failed.
  const branch = await git.currentBranchOrNull();
  if (!branch) return { state: "blocked-by-push", cause: "detached-head" };

  const head = await git.getHeadHash();
  if (!head) return { state: "durable" };

  let sha = await originTipWith(git, branch, head);
  if (!sha) {
    // Refusing keeps the checkout, so the commits survive locally instead of going onto a shared
    // branch (docs/312-base-branch-push-protection reqs 7 and 10).
    try {
      const refusal = await findUnownedPushRefusal(git, branch, sessionBranch);
      if (refusal) return { state: "blocked-by-push", cause: "shared-branch", message: refusal };
      await git.push("origin", branch);
    } catch (pushErr) {
      return {
        state: "blocked-by-push",
        cause: "push-failed",
        message: pushErr instanceof Error ? pushErr.message : String(pushErr),
      };
    }
    sha = await originTipWith(git, branch, head);
  }
  // A refused push leaves commits on a branch that need not be checked out any more. If the remote was
  // unreachable then, no tracking ref shows that the branch is shared, so the remote is asked now
  // (docs/312-base-branch-push-protection). A branch that it does not have is an ordinary leftover.
  let ahead = await git.branchesWithLocalCommits();
  try {
    let fetchedNow = false;
    for (const { branch: name, fetched } of ahead) {
      if (fetched || name === branch || !(await git.remoteHasBranch(name))) continue;
      await git.fetchBranch("origin", name);
      fetchedNow = true;
    }
    if (fetchedNow) ahead = await git.branchesWithLocalCommits();
  } catch (err) {
    return {
      state: "blocked-by-push",
      cause: "push-failed",
      message: `could not check the other local branches against the remote: ${getErrorMessage(err)}`,
    };
  }
  const other = ahead.find((b) => b.fetched && b.branch !== branch);
  if (other) {
    return {
      state: "blocked-by-push",
      cause: "shared-branch",
      message: `the local branch \`${other.branch}\` has commits that are not on the remote`,
    };
  }
  return { state: "durable", ...(sha ? { published: { branch, sha } } : {}) };
}

/**
 * Commits what is uncommitted, pushes what is unpushed, and reports whether the checkout is now safe
 * to delete. Clear this before you delete a session's checkout: a second implementation of the rule
 * could drift into data loss. A failed push returns `blocked-by-push`; other git errors can throw,
 * and then the caller must keep the checkout too.
 */
export async function ensureCheckoutDurable(
  git: GitManager,
  commitMessage: string,
  /** The branch recorded for the session. */
  sessionBranch?: string,
): Promise<CheckoutDurability> {
  // A null commit can mean refusal. Recheck work, including paths git cannot read.
  const before = await git.inspectWorkingTree();
  let tree = before;
  if (!before.clean) {
    const { secretFindings, conflictedFiles, rebaseInProgress, unreadable } =
      await git.autoCommit(commitMessage);
    const after = await git.inspectWorkingTree();
    if (!after.clean || after.unreadable || unreadable) {
      return {
        state: "blocked-by-dirty",
        reason: describeBlock({
          secretFindings, conflictedFiles, rebaseInProgress,
          unreadable: unreadable ?? after.unreadable,
        }),
      };
    }
    tree = after;
  } else if (before.unreadable) {
    return {
      state: "blocked-by-dirty",
      reason: { kind: "unreadable", unreadable: before.unreadable },
    };
  }

  // A clean working tree can still have uncommitted merge/rebase state inside .git.
  const residual = await classifyInspectedTree(git, tree);
  if (residual) return { state: "blocked-by-dirty", reason: residual };

  return await ensureBranchTipOnOrigin(git, sessionBranch);
}
