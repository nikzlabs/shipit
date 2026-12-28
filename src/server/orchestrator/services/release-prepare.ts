import path from "node:path";
import { rm } from "node:fs/promises";
import semver from "semver";
import type { GitManager } from "../../shared/git.js";
import { restoreLfsAfterTreeRewrite } from "../git-lfs.js";
import type { GitHubAuthManager } from "../github-auth.js";
import type { ChatHistoryManager } from "../chat-history.js";
import type { SessionRunnerRegistry } from "../session-runner.js";
import type { ReleaseBumpType } from "../../shared/types/release-types.js";
import { ServiceError } from "./types.js";
import { formatPathList, untrackedDirectoryPaths, untrackedOverwritePaths } from "./git.js";
import { agentCreatePr, findBranchPullRequest } from "./github.js";
import { findSharedBranchRefusal } from "./push-target-guard.js";
import {
  pluginSkillCopiesGone,
  presentPluginSkillCopies,
  retryClearingPluginSkills,
} from "./plugin-skill-clearing.js";
import { getErrorMessage } from "../validation.js";
import { workflowPublishesAuthoredNotes } from "../release-autopublish-check.js";
import {
  NOTES_DIR,
  NOTES_DRAFT_FILE,
  readDraftNotes,
  repoPublishesAuthoredNotes,
} from "../release-notes-draft.js";
import {
  computeNextVersion,
  detectAllVersionSources,
  parseSemVer,
  parseVersionFromContent,
  readPackageJsonVersion,
  readCargoTomlVersion,
  readPyprojectVersion,
  readVersionFile,
  rewriteNodeLockfile,
  rewriteVersionInContent,
  writeVersionToSource,
  type DetectedVersionSource,
  type VersionSourceType,
} from "../release-version.js";
import { writeTreeFile } from "../../shared/session-tree.js";

const BUMP_TRAILER = "Shipit-Release-Version";

const BUMP_TYPES: ReadonlySet<string> = new Set(["major", "minor", "patch", "prerelease"]);

interface ReleasePlan {
  currentVersion: string;
  version: string;
  tag: string;
  bumpType: ReleaseBumpType | "explicit";
  versionSource: VersionSourceType;
  versionSourcePath: string;
  prerelease: boolean;
  warning?: string;
}

interface PlanReleaseArgs {
  dir: string;
  bump?: string;
  prerelease?: boolean;
  versionSourcePath?: string;
  mechanism?: string;
  releaseBranch?: string;
}

// The maintenance branch records the released version; callers must fetch origin first.
async function resolveCurrentVersion(
  git: GitManager,
  detected: DetectedVersionSource,
  dir: string,
  mechanism: string | undefined,
  releaseBranch: string | undefined,
): Promise<string> {
  if (mechanism !== "release-branch" || !releaseBranch) return detected.version;
  const relPath = path.relative(dir, detected.path!);
  const raw = await git.showFileAtRef(`origin/${releaseBranch}`, relPath);
  if (!raw) return detected.version;
  return parseVersionFromContent(detected.source, raw) ?? detected.version;
}

function resolveSource(dir: string, versionSourcePath?: string): DetectedVersionSource {
  if (versionSourcePath) {
    const abs = path.isAbsolute(versionSourcePath) ? versionSourcePath : path.join(dir, versionSourcePath);
    const base = path.basename(abs);
    const fileDir = path.dirname(abs);
    let source: VersionSourceType;
    let version: string | null;
    switch (base) {
      case "package.json": source = "package.json"; version = readPackageJsonVersion(fileDir, dir); break;
      case "Cargo.toml": source = "Cargo.toml"; version = readCargoTomlVersion(fileDir, dir); break;
      case "pyproject.toml": source = "pyproject.toml"; version = readPyprojectVersion(fileDir, dir); break;
      case "VERSION": source = "VERSION"; version = readVersionFile(fileDir, dir); break;
      default:
        throw new ServiceError(
          400,
          `Unsupported version-source-path "${versionSourcePath}" — expected a package.json, Cargo.toml, pyproject.toml, or VERSION file.`,
        );
    }
    if (!version) {
      throw new ServiceError(400, `Could not read a version from "${versionSourcePath}".`);
    }
    return { source, path: abs, version };
  }

  const sources = detectAllVersionSources(dir);
  if (sources.length === 0) {
    throw new ServiceError(
      400,
      "No version source found (package.json / Cargo.toml / pyproject.toml / VERSION). " +
        "The release-branch mechanism needs an authoritative version file.",
    );
  }
  if (sources.length > 1) {
    const list = sources.map((s) => s.source).join(", ");
    throw new ServiceError(
      400,
      `Multiple version sources detected (${list}). Pick one with --version-source-path <file> ` +
        "(or set release.version-source-path in shipit.yaml) so the release isn't ambiguous.",
    );
  }
  return sources[0];
}

async function computePlan(
  git: GitManager,
  current: string,
  bump: string | undefined,
  prerelease: boolean,
): Promise<{ version: string; bumpType: ReleaseBumpType | "explicit" }> {
  const explicit = semver.parse(bump);
  // The tag would keep build metadata, and package.json would not.
  if (explicit?.build.length === 0) {
    if (prerelease && explicit.prerelease.length === 0) {
      throw new ServiceError(
        400,
        `${bump} is a final version, and --prerelease tags release candidates only. Pass the candidate ` +
          `(for example ${explicit.version}-rc.1), or drop --prerelease to release ${bump}.`,
      );
    }
    return { version: explicit.version, bumpType: "explicit" };
  }
  if (bump !== undefined && !BUMP_TYPES.has(bump)) {
    throw new ServiceError(
      400,
      `Unknown bump or version "${bump}". Pass patch, minor, major, or a full version such as 1.0.0.`,
    );
  }

  if (prerelease) {
    const nextCore = bump === "major" || bump === "minor" ? bump : "prerelease";
    const candidate = computeNextVersion(current, nextCore);
    if (!candidate) throw new ServiceError(400, `Could not parse the current version "${current}".`);
    const parsed = parseSemVer(candidate)!;
    const core = `${parsed.major}.${parsed.minor}.${parsed.patch}`;
    // A fetch does not bring a candidate's tag, because its commit is on no branch.
    const pattern = `v${core}-rc.*`;
    const existing = [...(await git.listTags(pattern)), ...(await git.listRemoteTags("origin", pattern))];
    let maxN = 0;
    for (const tag of existing) {
      const m = /-rc\.(\d+)$/.exec(tag);
      if (m) maxN = Math.max(maxN, Number(m[1]));
    }
    return { version: `${core}-rc.${maxN + 1}`, bumpType: "prerelease" };
  }

  const bumpType = (bump ?? "patch") as ReleaseBumpType;
  const next = computeNextVersion(current, bumpType);
  if (!next) throw new ServiceError(400, `Could not parse the current version "${current}".`);
  return { version: next, bumpType };
}

export async function planRelease(git: GitManager, args: PlanReleaseArgs): Promise<ReleasePlan> {
  const detected = resolveSource(args.dir, args.versionSourcePath);
  let current = detected.version;
  if (args.mechanism === "release-branch" && args.releaseBranch) {
    await git.fetch("origin");
    current = await resolveCurrentVersion(git, detected, args.dir, args.mechanism, args.releaseBranch);
  }
  const { version, bumpType } = await computePlan(git, current, args.bump, args.prerelease ?? false);
  const prerelease = args.prerelease ?? false;
  return {
    currentVersion: current,
    version,
    tag: `v${version}`,
    bumpType,
    versionSource: detected.source,
    versionSourcePath: detected.path!,
    prerelease,
    ...(await missingDraftWarning(args.dir, `v${version}`, prerelease)),
  };
}

/*
  `plan` is read-only and raises no card (docs/309 req 10), so this warning is
  the only place the orchestrator can tell the agent its draft is missing —
  without it, a forgotten draft is a propose marker that silently does nothing.
*/
async function missingDraftWarning(
  dir: string,
  tag: string,
  prerelease: boolean,
): Promise<{ warning?: string }> {
  if (prerelease) return {};
  if (!(await repoPublishesAuthoredNotes(dir))) return {};
  if (await readDraftNotes(dir)) return {};
  return {
    warning:
      `⚠ ${tag} has no release notes yet. This repo publishes authored notes rather than GitHub's ` +
      `generated per-PR list, so write a compact summary of what ${tag} contains to ` +
      `"${NOTES_DRAFT_FILE}" at the repo root BEFORE proposing the release: the confirmation card ` +
      `does not appear without it, and \`shipit release prepare\` refuses the release. ` +
      `(It is gitignored, so it will not dirty the tree that command checks.)`,
  };
}

interface PrepareReleaseArgs extends PlanReleaseArgs {
  remoteUrl?: string;
  releaseBranch: string;
  pick?: string[];
  from?: string;
  bootstrap?: boolean;
  allowEmpty?: boolean;
  confirm?: boolean;
  /** The `release.version-source` of `shipit.yaml`. */
  versionSource?: string;
  notes?: string;
  sessionId?: string;
  runnerRegistry?: SessionRunnerRegistry;
  cancelAutoPush?: (sessionId: string) => void;
  chatHistory?: ChatHistoryManager;
  /** Notify immediately after checkout, even if later release steps fail. */
  onTreeRewrite?: () => void;
  /**
   * Set only when `dir` is the session's own workspace. Its plugin-skill copies are the ones the
   * worker prepares again, so they are the only ones a refused git step may clear.
   */
  restorePluginSkills?: () => Promise<void>;
}

type PrepareReleaseResult =
  | {
      kind: "pr-opened";
      version: string;
      tag: string;
      bumpType: ReleaseBumpType | "explicit";
      versionSource: VersionSourceType;
      prerelease: false;
      releaseBranch: string;
      prNumber: number;
      prUrl: string;
      alreadyExisted: boolean;
      warning?: string;
    }
  | {
      kind: "prerelease-proposed";
      version: string;
      tag: string;
      versionSource: VersionSourceType;
      prerelease: true;
    }
  | {
      kind: "prerelease-tagged";
      version: string;
      tag: string;
      versionSource: VersionSourceType;
      prerelease: true;
      sha: string;
    };

export async function prepareRelease(
  git: GitManager,
  githubAuth: GitHubAuthManager,
  args: PrepareReleaseArgs,
): Promise<PrepareReleaseResult> {
  if (!githubAuth.authenticated) throw new ServiceError(401, "Not authenticated with GitHub");

  const detected = resolveSource(args.dir, args.versionSourcePath);
  await git.fetch("origin");
  const current = await resolveCurrentVersion(git, detected, args.dir, args.mechanism, args.releaseBranch);
  const { version, bumpType } = await computePlan(git, current, args.bump, args.prerelease ?? false);
  const tag = `v${version}`;

  if (args.prerelease) {
    return preparePrerelease(git, {
      dir: args.dir,
      version,
      tag,
      detected,
      from: args.from,
      confirm: args.confirm ?? false,
      versionInTagOnly: args.versionSource === "tag",
    });
  }

  if (semver.prerelease(version)) {
    throw new ServiceError(
      400,
      `${version} is a prerelease, and a release PR ships final versions only. Pass --prerelease to tag it instead.`,
    );
  }

  const pluginSkills = args.restorePluginSkills ? presentPluginSkillCopies(args.dir) : [];
  try {
    return await prepareFinalRelease(git, githubAuth, args, detected, version, tag, bumpType);
  } finally {
    // Last, so the copies return to the tree the release ends on; awaited, so the agent that
    // ran the command does not continue its turn without them.
    if (pluginSkillCopiesGone(pluginSkills)) await args.restorePluginSkills?.();
  }
}

/**
 * A git step that replaces tracked paths, retried past ShipIt's plugin-skill copies. A refusal
 * that stays is reported with what `leftover` finds, so the message states where the session is.
 */
async function treeStep<T>(
  git: GitManager,
  args: PrepareReleaseArgs,
  step: string,
  leftover: () => Promise<string>,
  gitStep: () => Promise<T>,
): Promise<T> {
  try {
    return await (args.restorePluginSkills ? retryClearingPluginSkills(git, args.dir, gitStep) : gitStep());
  } catch (err) {
    const blocked = untrackedFilesInTheWay(getErrorMessage(err));
    if (!blocked) throw err;
    const notOurs = args.restorePluginSkills
      ? " ShipIt clears its own plugin skill copies out of the way by itself, so these are most likely other files."
      : "";
    throw new ServiceError(
      409,
      `The release could not ${step}: ${blocked}. \`git status\` does not show ignored files, which ` +
        `these usually are.${notOurs} ${await leftover()} List them with ` +
        `\`git status --short --ignored\`, move them out of the workspace or delete them, then run the ` +
        `command again.`,
    );
  }
}

function untrackedFilesInTheWay(gitError: string): string | null {
  const dirs = untrackedDirectoryPaths(gitError);
  if (dirs && dirs.length > 0) {
    return `that replaces ${formatPathList(dirs)} with a file or symlink, and git will not delete the untracked files still inside`;
  }
  const files = untrackedOverwritePaths(gitError);
  if (files && files.length > 0) {
    return `that writes ${formatPathList(files)}, where this workspace has untracked files, and git will not overwrite them`;
  }
  return null;
}

// Git checks every path before a checkout writes one, so the branch read here is the one it started on.
async function afterRefusedCheckout(git: GitManager, branch: string): Promise<string> {
  let current = "";
  try {
    current = await git.getCurrentBranch();
  } catch {
    // The sentence below still holds without the name.
  }
  const where = current ? `the session is still on \`${current}\`` : "the session is on the branch it was on";
  return `Git changed nothing: ${where}, and \`${branch}\` was not checked out.`;
}

// Picks before the refused one were committed; `GitManager.cherryPick` aborts them, which can fail.
async function afterRefusedPick(
  git: GitManager,
  headBranch: string,
  releaseBranch: string,
  startPoint: string,
): Promise<string> {
  const head = await git.getHeadHash();
  const where = head !== null && head === (await git.getRefHash(startPoint))
    ? `Nothing was picked: the session is on \`${headBranch}\`, level with \`${releaseBranch}\`.`
    : `The session is on \`${headBranch}\`, and a part of the pick may still be applied there.`;
  return `${where} \`${headBranch}\` was not pushed, and running the command again rebuilds it.`;
}

async function preparePrerelease(
  git: GitManager,
  opts: {
    dir: string;
    version: string;
    tag: string;
    detected: DetectedVersionSource;
    from?: string;
    confirm: boolean;
    versionInTagOnly: boolean;
  },
): Promise<PrepareReleaseResult> {
  if (!opts.confirm) {
    return {
      kind: "prerelease-proposed",
      version: opts.version,
      tag: opts.tag,
      versionSource: opts.detected.source,
      prerelease: true,
    };
  }

  if (opts.from) await git.fetch("origin");
  const parent = await git.resolveCommit(opts.from ? `origin/${opts.from}` : "HEAD");
  const commit = opts.versionInTagOnly ? parent : await commitCandidateVersion(git, { ...opts, parent });
  const sha = await git.createAndPushTag(opts.tag, `Release ${opts.tag}`, "origin", commit);
  return {
    kind: "prerelease-tagged",
    version: opts.version,
    tag: opts.tag,
    versionSource: opts.detected.source,
    prerelease: true,
    sha,
  };
}

/**
 * The commit a candidate's tag names. The release workflow refuses a tag that differs from the version
 * in its commit, and no branch may carry a candidate's version, so the bump gets a commit of its own.
 */
async function commitCandidateVersion(
  git: GitManager,
  opts: { dir: string; version: string; tag: string; detected: DetectedVersionSource; from?: string; parent: string },
): Promise<string> {
  const { source } = opts.detected;
  if (source === "tag" || !opts.detected.path) return opts.parent;
  const file = path.relative(opts.dir, opts.detected.path);
  const raw = await git.showFileAtRef(opts.parent, file);
  const current = raw === null ? null : parseVersionFromContent(source, raw);
  // Git also answers for a symlink, a directory and an LFS pointer, and none of those is a version.
  const next = raw !== null && current && parseSemVer(current) ? rewriteVersionInContent(source, raw, opts.version) : null;
  if (next === null) {
    throw new ServiceError(
      400,
      `${opts.from ? `The branch "${opts.from}"` : "The session's last commit"} has no version in "${file}", so ` +
        `${opts.tag} cannot carry its own version. Nothing was tagged.`,
    );
  }
  const files = next === raw ? [] : [{ path: file, content: next }];
  if (source === "package.json") {
    const lockFile = path.join(path.dirname(file), "package-lock.json");
    const lockRaw = await git.showFileAtRef(opts.parent, lockFile);
    const lockNext = lockRaw === null ? null : rewriteNodeLockfile(lockRaw, opts.version);
    if (lockNext !== null && lockNext !== lockRaw) files.push({ path: lockFile, content: lockNext });
  }
  return files.length === 0 ? opts.parent : git.commitFilesOnto(opts.parent, files, `Release ${opts.tag}`);
}

async function prepareFinalRelease(
  git: GitManager,
  githubAuth: GitHubAuthManager,
  args: PrepareReleaseArgs,
  detected: DetectedVersionSource,
  version: string,
  tag: string,
  bumpType: ReleaseBumpType | "explicit",
): Promise<PrepareReleaseResult> {
  if ((args.pick?.length ?? 0) > 0 && args.from) {
    throw new ServiceError(400, "Pass either --pick (cherry-pick) or --from (merge), not both.");
  }
  const draftNotes = await readDraftNotes(args.dir);
  if (!(await git.isClean())) {
    throw new ServiceError(409, "The working tree has uncommitted changes — commit or discard them first.");
  }

  const releaseBranch = args.releaseBranch;
  const headBranch = `release/${version}`;
  const remoteBranches = await git.listRemoteBranches();

  // Match the base before resetting the head: PR lookup uses the head branch alone.
  const existing = await findBranchPullRequest(git, githubAuth, headBranch, args.remoteUrl);
  if (existing?.state === "open" && existing.base !== releaseBranch) {
    throw new ServiceError(409, wrongBasePrMessage(headBranch, releaseBranch, existing.number, existing.base, false));
  }

  // Not `remoteBranches`: a single-branch clone does not fetch this branch. After the lookup above,
  // which can repoint origin from the local cache to GitHub.
  const headOnRemote = await git.remoteHasBranch(headBranch);
  if (headOnRemote) await git.fetchBranch("origin", headBranch);

  // Notes are required only when the workflow that this release ships publishes them
  // (docs/309-agent-authored-release-notes req 6, 9). Checked before the checkout, so a refusal leaves
  // the tree alone. A successful run consumes the draft, so a re-run without one keeps the notes on the
  // pushed branch.
  const payloadRef = await resolvePayloadRef(git, args, releaseBranch, remoteBranches);
  const notesBody = draftNotes ?? (await git.showFileAtRef(`origin/${headBranch}`, notesRelPath(tag)));
  if ((await workflowPublishesAuthoredNotes(git, payloadRef)) && !notesBody?.trim()) {
    throw new ServiceError(
      400,
      `This release has no notes, and its release workflow publishes authored notes rather than ` +
        `GitHub's generated per-PR list — so it would fail to publish. Write a compact summary of ` +
        `what ${tag} contains to "${NOTES_DRAFT_FILE}" at the repo root, then re-run. ` +
        `(It is gitignored, so it will not dirty the tree this command checks.)`,
    );
  }

  const startPoint = `origin/${releaseBranch}`;
  if (!remoteBranches.includes(releaseBranch)) {
    if (!args.bootstrap) {
      throw new ServiceError(
        400,
        `The release branch "${releaseBranch}" doesn't exist on the remote. ` +
          "Re-run with --bootstrap to create it from the current base for the first release.",
      );
    }
    const detected = await git.getDefaultBranch();
    const base = remoteBranches.includes(detected) ? detected : null;
    if (!base) throw new ServiceError(400, "Could not resolve the repository's default branch to bootstrap from.");
    // `remoteBranches` lists what this clone fetches, and a single-branch clone does not fetch them all.
    if (await git.remoteHasBranch(releaseBranch)) {
      const ref = safeRefForCommand(releaseBranch);
      throw new ServiceError(
        409,
        `The release branch "${releaseBranch}" already exists on the remote, but this clone has not fetched it. ` +
          `Nothing was changed. Run \`git fetch origin +refs/heads/${ref}:refs/remotes/origin/${ref}\`, then ` +
          "re-run without --bootstrap.",
      );
    }
    await treeStep(git, args, `check out \`${releaseBranch}\``, () => afterRefusedCheckout(git, releaseBranch), () =>
      git.createBranchFrom(releaseBranch, `origin/${base}`),
    );
    args.onTreeRewrite?.();
    await git.push("origin", releaseBranch);
  }

  // Preserve manual commits added to an existing release PR.
  if (headOnRemote) {
    const tipMsg = await git.tipCommitMessage(`refs/remotes/origin/${headBranch}`);
    if (!tipMsg?.includes(`${BUMP_TRAILER}:`)) {
      throw new ServiceError(
        409,
        `The release branch "${headBranch}" carries commits this release flow didn't author ` +
          "(e.g. a hand-resolved conflict on the PR). Refusing to reset it — resolve the PR manually, " +
          "or delete the branch to start over.",
      );
    }
  }

  await treeStep(git, args, `check out \`${headBranch}\``, () => afterRefusedCheckout(git, headBranch), () =>
    git.createBranchFrom(headBranch, startPoint),
  );
  args.onTreeRewrite?.();

  if (args.pick?.length) {
    const picks = args.pick;
    const res = await treeStep(
      git,
      args,
      `cherry-pick onto \`${headBranch}\``,
      () => afterRefusedPick(git, headBranch, releaseBranch, startPoint),
      () => git.cherryPick(picks),
    );
    if (!res.success) {
      throw new ServiceError(
        409,
        `Cherry-pick hit a conflict on ${res.conflictedSha ?? "a commit"} — aborted (nothing committed). ` +
          "Resolve it manually, or pick a different commit.",
      );
    }
  } else if (args.from) {
    // Take the incoming tree exactly, retaining maintenance ancestry for the PR.
    await git.mergeOverride(payloadRef);
  }

  // Orchestrator git disables LFS smudging; recover content after checkout and payload changes.
  await restoreLfsAfterTreeRewrite(args.dir, "Release prepare", (message) =>
    console.warn(`[release-prepare] ${message}`),
  );

  // --from always creates a merge commit, so test its tree rather than its commit count.
  if (!args.bootstrap && !args.allowEmpty) {
    const empty = args.from
      ? (await git.diffStatTwoDot(startPoint)).files === 0
      : (await git.countCommitsAhead(startPoint, "HEAD")) === 0;
    if (empty) {
      throw new ServiceError(
        400,
        `This release would contain no changes — it would ship only the version bump, ` +
          `identical to what's already released on "${releaseBranch}". ` +
          `Pass --from <branch> (e.g. --from main) to bring content into the release, ` +
          `or --allow-empty to cut a bump-only release on purpose.`,
      );
    }
  }

  writeVersionToSource(detected, version, args.dir);
  const relPath = path.relative(args.dir, detected.path!);
  const lockRel = path.join(path.dirname(relPath), "package-lock.json");
  // `git add` refuses a missing or ignored file, so a lockfile counts only when the release tracks it.
  const bumpsLockfile = detected.source === "package.json" && (await git.showFileAtRef("HEAD", lockRel)) !== null;
  const notesRel = notesBody?.trim() ? writeNotesFile(args.dir, tag, notesBody) : null;

  const message = `Release ${tag}\n\n${BUMP_TRAILER}: ${version}`;
  const commitHash = await git.commitPaths(
    [relPath, ...(bumpsLockfile ? [lockRel] : []), ...(notesRel ? [notesRel] : [])],
    message,
  );
  if (!commitHash) {
    throw new ServiceError(500, "Version bump produced no commit (the version may already be set).");
  }

  // Check before publishing, not inside `agentCreatePr` below: by then the
  // force-push has already landed.
  const sharedHead = await findSharedBranchRefusal(git, headBranch, releaseBranch);
  if (sharedHead) throw new ServiceError(409, sharedHead.message);

  await git.forcePush("origin", headBranch);

  const body = buildPrBody(version, tag, releaseBranch, args.notes);
  const pr = await agentCreatePr(git, githubAuth, {
    title: `Release ${tag}`,
    body,
    base: releaseBranch,
    labels: ["release"],
    remoteUrl: args.remoteUrl,
    ...(args.sessionId ? { sessionId: args.sessionId } : {}),
    sessionBranch: headBranch,
    ...(args.runnerRegistry ? { runnerRegistry: args.runnerRegistry } : {}),
    ...(args.cancelAutoPush ? { cancelAutoPush: args.cancelAutoPush } : {}),
    ...(args.chatHistory ? { chatHistory: args.chatHistory } : {}),
  });

  // agentCreatePr can return an old closed PR; only an explicitly open one can publish.
  if (pr.alreadyExisted && pr.alreadyExistedReason !== "open") {
    throw new ServiceError(409, deadReleasePrMessage(headBranch, releaseBranch, pr));
  }

  // The PR may have been retargeted since preflight.
  if (pr.baseBranch !== releaseBranch) {
    throw new ServiceError(409, wrongBasePrMessage(headBranch, releaseBranch, pr.number, pr.baseBranch, true));
  }

  // Last: until the notes are on a pushed branch carrying a live PR, the draft
  // is the only copy, and every path above can still fail.
  if (draftNotes && notesRel) await rm(path.join(args.dir, NOTES_DRAFT_FILE), { force: true });

  const notesWarning =
    notesBody?.trim() && !(await workflowPublishesAuthoredNotes(git, "HEAD"))
      ? `⚠ These release notes will NOT be published: the \`.github/workflows/release.yml\` this release ships ` +
        `does not read \`.release-notes/<tag>.md\`. ` +
        `Bring the notes-aware workflow into the release to publish authored notes.`
      : undefined;

  return {
    kind: "pr-opened",
    ...(notesWarning ? { warning: notesWarning } : {}),
    version,
    tag,
    bumpType,
    versionSource: detected.source,
    prerelease: false,
    releaseBranch,
    prNumber: pr.number,
    prUrl: pr.url,
    alreadyExisted: pr.alreadyExisted,
  };
}

// Valid git refs can contain shell syntax; this value goes into a suggested command.
function safeRefForCommand(value: string): string {
  return /^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(value) ? value : "<branch>";
}

function wrongBasePrMessage(
  headBranch: string,
  releaseBranch: string,
  prNumber: number,
  prBase: string,
  pushed: boolean,
): string {
  const stale = pushed
    ? ` Note the version bump was already pushed to "${headBranch}", so #${prNumber} now carries it and its previous checks are stale.`
    : "";
  return (
    `The branch "${headBranch}" already has an open pull request (#${prNumber}) into "${prBase}", but ` +
    `this release targets "${releaseBranch}". Merging it would publish through the wrong maintenance ` +
    `branch. ShipIt matches an existing pull request by branch name alone and won't retarget one for ` +
    `you — re-run with --release-branch ${safeRefForCommand(prBase)} to continue that pull request, or ` +
    `release a different version, which starts from a fresh branch. (Retargeting #${prNumber} to ` +
    `"${releaseBranch}" on GitHub also works; closing it does not — a closed pull request still ` +
    `blocks the branch.)${stale}`
  );
}

function deadReleasePrMessage(
  headBranch: string,
  releaseBranch: string,
  pr: {
    number: number;
    baseBranch: string;
    alreadyExistedReason?: "open" | "merged-not-progressed" | "closed-not-progressed";
    notProgressedBecause?: "base-not-contained" | "no-new-work" | "base-unknown" | "fetch-failed";
  },
): string {
  const at = `(#${pr.number} into "${pr.baseBranch}")`;
  let state: string;
  switch (pr.alreadyExistedReason) {
    case "closed-not-progressed":
      state = `a closed pull request ${at}, which ShipIt won't reuse for a new release`;
      break;
    case "merged-not-progressed":
      state = `a merged pull request ${at}, which GitHub cannot reopen`;
      break;
    default:
      state = `a pull request ${at} that is not open, which ShipIt won't reuse for a new release`;
  }

  let remedy: string;
  switch (pr.notProgressedBecause) {
    case "base-not-contained":
      remedy =
        `The branch doesn't contain the tip of "${pr.baseBranch}", because this run targets "${releaseBranch}" ` +
        `instead. Re-run with --release-branch ${pr.baseBranch}, or release a different version.`;
      break;
    case "no-new-work":
      remedy =
        `With the version bump applied the branch is identical to "${pr.baseBranch}", so there is nothing to ` +
        `ship. Bring content in with --from <branch>, or release a different version.`;
      break;
    case "base-unknown":
      remedy =
        `"${pr.baseBranch}" is no longer on the remote (deleted or renamed), so ShipIt can't tell whether this ` +
        `branch has moved past it. Release a different version — that starts from a fresh branch.`;
      break;
    case "fetch-failed":
      remedy =
        `ShipIt could not refresh "${pr.baseBranch}" from the remote, so it declined to decide whether this ` +
        `branch has moved past it. This is a connectivity or credentials problem, not a problem with the ` +
        `release — check the GitHub connection and re-run the same version.`;
      break;
    default:
      remedy = "Release a different version — that starts from a fresh branch.";
  }

  return (
    `The branch "${headBranch}" already has ${state}. The version bump was pushed to "${headBranch}" but has ` +
    `no pull request to carry it, so nothing would publish. ${remedy}`
  );
}

function notesRelPath(tag: string): string {
  return path.join(NOTES_DIR, `${tag}.md`);
}

/**
 * The ref whose release workflow is checked before the checkout. Mirrors the branch selection in
 * `prepareFinalRelease`; with `--pick` it is a pick that starts to publish authored notes, or else the maintenance branch.
 */
async function resolvePayloadRef(
  git: GitManager,
  { from, pick }: Pick<PrepareReleaseArgs, "from" | "pick">,
  releaseBranch: string,
  remoteBranches: string[],
): Promise<string> {
  for (const sha of [...(pick ?? [])].reverse()) {
    if (await workflowPublishesAuthoredNotes(git, sha) && !(await workflowPublishesAuthoredNotes(git, `${sha}^`))) return sha;
  }
  if (from) return remoteBranches.includes(from) ? `origin/${from}` : from;
  if (remoteBranches.includes(releaseBranch)) return `origin/${releaseBranch}`;
  return `origin/${await git.getDefaultBranch()}`;
}

function writeNotesFile(dir: string, tag: string, body: string): string {
  const rel = notesRelPath(tag);
  writeTreeFile(dir, rel, `${body.trimEnd()}\n`, 0o644);
  return rel;
}

function buildPrBody(version: string, tag: string, releaseBranch: string, notes?: string): string {
  const lines = [
    "## Summary",
    `Version bump to \`${version}\` for release \`${tag}\`, merging into \`${releaseBranch}\`.`,
    "",
    "Merging this PR triggers CI to tag the merged commit and publish the GitHub Release.",
  ];
  if (notes?.trim()) {
    lines.push("", "## Notes", notes.trim());
  }
  return lines.join("\n");
}
