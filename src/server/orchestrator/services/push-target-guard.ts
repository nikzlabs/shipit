/**
 * Refuses to publish a shared branch. Check the branch the push names, or the one checked out when
 * it names none. A clone's local `main` is frozen at clone time, so publishing it can delete merged
 * work (docs/312-base-branch-push-protection req 7).
 */
export interface PushTargetGit {
  getDefaultBranch(): Promise<string>;
  getRefHash?(ref: string): Promise<string | null>;
}

export interface SharedBranchOptions {
  /**
   * Refuse only a default branch that a remote-tracking ref proves: `getDefaultBranch()` guesses
   * "main" for an empty remote, and an ordinary first push there must be allowed. A force-push
   * keeps the guess, because an unreadable remote is not a cleared one.
   */
  requireVerifiedDefault?: boolean;
}

export function sharedBranchMessage(branch: string, role: PushTargetRefusal["role"]): string {
  return refusal(branch, role).message;
}

export interface PushTargetRefusal {
  branch: string;
  /** The shared branch `branch` was found to be. */
  role: "pr-base" | "repository-default";
  message: string;
}

/**
 * `baseBranch` is the base this push is for, when the caller knows it before
 * pushing. The repository default is checked as well as that base: a session on
 * `main` proposing a PR into `stable` still must not publish `main`.
 */
export async function findSharedBranchRefusal(
  git: PushTargetGit,
  branch: string,
  baseBranch?: string,
  opts: SharedBranchOptions = {},
): Promise<PushTargetRefusal | null> {
  const trimmed = branch.trim();
  if (!trimmed) return null;

  if (trimmed === baseBranch?.trim()) return refusal(trimmed, "pr-base");

  // A default branch ShipIt cannot read is not a cleared one, but it is also
  // no evidence of a shared branch — the caller's own base check stands.
  let repoDefault: string;
  try {
    repoDefault = (await git.getDefaultBranch()).trim();
  } catch {
    return null;
  }
  if (!repoDefault || trimmed !== repoDefault) return null;
  if (opts.requireVerifiedDefault && !(await originHasBranch(git, repoDefault))) return null;
  return refusal(trimmed, "repository-default");
}

/**
 * Whether a FORCE-push of `branch` could replace other people's commits: it is neither the branch
 * recorded for the session nor one that this clone published. The second keeps a branch that was
 * renamed or started by hand.
 */
export async function isForeignBranch(
  git: { remoteBranchMadeElsewhere(branch: string): Promise<boolean> },
  branch: string,
  sessionBranch: string | undefined,
): Promise<boolean> {
  return branch !== sessionBranch && git.remoteBranchMadeElsewhere(branch);
}

// A tracking ref is the proof: it exists only because origin reported that branch.
async function originHasBranch(git: PushTargetGit, branch: string): Promise<boolean> {
  if (!git.getRefHash) return true;
  try {
    return Boolean(await git.getRefHash(`refs/remotes/origin/${branch}`));
  } catch {
    return true;
  }
}

function refusal(branch: string, role: PushTargetRefusal["role"]): PushTargetRefusal {
  const what =
    role === "pr-base"
      ? "the base branch this pull request would target"
      : "this repository's default branch";
  return {
    branch,
    role,
    message:
      `This session's workspace is checked out on '${branch}', which is ${what} — not a branch `
      + "of its own. ShipIt will not push it: a session clone's copy of a shared branch is "
      + "frozen at clone time, so publishing it can silently delete work that was merged since. "
      + "Check the session's own branch back out (or start a new branch from here), then retry.",
  };
}
