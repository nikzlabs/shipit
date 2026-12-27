import { type SimpleGit, type LogResult } from "simple-git";
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  blobsWithoutPatch, mayHoldSecret, parseRawChanges, scanCommitMessageForSecrets, scanDiffForSecrets,
  scanNewLinesForSecrets, redactSecretsInText, type SecretFinding,
} from "./secret-scan.js";
import {
  safeSimpleGit,
  gitArgsWithHooksDisabled,
  gitArgsWithProjectHooks,
} from "./git-hooks-guard.js";
import { killProcessTree } from "./kill-child.js";
import {
  type GitRemoteCredential,
  type GitRemoteCredentialResolver,
  credentialledGit,
  resolveTreeRemoteCredential,
  withoutLfsHost,
  withPreemptiveAuthFallback,
} from "./git-remote-credential.js";
import { gitSpawnOverridesForTree, projectHooksAllowed } from "./git-tree-uid.js";
import { readGit, readTextBlobs } from "./git-scan-reads.js";
import { commitFilesOnto } from "./git-commit-files.js";
import { LfsUploadError, pushLfsObjects } from "./git-lfs-push.js";
import { appendTreeFile, readTreeFile, readTreeText, writeTreeFile } from "./session-tree.js";

export interface GitManagerOptions {
  resolveRemoteCredential?: GitRemoteCredentialResolver;
  /** docs/266 E4 — shortened in tests; a hook gets this long before it is killed. */
  commitHookTimeoutMs?: number;
}

const DEFAULT_WORKSPACE_DIR = "/workspace";
const STDERR_TAIL_LIMIT = 8192;
const SCAN_COMMITS_PER_CALL = 500;
const SCAN_FILES_PER_CALL = 20;
// The secret scan parses this output, so the repository's own diff settings must not shape it.
const SCAN_GIT_CONFIG = [
  "core.quotePath=false", "core.bigFileThreshold=512m", "diff.suppressBlankEmpty=false", "log.showRoot=true",
  "log.showSignature=false",
].flatMap((setting) => ["-c", setting]);
const SCAN_DIFF_OPTIONS = [
  "--no-color", "--no-ext-diff", "--no-textconv", "--submodule=short", "--ignore-submodules=none",
  "--src-prefix=a/", "--dst-prefix=b/",
  "--find-renames", "-l1000", "--diff-algorithm=myers", "--indent-heuristic", "--no-relative", "-O/dev/null",
];

// pnpm can relocate its store to the workspace mountpoint despite store-dir config.
// Claude's worktree tools create agent worktrees under .claude/worktrees/, which
// `git add -A` would commit as embedded repositories.
export function ensureWorkspaceGitExcluded(repoDir: string): void {
  ensureGitExcluded(repoDir, [".pnpm-store/", ".claude/worktrees/"]);
}

const EXCLUDE_FILE = path.join(".git", "info", "exclude");

/** Empty when absent. Throws for a file that is refused, which must not be written over. */
function readExcludeFile(repoDir: string): string {
  try {
    return readTreeFile(repoDir, EXCLUDE_FILE).toString("utf-8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw err;
  }
}

/** The content goes to the agent, so a conflicted link must not bring in a file from elsewhere. */
function readConflictedFile(repoDir: string, file: string): string {
  try {
    return readTreeFile(repoDir, file).toString("utf-8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    // A file that both sides renamed or moved is in conflict, but has no copy under its old name.
    if (code !== undefined && !["ENOENT", "ENOTDIR", "EISDIR"].includes(code)) throw err;
    return "";
  }
}

export function ensureGitExcluded(repoDir: string, entries: readonly string[]): boolean {
  const excludePath = path.join(repoDir, EXCLUDE_FILE);
  try {
    const contents = readExcludeFile(repoDir);
    const present = new Set(contents.split("\n").map((line) => line.trim()));
    const missing = entries.filter((entry) => !present.has(entry));
    if (missing.length === 0) return true;
    const sep = contents.length > 0 && !contents.endsWith("\n") ? "\n" : "";
    appendTreeFile(repoDir, EXCLUDE_FILE, `${sep}${missing.join("\n")}\n`);
    return true;
  } catch (err) {
    console.warn(
      `[git] failed to write exclude entries to ${excludePath}:`,
      err instanceof Error ? err.message : String(err),
    );
    return false;
  }
}

// Callers serialize writes. Use exact materialized paths so user files remain visible.
export function ensureGitExcludedBlock(
  repoDir: string,
  blockName: string,
  entries: readonly string[],
): boolean {
  const begin = `# BEGIN ${blockName} (managed by ShipIt — do not edit)`;
  const end = `# END ${blockName}`;
  const excludePath = path.join(repoDir, EXCLUDE_FILE);
  try {
    const contents = readExcludeFile(repoDir);
    const lines = contents.split("\n");
    const from = lines.indexOf(begin);
    // An orphan BEGIN must not swallow user rules: remove only that marker.
    const to = from === -1 ? -1 : lines.indexOf(end, from + 1);
    const kept = from === -1
      ? lines
      : [...lines.slice(0, from), ...lines.slice(to === -1 ? from + 1 : to + 1)];
    const block = entries.length > 0 ? [begin, ...entries, end] : [];
    const next = [...trimTrailingBlanks(kept), ...block].join("\n");
    const normalized = next.endsWith("\n") || next === "" ? next : `${next}\n`;
    if (normalized === contents) return true;
    // Atomic replacement keeps an interrupted write from losing ignore rules.
    writeTreeFile(repoDir, EXCLUDE_FILE, normalized, 0o644);
    return true;
  } catch (err) {
    console.warn(
      `[git] failed to write the ${blockName} exclude block to ${excludePath}:`,
      err instanceof Error ? err.message : String(err),
    );
    return false;
  }
}

function trimTrailingBlanks(lines: readonly string[]): string[] {
  const out = [...lines];
  while (out.length > 0 && out[out.length - 1].trim() === "") out.pop();
  return out;
}

export interface GitCommitInfo {
  hash: string;
  message: string;
  date: string;
  author: string;
  refs: string[];
}

export interface GitRemote {
  name: string;
  url: string;
}

export interface RebaseConflictFile {
  path: string;
  content: string;
}

export type RebaseResult =
  | { status: "clean" }
  | { status: "conflicts"; conflicts: RebaseConflictFile[] };

export interface AutoCommitResult {
  commitHash: string | null;
  conflictedFiles: string[];
  rebaseInProgress: boolean;
  secretFindings: SecretFinding[];
  /** Callers must report omissions separately from a completely blocked commit. */
  unreadable: UnreadableWorkspace | null;
  /** Set when the project's own hook did not pass; the commit landed regardless (req 10). */
  hookFailure: CommitHookFailure | null;
}

export interface CommitHookFailure {
  kind: "failed" | "timeout";
  /** The hook's own output — git prints nothing of its own when a hook refuses. */
  output: string;
  /** Unset: ShipIt committed without hooks. `hooked`: the commit already existed. `none`: refused for a secret. */
  commit?: "hooked" | "none";
}

export type UnreadableWorkspace =
  | { kind: "omitted"; detail: string }
  | { kind: "blocked"; detail: string };

export interface ForcePushOptions {
  /**
   * Lets the branch move strictly backwards. Set it only after verifying that the target is the
   * session's own branch, for a reset onto the base.
   */
  allowRewind?: boolean;
}

/** ShipIt's refusal to publish a commit that holds a likely credential (docs/213). */
export class SecretPushRefusedError extends Error {
  constructor(readonly findings: SecretFinding[]) {
    const where = findings
      .map((f) => `${f.line ? `${f.file}:${f.line}` : f.file} — ${f.description} (${f.redacted})`)
      .join("; ");
    super(
      `Not pushed: a commit that is not on the remote holds a likely secret: ${where}. `
      + "A later commit that removes it is not enough; the commit that adds it must be rewritten.",
    );
    this.name = "SecretPushRefusedError";
  }
}

/**
 * A refspec such as `+main:main` forces without a flag, and `POST /api/sessions/:id/git/push`
 * forwards a caller-supplied branch, so branch pushes check the name here.
 */
export function assertPlainBranchName(branch: string): void {
  const bad =
    !branch?.trim()
    || branch !== branch.trim()
    || branch.startsWith("+")
    || branch.startsWith("-")
    || /[:\s~^?*[\\]/.test(branch)
    || branch.includes("..")
    || branch.endsWith("/")
    || branch.endsWith(".lock");
  if (bad) {
    throw new Error(
      `Refusing to push '${branch}': a push target must be a plain branch name, not a refspec `
      + "or pattern. A refspec would let the push force, retarget, or delete a ref that is not "
      + "this session's branch.",
    );
  }
}

/** What a working tree looks like without changing it. `git status` answers all three. */
export interface WorkingTreeState {
  clean: boolean;
  conflictedFiles: string[];
  unreadable: UnreadableWorkspace | null;
}

// simple-git drops exit codes from errors. git-config.ts pins LC_ALL=C for these.
// Directory omissions exit successfully; their warning is the only failure signal.
const UNREADABLE_DIR_RE = /could not open directory\s+'([^']+)'/;
const UNREADABLE_FILE_RE = /open\("([^"]+)"\): Permission denied/;

/**
 * A hook holds `.git/index.lock` for its whole run and the post-turn lease
 * expires at 120s (`POST_TURN_HOLD_MAX_MS`), so half of it is the bound: long
 * enough for a real formatter, short enough to leave the rest of the sequence
 * its time. Measured: SIGTERM to `git commit` removes the lock, so the
 * hookless retry can take it.
 */
export const COMMIT_HOOK_TIMEOUT_MS = 60_000;
const HOOK_OUTPUT_LIMIT = 4096;

/**
 * Settle on `exit`, not `close`: a hook that backgrounds a child leaves it
 * holding git's stdout, and `close` then waits for a process the timeout can no
 * longer reach (`killProcessTree` collects no descendants once the root has
 * exited). This is the grace for output git wrote just before exiting; `close`
 * almost always arrives first and pre-empts it.
 */
const HOOK_STREAM_FLUSH_MS = 150;

const GIT_EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

type HookedSpawnOutcome =
  | { spawnFailed: true }
  | { code: number | null; output: string; timedOut: boolean };

type HookedCommit =
  | { kind: "skipped" }
  | { kind: "committed"; hash: string }
  | { kind: "failed" | "timeout"; output: string; headMoved: boolean };

export function classifyUnreadableAddFailure(message: string): UnreadableWorkspace | null {
  const blocked = UNREADABLE_FILE_RE.exec(message);
  return blocked ? { kind: "blocked", detail: blocked[1] } : null;
}

export class GitManager {
  private git: SimpleGit;
  private workspaceDir: string;
  // outputHandler captures warnings that simple-git omits from successful results.
  private stderrTail = "";
  private readonly resolveRemoteCredential: GitRemoteCredentialResolver | undefined;
  private readonly commitHookTimeoutMs: number;

  constructor(workspaceDir?: string, options?: GitManagerOptions) {
    this.resolveRemoteCredential = options?.resolveRemoteCredential;
    this.commitHookTimeoutMs = options?.commitHookTimeoutMs ?? COMMIT_HOOK_TIMEOUT_MS;
    this.workspaceDir = workspaceDir ?? DEFAULT_WORKSPACE_DIR;
    this.git = safeSimpleGit(this.workspaceDir).outputHandler(
      (_command, _stdout, stderr) => {
        stderr.on("data", (chunk: Buffer | string) => {
          this.stderrTail = (this.stderrTail + String(chunk)).slice(-STDERR_TAIL_LIMIT);
        });
      },
    );
  }

  private resetStderr(): void {
    this.stderrTail = "";
  }

  get dir(): string {
    return this.workspaceDir;
  }

  private gitWith(credential: GitRemoteCredential | null): SimpleGit {
    return credential ? credentialledGit(this.workspaceDir, credential) : this.git;
  }

  private remoteCredential(remote: string, opts?: { lfsHost?: boolean }): Promise<GitRemoteCredential | null> {
    return resolveTreeRemoteCredential(
      this.workspaceDir,
      remote,
      this.resolveRemoteCredential,
      async () => {
        const remotes = await this.git.getRemotes(true);
        const match = remotes.find((r) => r.name === remote);
        return match?.refs.push || match?.refs.fetch || undefined;
      },
      opts,
    );
  }

  // A stale credential must not break public reads that worked anonymously.
  // Pushes use gitWith directly: an anonymous receive-pack retry cannot succeed.
  private async withRemoteRead<T>(
    remote: string,
    what: string,
    run: (git: SimpleGit) => Promise<T>,
  ): Promise<T> {
    const credential = await this.remoteCredential(remote);
    return withPreemptiveAuthFallback(credential, what, (cred) => run(
      cred ? credentialledGit(this.workspaceDir, cred) : this.git,
    ));
  }

  async getHeadHash(): Promise<string | null> {
    try {
      const hash = await this.git.revparse(["HEAD"]);
      return hash.trim() || null;
    } catch {
      return null;
    }
  }

  async getRefHash(ref: string): Promise<string | null> {
    try {
      const hash = await this.git.revparse(["--verify", ref]);
      return hash.trim() || null;
    } catch {
      return null;
    }
  }

  async init(): Promise<void> {
    const isRepo = await this.git.checkIsRepo();
    if (!isRepo) {
      await this.git.init(["--initial-branch=main"]);
      // Give rollback a base even in an empty workspace.
      await this.git.add(".");
      await this.git.commit("Initial commit", { "--allow-empty": null });
      console.log("[git] Initialized repo");
    }
  }

  async autoCommit(summary: string): Promise<AutoCommitResult> {
    ensureWorkspaceGitExcluded(this.workspaceDir);
    this.resetStderr();
    const status = await this.git.status();
    // Detect before the clean-tree return: inaccessible changes can look clean.
    const omittedMatch = UNREADABLE_DIR_RE.exec(this.stderrTail);
    const omitted: UnreadableWorkspace | null = omittedMatch
      ? { kind: "omitted", detail: omittedMatch[1] }
      : null;
    if (omitted) {
      console.warn(
        `[git] autoCommit could not read ${omitted.detail} — its contents are `
        + "omitted from this commit. The commit itself still lands.",
      );
    }
    // Trust git's conflict state, not marker-shaped text in source or fixtures.
    const rebaseInProgress = await this.isRebaseInProgress();
    const conflictedFiles = [...status.conflicted];

    if (conflictedFiles.length > 0 || rebaseInProgress) {
      console.warn(
        "[git] autoCommit refused — git reports unresolved conflict state:",
        rebaseInProgress ? "rebase in progress;" : "",
        conflictedFiles.length > 0 ? `unmerged paths: ${conflictedFiles.join(", ")}` : "",
      );
      return {
        commitHash: null, conflictedFiles, rebaseInProgress,
        secretFindings: [], unreadable: omitted, hookFailure: null,
      };
    }

    if (status.isClean()) {
      return {
        commitHash: null, conflictedFiles: [], rebaseInProgress: false,
        secretFindings: [], unreadable: omitted, hookFailure: null,
      };
    }

    try {
      await this.git.add("-A");
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const blocked = classifyUnreadableAddFailure(message);
      // Do not label I/O errors or deleted files as permission failures.
      if (!blocked) throw err;
      console.error(
        `[git] autoCommit staged NOTHING — cannot read ${blocked.detail}. `
        + "The whole turn is uncommitted and still in the working tree.",
      );
      return {
        commitHash: null,
        conflictedFiles: [],
        rebaseInProgress: false,
        secretFindings: [],
        unreadable: blocked,
        hookFailure: null,
      };
    }

    // Staging can expose a path that status did not see.
    const stagedOmitted = UNREADABLE_DIR_RE.exec(this.stderrTail);
    const unreadable: UnreadableWorkspace | null = omitted
      ?? (stagedOmitted ? { kind: "omitted", detail: stagedOmitted[1] } : null);

    const { findings: secretFindings } = await this.scanStaged();
    if (secretFindings.length > 0) {
      console.warn(
        "[git] autoCommit refused — likely secret(s) in staged diff:",
        secretFindings.map((f) => `${f.rule} in ${f.file}`).join(", "),
      );
      // Unstage while preserving the work for correction.
      try {
        await this.git.reset(["--mixed"]);
      } catch {
        // An unborn HEAD has nothing to reset to.
      }
      return {
        commitHash: null, conflictedFiles: [], rebaseInProgress: false,
        secretFindings, unreadable, hookFailure: null,
      };
    }

    const message = redactSecretsInText(summary || "Claude turn");
    const hooked = await this.commitWithProjectHooks(message);
    let hookFailure: CommitHookFailure | null = null;
    let hash: string;
    if (hooked.kind === "committed") {
      hash = hooked.hash;
    } else if (hooked.kind === "skipped") {
      hash = (await this.git.commit(message)).commit || "";
    } else {
      hookFailure = this.reportHookFailure(hooked);
      const recovered = await this.recoverFromFailedHook(message, hooked);
      if (recovered.kind === "secrets") {
        return {
          commitHash: null, conflictedFiles: [], rebaseInProgress: false,
          secretFindings: recovered.findings, unreadable, hookFailure: { ...hookFailure, commit: "none" },
        };
      }
      hash = recovered.hash;
    }
    console.log("[git] Committed:", hash, message, "on branch:", status.current ?? "(detached)");
    return {
      commitHash: hash,
      conflictedFiles: [],
      rebaseInProgress: false,
      secretFindings: [],
      unreadable,
      hookFailure,
    };
  }

  /**
   * A failed hook can leave the index and the tree in any state — lint-staged,
   * the commonest `pre-commit` setup there is, stashes and restores both — so
   * its exit code says nothing about what is left to commit. Redo the staging
   * and the secret scan against what git says NOW, rather than trusting either
   * the index the hook was handed or the one it left behind (req 10).
   *
   * Throws when the hook left nothing at all: a `null` commitHash reads as
   * "nothing to commit" to the merge route and the eviction gate, and a hook
   * that stashed the turn's work must not look like a quiet turn (req 15).
   */
  private async recoverFromFailedHook(
    message: string,
    hooked: { kind: "failed" | "timeout"; output: string; headMoved: boolean },
  ): Promise<{ kind: "committed"; hash: string } | { kind: "secrets"; findings: SecretFinding[] }> {
    // A post-commit hook fails after the commit exists; there is nothing to redo.
    if (hooked.headMoved) return { kind: "committed", hash: (await this.getHeadHash()) ?? "" };

    try {
      await this.git.add("-A");
    } catch (err) {
      // Keep the index the hook was handed rather than losing the turn with it.
      console.warn(
        "[git] could not re-stage after a failed hook; committing what is staged:",
        err instanceof Error ? err.message : String(err),
      );
    }
    // The scan upstream ran on a different set of paths: whatever the hook
    // itself wrote has never been scanned, and this commit is auto-pushed.
    const { findings, empty } = await this.scanStaged();
    if (findings.length > 0) {
      console.warn(
        "[git] autoCommit refused — likely secret(s) written by a failing project hook:",
        findings.map((f) => `${f.rule} in ${f.file}`).join(", "),
      );
      try {
        await this.git.reset(["--mixed"]);
      } catch {
        // An unborn HEAD has nothing to reset to.
      }
      return { kind: "secrets", findings };
    }
    if (empty) {
      throw new Error(
        "A project git hook failed and left nothing to commit — the turn's work is in neither "
        + "the working tree nor the index, so no commit was made. A hook that stashes or reverts "
        + `the tree does this. The hook said:\n${redactSecretsInText(hooked.output).trim()}`,
      );
    }
    // The hooks override this path already carries is stricter than --no-verify.
    return { kind: "committed", hash: (await this.git.commit(message)).commit || "" };
  }

  private reportHookFailure(
    hooked: { kind: "failed" | "timeout"; output: string; headMoved: boolean },
  ): CommitHookFailure {
    const consequence = hooked.headMoved
      ? "after the commit was made — the commit is kept."
      : "— committing the turn's work without hooks (docs/266 req 10).";
    console.warn(
      `[git] a project git hook ${hooked.kind === "timeout" ? "did not finish" : "failed"} ${consequence}`,
    );
    return {
      kind: hooked.kind,
      output: redactSecretsInText(hooked.output).trim(),
      ...(hooked.headMoved ? { commit: "hooked" } : {}),
    };
  }

  /**
   * docs/266-orchestrator-git-trust-boundary E4 — run the project's own hooks on
   * ShipIt's auto-commit (req 9), bounded so one can never cost the turn its
   * work (req 10). Returns `skipped` where this git would still run as root:
   * there the hooks override is the security control it has always been, and
   * the caller commits through the ordinary hooks-disabled path.
   */
  private async commitWithProjectHooks(message: string): Promise<HookedCommit> {
    const hookedCommitSpawn = {
      cwd: this.workspaceDir,
      ...gitSpawnOverridesForTree(this.workspaceDir),
    };
    if (!projectHooksAllowed(hookedCommitSpawn)) return { kind: "skipped" };

    const headBefore = await this.getHeadHash();
    const argv = ["commit", "-m", message];
    const commitArgv = gitArgsWithProjectHooks(argv);
    const outcome = await new Promise<HookedSpawnOutcome>((resolve) => {
      const child = spawn("git", commitArgv, hookedCommitSpawn);
      let output = "";
      // Hook output and git's own output share these streams, so nothing here
      // is parsed — the hash comes from asking git afterwards.
      const capture = (chunk: Buffer | string): void => {
        output = (output + String(chunk)).slice(-HOOK_OUTPUT_LIMIT);
      };
      child.stdout?.on("data", capture);
      child.stderr?.on("data", capture);
      // A hook that reads stdin must see EOF rather than wait out the timeout.
      child.stdin?.on("error", () => {});
      child.stdin?.end();

      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        // A hook's own children outlive a pid-only kill and keep running on pid 1.
        killProcessTree(child, "SIGTERM", { label: "git commit (project hooks)" });
      }, this.commitHookTimeoutMs);

      let settled = false;
      let flush: NodeJS.Timeout | undefined;
      const settle = (result: HookedSpawnOutcome): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearTimeout(flush);
        resolve(result);
      };
      child.on("error", (err) => {
        console.warn("[git] could not run the hooked commit:", err.message);
        // Failing to START git is not the project's hook failing. Say nothing
        // about hooks and let the ordinary commit produce its own error.
        settle(timedOut ? { code: null, output, timedOut } : { spawnFailed: true });
      });
      child.on("exit", (code) => {
        flush = setTimeout(() => settle({ code, output, timedOut }), HOOK_STREAM_FLUSH_MS);
      });
      child.on("close", (code) => settle({ code, output, timedOut }));
    });

    if ("spawnFailed" in outcome) return { kind: "skipped" };
    // simple-git commits with core.abbrev=40, so report the full hash it would.
    if (outcome.code === 0) return { kind: "committed", hash: (await this.getHeadHash()) ?? "" };
    // A post-commit hook runs after the commit exists, so a failure here can
    // still have moved HEAD — committing again would read as a lost turn.
    const headAfter = await this.getHeadHash();
    return {
      kind: outcome.timedOut ? "timeout" : "failed",
      output: outcome.output,
      headMoved: headAfter !== headBefore,
    };
  }

  /**
   * Scan every change that `command` shows, and the names of the files. Throws when git cannot read
   * them, because nothing unscanned may be committed or pushed. Git prints no lines for a file that
   * attributes mark as binary, so the content of such a file is read when it is text.
   */
  private async scanChanges(
    command: string[], revisions: string[] = [],
  ): Promise<{ findings: SecretFinding[]; empty: boolean }> {
    const read = (...options: string[]): Promise<string> => readGit(this.workspaceDir, [
      ...SCAN_GIT_CONFIG, ...command, ...SCAN_DIFF_OPTIONS, ...options, ...revisions, "--",
    ]);
    const changes = parseRawChanges(await read("--raw", "-z", "--no-abbrev"));
    const patch = await read("--patch", "--unified=3", "--full-index");
    const findings = scanDiffForSecrets(patch, changes.map(({ path: name }) => name));

    const hidden = new Set(blobsWithoutPatch(patch));
    const unread = changes.flatMap(({ blob, ...change }) => (blob && hidden.has(blob) ? [{ ...change, blob }] : []));
    for (let i = 0; i < unread.length; i += SCAN_FILES_PER_CALL) {
      const batch = unread.slice(i, i + SCAN_FILES_PER_CALL);
      const texts = await readTextBlobs(this.workspaceDir, [...new Set(batch.map(({ blob }) => blob))]);
      for (const { path: name, blob, oldBlobs } of batch) {
        const content = texts.get(blob) ?? "";
        if (!mayHoldSecret(content)) continue;
        const earlier = await readTextBlobs(this.workspaceDir, [...new Set(oldBlobs)]);
        findings.push(...scanNewLinesForSecrets(name, content, [...earlier.values()]));
      }
    }
    return { findings, empty: patch.trim() === "" };
  }

  /** A failed scan unstages where it can, so that a later path-scoped commit does not pick up this work. */
  private async scanStaged(): Promise<{ findings: SecretFinding[]; empty: boolean }> {
    try {
      return await this.scanChanges(["diff", "--cached"]);
    } catch (err) {
      try {
        await this.git.reset(["--mixed"]);
      } catch (unstageErr) {
        console.warn("[git] could not unstage after a failed secret scan:", String(unstageErr));
      }
      throw err;
    }
  }

  /**
   * The likely secrets that publishing `ref` would add to the remote, commit by commit: the
   * history keeps what a later commit removes. A commit that `branch` already holds on the
   * remote under another SHA is skipped, so a rebase of published work is not refused. Messages
   * are compared on their own, because a commit with a published patch can have a new message.
   */
  async scanUnpublishedCommits(
    branch: string | null, remote = "origin", ref = `refs/heads/${branch ?? ""}`,
  ): Promise<SecretFinding[]> {
    const listed = async (...args: string[]): Promise<string[]> =>
      (await readGit(this.workspaceDir, [...SCAN_GIT_CONFIG, "rev-list", ...args, "--"])).split("\n").filter(Boolean);
    const tracking = `refs/remotes/${remote}/${branch ?? ""}`;
    const unpublished = await listed(ref, "--not", `--remotes=${remote}`);
    if (unpublished.length === 0) return [];
    let commits = unpublished;
    const hasTracking = Boolean(branch && await this.getRefHash(tracking));
    if (hasTracking) {
      const notRebased = new Set(await listed("--cherry-pick", "--right-only", `${tracking}...${ref}`));
      commits = commits.filter((sha) => notRebased.has(sha));
    }
    const found: SecretFinding[] = [];
    for (let i = 0; i < commits.length; i += SCAN_COMMITS_PER_CALL) {
      const { findings } = await this.scanChanges(
        ["log", "--no-walk=unsorted", "--format=", "--diff-merges=combined"],
        commits.slice(i, i + SCAN_COMMITS_PER_CALL),
      );
      found.push(...findings);
    }
    let flagged = (await this.commitMessages(unpublished))
      .map(({ sha, message }) => ({ message, findings: scanCommitMessageForSecrets(sha, message) }))
      .filter(({ findings }) => findings.length > 0);
    if (flagged.length > 0 && hasTracking) {
      const onRemote = await this.commitMessages(await listed(tracking, "--not", ref));
      const published = new Set(onRemote.map(({ message }) => message));
      flagged = flagged.filter(({ message }) => !published.has(message));
    }
    return [...found, ...flagged.flatMap(({ findings }) => findings)];
  }

  private async commitMessages(commits: string[]): Promise<{ sha: string; message: string }[]> {
    const messages: { sha: string; message: string }[] = [];
    for (let i = 0; i < commits.length; i += SCAN_COMMITS_PER_CALL) {
      const batch = commits.slice(i, i + SCAN_COMMITS_PER_CALL);
      const out = await this.git.raw([
        "log", "--no-walk=unsorted", "--no-patch", "--encoding=UTF-8", "--format=%x00%H%x00%B%x00", "--no-color", ...batch, "--",
      ]);
      const fields = out.split("\0");
      if (fields.length !== 3 * batch.length + 1 || batch.some((sha, n) => fields[3 * n + 1] !== sha)) {
        throw new Error("Could not read the messages of the unpublished commits.");
      }
      messages.push(...batch.map((sha, n) => ({ sha, message: fields[3 * n + 2] })));
    }
    return messages;
  }

  /**
   * Scan what `branch` holds now and push exactly that commit, so that a commit made in between
   * is not published unscanned. Called last, because a turn can commit during the LFS upload.
   */
  private async pushScannedCommit(
    credential: GitRemoteCredential | null, remote: string, branch: string, args: string[],
  ): Promise<void> {
    const git = this.gitWith(withoutLfsHost(credential));
    const ref = `refs/heads/${branch}`;
    // Unlike rev-parse, this tells a missing branch from a failed read. It also lists branches below the name.
    const listed = await this.git.raw(["for-each-ref", "--format=%(objectname) %(refname)", ref]);
    const sha = listed.split("\n").find((line) => line.endsWith(` ${ref}`))?.split(" ")[0];
    if (!sha) throw new Error(`error: src refspec ${branch} does not match any`);
    const findings = await this.scanUnpublishedCommits(branch, remote, sha);
    if (findings.length > 0) throw new SecretPushRefusedError(findings);
    await git.push(remote, `${sha}:${ref}`, args);
    // --set-upstream does nothing for a commit id.
    try {
      await this.git.raw(["config", `branch.${branch}.remote`, remote]);
      await this.git.raw(["config", `branch.${branch}.merge`, ref]);
    } catch (err) {
      console.warn(`[git] pushed ${branch}, but could not record its upstream:`, String(err));
    }
  }

  async log(maxCount = 50): Promise<GitCommitInfo[]> {
    let result: LogResult;
    try {
      result = await this.git.log({ maxCount });
    } catch {
      return [];
    }

    return result.all.map((entry) => ({
      hash: entry.hash,
      message: entry.message,
      date: entry.date,
      author: entry.author_name,
      refs: entry.refs ? entry.refs.split(", ").map((r) => r.trim()).filter(Boolean) : [],
    }));
  }

  async rollback(commitHash: string): Promise<void> {
    await this.git.reset(["--hard", commitHash]);
    console.log("[git] Rolled back to", commitHash);
  }

  async addRemote(name: string, url: string): Promise<void> {
    const remotes = await this.git.getRemotes(true);
    const existing = remotes.find((r) => r.name === name);
    if (existing) {
      await this.git.remote(["set-url", name, url]);
      console.log("[git] Updated remote", name, "→", url);
    } else {
      await this.git.addRemote(name, url);
      console.log("[git] Added remote", name, "→", url);
    }
  }

  async getRemotes(): Promise<GitRemote[]> {
    const remotes = await this.git.getRemotes(true);
    return remotes.map((r) => ({
      name: r.name,
      url: r.refs.push || r.refs.fetch || "",
    }));
  }

  async getCurrentBranch(): Promise<string> {
    const status = await this.git.status();
    return status.current ?? "main";
  }

  async renameBranch(oldName: string, newName: string): Promise<void> {
    await this.git.branch(["-m", oldName, newName]);
    console.log("[git] Renamed branch:", oldName, "→", newName);
  }

  // Hooks are disabled, so upload LFS objects explicitly before publishing refs.
  // A failed upload stops the ref push; the commits stay local and the next push retries.
  // Same credential as the ref push: LFS authenticates separately.
  private async uploadLfsObjects(
    credential: GitRemoteCredential | null,
    remote: string,
    ref: string,
  ): Promise<void> {
    const outcome = await pushLfsObjects(this.workspaceDir, credential, remote, ref);
    if (outcome.status === "pushed") {
      console.log(`[git] Uploaded Git LFS objects for ${remote}/${ref}`);
    } else if (outcome.status === "failed") {
      const refusal = credential?.lfsHostRefusal;
      throw new LfsUploadError(remote, ref, refusal ? `${refusal} ${outcome.detail}` : outcome.detail);
    }
  }

  async push(remote = "origin", branch?: string): Promise<string> {
    const currentBranch = branch ?? (await this.getCurrentBranch());
    assertPlainBranchName(currentBranch);
    const credential = await this.remoteCredential(remote, { lfsHost: true });
    await this.uploadLfsObjects(credential, remote, currentBranch);
    await this.pushScannedCommit(credential, remote, currentBranch, []);
    const msg = `Pushed to ${remote}/${currentBranch}`;
    console.log("[git]", msg);
    return msg;
  }

  async pull(remote = "origin", branch?: string): Promise<string> {
    const currentBranch = branch ?? (await this.getCurrentBranch());
    await this.withRemoteRead(remote, "pull", (git) => git.pull(remote, currentBranch));
    const msg = `Pulled from ${remote}/${currentBranch}`;
    console.log("[git]", msg);
    return msg;
  }

  async listRemoteBranches(remote = "origin"): Promise<string[]> {
    const result = await this.git.branch(["-r"]);
    return result.all
      .filter((b) => b.startsWith(`${remote}/`))
      .map((b) => b.replace(`${remote}/`, ""));
  }

  // --stat scales its histogram; only --numstat gives exact per-file counts.
  private async numstatSummary(range: string): Promise<{
    insertions: number;
    deletions: number;
    files: { file: string; insertions: number; deletions: number; binary: boolean }[];
  }> {
    // -z prints each name as it is, and the old and the new name of a rename apart.
    const fields = (await this.git.raw(["diff", "--numstat", "-z", range, "--"])).split("\0");
    const files: { file: string; insertions: number; deletions: number; binary: boolean }[] = [];
    for (let i = 0; i < fields.length - 1; i++) {
      const [added, deleted, ...name] = fields[i].split("\t");
      let file = name.join("\t");
      if (file === "") {
        i += 2;
        file = fields[i];
      }
      files.push({
        file, insertions: Number(added) || 0, deletions: Number(deleted) || 0, binary: added === "-",
      });
    }
    return {
      insertions: files.reduce((sum, f) => sum + f.insertions, 0),
      deletions: files.reduce((sum, f) => sum + f.deletions, 0),
      files,
    };
  }

  async diffStatVsBranch(baseBranch: string): Promise<{ insertions: number; deletions: number }> {
    const refs = [
      `origin/${baseBranch}`,
      baseBranch,
      ...(baseBranch !== "master" ? ["origin/master", "master"] : []),
    ];
    for (const ref of refs) {
      try {
        const result = await this.numstatSummary(`${ref}...HEAD`);
        return {
          insertions: result.insertions,
          deletions: result.deletions,
        };
      } catch {
        // Try the next ref.
      }
    }
    return { insertions: 0, deletions: 0 };
  }

  // Compare trees, avoiding the old merge base retained after a squash merge.
  async diffStatTwoDot(ref: string): Promise<{ insertions: number; deletions: number; files: number }> {
    try {
      const result = await this.numstatSummary(`${ref}..HEAD`);
      return { insertions: result.insertions, deletions: result.deletions, files: result.files.length };
    } catch {
      return { insertions: 0, deletions: 0, files: 0 };
    }
  }

  async advancedBeyondMergedBase(baseBranch: string): Promise<boolean> {
    return (await this.mergedBaseProgress(baseBranch)) === "progressed";
  }

  // Callers must freshen origin/<base> first, including narrowed refspecs.
  // A stale fork-point ref can report already-shipped work as new.
  async mergedBaseProgress(
    baseBranch: string,
  ): Promise<"progressed" | "base-not-contained" | "no-new-work" | "base-unknown"> {
    const baseRef = `origin/${baseBranch}`;
    let baseTip: string;
    try {
      baseTip = (await this.git.revparse(["--verify", baseRef])).trim();
    } catch {
      return "base-unknown";
    }
    if (!baseTip) return "base-unknown";

    const mb = await this.mergeBase(baseRef, "HEAD");
    if (!mb || mb !== baseTip) return "base-not-contained";

    const { files } = await this.diffStatTwoDot(baseRef);
    return files > 0 ? "progressed" : "no-new-work";
  }

  // Caller must fetch: this compares local remote-tracking refs only.
  async headIsAtBase(baseBranch: string): Promise<boolean> {
    const baseRef = `origin/${baseBranch}`;
    try {
      const baseTip = (await this.git.revparse(["--verify", baseRef])).trim();
      if (!baseTip) return false;
      const head = (await this.git.revparse(["--verify", "HEAD"])).trim();
      return head !== "" && head === baseTip;
    } catch {
      return false;
    }
  }

  /** Local branches that origin also has, with commits that no branch of origin holds. */
  async publishedBranchesWithLocalCommits(): Promise<string[]> {
    const names = async (root: string): Promise<string[]> =>
      (await this.git.raw(["for-each-ref", "--format=%(refname)", root]))
        .split("\n").filter(Boolean).map((ref) => ref.slice(root.length + 1));
    const onOrigin = new Set(await names("refs/remotes/origin"));
    const ahead: string[] = [];
    for (const branch of await names("refs/heads")) {
      if (!onOrigin.has(branch)) continue;
      const count = await this.git.raw(["rev-list", "--count", `refs/heads/${branch}`, "--not", "--remotes=origin"]);
      if (Number(count.trim()) > 0) ahead.push(branch);
    }
    return ahead;
  }

  async currentBranchOrNull(): Promise<string | null> {
    try {
      const ref = (await this.git.revparse(["--abbrev-ref", "HEAD"])).trim();
      return ref && ref !== "HEAD" ? ref : null;
    } catch {
      return null;
    }
  }

  async isMergeOrSequencerInProgress(): Promise<boolean> {
    try {
      const gitDir = (await this.git.revparse(["--absolute-git-dir"])).trim();
      return (
        fs.existsSync(path.join(gitDir, "MERGE_HEAD")) ||
        fs.existsSync(path.join(gitDir, "CHERRY_PICK_HEAD")) ||
        fs.existsSync(path.join(gitDir, "REVERT_HEAD"))
      );
    } catch {
      return false;
    }
  }

  // Caller owns the clean-tree, expected-HEAD, and sequencer safety checks.
  async resetHardToRemoteBase(baseBranch: string): Promise<{ from: string; to: string }> {
    const baseRef = `origin/${baseBranch}`;
    const from = (await this.git.revparse(["HEAD"])).trim();
    const to = (await this.git.revparse(["--verify", baseRef])).trim();
    if (!to) throw new Error(`Cannot resolve ${baseRef}`);
    await this.git.reset(["--hard", baseRef]);
    console.log(`[git] Reset --hard to ${baseRef} (${from.slice(0, 8)} → ${to.slice(0, 8)})`);
    return { from, to };
  }

  async diffSummary(range: string): Promise<{ file: string; insertions: number; deletions: number; binary: boolean }[]> {
    try {
      const result = await this.numstatSummary(range);
      return result.files;
    } catch {
      return [];
    }
  }

  async mergeBase(ref1: string, ref2: string): Promise<string | null> {
    try {
      const result = await this.git.raw(["merge-base", ref1, ref2]);
      return result.trim() || null;
    } catch {
      return null;
    }
  }

  async getDefaultBranch(): Promise<string> {
    try {
      const head = await this.git.raw(["symbolic-ref", "refs/remotes/origin/HEAD"]);
      const match = /refs\/remotes\/[^/]+\/(.+)/.exec(head.trim());
      if (match) return match[1];
    } catch {
      // Older clones may lack origin/HEAD; probe known branches.
    }
    for (const candidate of ["main", "master"]) {
      try {
        await this.git.revparse(["--verify", `origin/${candidate}`]);
        return candidate;
      } catch {
        // Try the next candidate.
      }
    }
    return "main";
  }

  async resolveBaseBranchRef(baseBranch: string): Promise<string | null> {
    const refs = [
      `origin/${baseBranch}`,
      baseBranch,
      ...(baseBranch !== "master" ? ["origin/master", "master"] : []),
    ];
    for (const ref of refs) {
      try {
        await this.git.revparse(["--verify", ref]);
        return ref;
      } catch {
        // Try the next ref.
      }
    }
    return null;
  }

  async merge(branchName: string): Promise<{ success: boolean; conflicts?: string[] }> {
    try {
      await this.git.merge([branchName]);
      return { success: true };
    } catch (err: unknown) {
      const status = await this.git.status();
      if (status.conflicted.length > 0) {
        await this.git.merge(["--abort"]);
        return { success: false, conflicts: status.conflicted };
      }
      throw err;
    }
  }

  // Release --from takes the incoming tree wholesale but retains HEAD as first
  // parent, so the release remains a descendant of its maintenance branch.
  async mergeOverride(ref: string): Promise<void> {
    const headSha = (await this.git.revparse(["HEAD"])).trim();
    const refSha = (await this.git.revparse([ref])).trim();
    const refTree = (await this.git.revparse([`${ref}^{tree}`])).trim();
    const newCommit = (
      await this.git.raw(["commit-tree", refTree, "-p", headSha, "-p", refSha, "-m", `Merge ${ref} (release override)`])
    ).trim();
    await this.git.reset(["--hard", newCommit]);
    console.log("[git] merge-override (took incoming tree):", ref, "→", newCommit);
  }

  async getFileAtCommit(commitHash: string, filePath: string): Promise<string> {
    try {
      return await this.git.show([`${commitHash}:${filePath}`]);
    } catch {
      return "";
    }
  }

  // simple-git decodes stdout as text; execFile preserves binary blobs.
  async getFileBufferAtCommit(
    commitHash: string,
    filePath: string,
    maxBytes = 16 * 1_048_576,
  ): Promise<Buffer | null> {
    return new Promise((resolve) => {
      execFile(
        "git",
        gitArgsWithHooksDisabled(["show", `${commitHash}:${filePath}`]),
        {
          cwd: this.workspaceDir,
          encoding: "buffer",
          maxBuffer: maxBytes,
          ...gitSpawnOverridesForTree(this.workspaceDir),
        },
        (err, stdout) => {
          if (err || !stdout || stdout.length === 0) resolve(null);
          else resolve(stdout);
        },
      );
    });
  }

  /** What a commit is compared with to show its own changes: the empty tree for a root commit. */
  async firstParentOrEmptyTree(commit: string): Promise<string> {
    const line = await this.git.raw(["rev-list", "--parents", "--max-count=1", "--end-of-options", commit]);
    return line.trim().split(" ")[1] ?? GIT_EMPTY_TREE;
  }

  async diffNameStatus(fromCommit: string, toCommit: string): Promise<{ status: string; path: string; oldPath?: string }[]> {
    try {
      const fields = (await this.git.raw(["diff", "--name-status", "-z", fromCommit, toCommit, "--"])).split("\0");
      const entries: { status: string; path: string; oldPath?: string }[] = [];
      for (let i = 0; i < fields.length - 1;) {
        const status = fields[i++].charAt(0);
        const first = fields[i++];
        if (status === "R") entries.push({ status, path: fields[i++], oldPath: first });
        // A copy is a new file; its source did not change.
        else if (status === "C") entries.push({ status: "A", path: fields[i++] });
        else entries.push({ status, path: first });
      }
      return entries;
    } catch {
      return [];
    }
  }

  async fetch(remote = "origin"): Promise<void> {
    await this.withRemoteRead(remote, "fetch", (git) => git.fetch(remote));
    console.log("[git] Fetched from", remote);
  }

  // Explicit forced refspec updates even narrowed clones and rewritten remote branches.
  async fetchBranch(remote: string, branch: string): Promise<void> {
    await this.withRemoteRead(remote, "fetchBranch", (git) => git.fetch(
      remote, `+refs/heads/${branch}:refs/remotes/${remote}/${branch}`,
    ));
  }

  async aheadBehind(ref: string): Promise<{ ahead: number; behind: number } | null> {
    try {
      const out = await this.git.raw(["rev-list", "--left-right", "--count", `${ref}...HEAD`]);
      const [behind, ahead] = out.trim().split(/\s+/).map((n) => Number.parseInt(n, 10));
      if (!Number.isFinite(ahead) || !Number.isFinite(behind)) return null;
      return { ahead, behind };
    } catch {
      return null;
    }
  }

  // Compare hashes because simple-git does not expose --is-ancestor's exit-code distinction.
  async isAncestor(ancestor: string, descendant: string): Promise<boolean> {
    try {
      const mergeBaseHash = (await this.git.raw(["merge-base", ancestor, descendant])).trim();
      const ancestorHash = (await this.git.revparse([ancestor])).trim();
      return mergeBaseHash === ancestorHash;
    } catch {
      return false;
    }
  }

  async rebase(onto: string): Promise<RebaseResult> {
    try {
      await this.git.rebase([onto]);
      console.log("[git] Rebased onto", onto);
      return { status: "clean" };
    } catch (err: unknown) {
      const status = await this.git.status();
      if (status.conflicted.length > 0) {
        const dir = await this.git.revparse(["--show-toplevel"]);
        const conflicts = status.conflicted.map((file) => ({
          path: file,
          content: readConflictedFile(dir.trim(), file),
        }));
        console.log(
          `[git] Rebase onto ${onto} stopped with ${conflicts.length} conflicted file(s):`,
          status.conflicted.join(", "),
        );
        return { status: "conflicts", conflicts };
      }
      try {
        await this.git.rebase(["--abort"]);
      } catch {
        // The rebase may not have started.
      }
      throw err;
    }
  }

  async rebaseContinue(): Promise<RebaseResult> {
    try {
      await this.git.rebase(["--continue"]);
      console.log("[git] Rebase continued successfully");
      return { status: "clean" };
    } catch (err: unknown) {
      const status = await this.git.status();
      if (status.conflicted.length > 0) {
        const dir = await this.git.revparse(["--show-toplevel"]);
        const conflicts = status.conflicted.map((file) => ({
          path: file,
          content: readConflictedFile(dir.trim(), file),
        }));
        console.log(
          `[git] Rebase continue stopped with ${conflicts.length} conflicted file(s):`,
          status.conflicted.join(", "),
        );
        return { status: "conflicts", conflicts };
      }
      throw err;
    }
  }

  async rebaseAbort(): Promise<void> {
    await this.git.rebase(["--abort"]);
    console.log("[git] Rebase aborted");
  }

  async isClean(): Promise<boolean> {
    const status = await this.git.status();
    return status.isClean();
  }

  // Use before destructive cleanup: isClean() alone can hide unreadable changes.
  async inspectWorkingTree(): Promise<WorkingTreeState> {
    this.resetStderr();
    const status = await this.git.status();
    const match = UNREADABLE_DIR_RE.exec(this.stderrTail);
    return {
      clean: status.isClean(),
      conflictedFiles: [...status.conflicted],
      unreadable: match ? { kind: "omitted", detail: match[1] } : null,
    };
  }

  async uncommittedPaths(): Promise<string[]> {
    const status = await this.git.status();
    const paths = new Set<string>();
    for (const f of status.files) paths.add(f.path);
    for (const r of status.renamed) {
      paths.add(r.from);
      paths.add(r.to);
    }
    return [...paths];
  }

  /** Tracked files at or under each repo-relative path; the paths match literally, never as globs. */
  async trackedFilesUnder(paths: readonly string[]): Promise<string[]> {
    if (paths.length === 0) return [];
    const out = await this.git.raw(["ls-files", "-z", "--", ...paths.map((p) => `:(literal)${p}`)]);
    return out.split("\0").filter(Boolean);
  }

  async isRebaseInProgress(): Promise<boolean> {
    return (await this.rebaseInProgressState()) ?? false;
  }

  // null when git cannot say: a claim that the branch is unchanged must not read that as "no".
  async rebaseInProgressState(): Promise<boolean | null> {
    try {
      const gitDir = (await this.git.revparse(["--absolute-git-dir"])).trim();
      return (
        fs.existsSync(path.join(gitDir, "rebase-merge")) ||
        fs.existsSync(path.join(gitDir, "rebase-apply"))
      );
    } catch {
      return null;
    }
  }

  async remoteBranchSha(remote = "origin", branch?: string): Promise<string | null> {
    const currentBranch = branch ?? (await this.getCurrentBranch());
    try {
      const out = await this.withRemoteRead(
        remote, "remoteBranchSha", (git) => git.listRemote(["--heads", remote, `refs/heads/${currentBranch}`]),
      );
      const line = out
        .split("\n")
        .map((l) => l.trim())
        .find((l) => l.length > 0);
      if (!line) return null;
      const sha = line.split(/\s+/)[0];
      return /^[0-9a-f]{40}$/i.test(sha) ? sha : null;
    } catch {
      return null;
    }
  }

  /**
   * True when the remote has `branch` and this clone did not create it there, so it can hold other
   * people's commits. The tracking reflog of a branch that this clone published starts with a push
   * that created it; a cloned or fetched ref has another first entry, or none. Throws when the
   * remote cannot be read.
   */
  async remoteBranchMadeElsewhere(branch: string, remote = "origin"): Promise<boolean> {
    const gitDir = (await this.git.revparse(["--path-format=absolute", "--git-common-dir"])).trim();
    const firstEntry = readTreeText(gitDir, `logs/refs/remotes/${remote}/${branch}`)?.split("\n", 1)[0] ?? "";
    if (/^0+ [0-9a-f]+ .*\tupdate by push$/.test(firstEntry)) return false;
    const listed = await this.withRemoteRead(remote, "remoteBranchMadeElsewhere", (git) =>
      git.listRemote(["--heads", remote, `refs/heads/${branch}`]));
    return listed.trim() !== "";
  }

  // Lease against the live tip: local tracking refs can outlive deleted branches.
  async forcePush(remote = "origin", branch?: string, opts?: ForcePushOptions): Promise<string> {
    const currentBranch = branch ?? (await this.getCurrentBranch());
    const expected = await this.remoteBranchSha(remote, currentBranch);
    return this.forcePushWithLease(remote, currentBranch, expected, opts);
  }

  /**
   * Refuses a push whose commit is a proper ancestor of the remote tip. Only a stale local ref
   * produces that by accident, and the lease cannot catch it: `forcePush` reads its expected SHA
   * from the live remote (docs/312-base-branch-push-protection).
   */
  private async refuseRewindingForcePush(
    remote: string,
    branch: string,
    expectedRemoteSha: string,
  ): Promise<void> {
    // A tag of the same name would win over a bare branch name.
    const local = await this.getRefHash(`refs/heads/${branch}`);
    if (!local || local === expectedRemoteSha) return;

    // The tip is read with `ls-remote`, which transfers no objects — so on a
    // stale checkout the very commit at risk is the one this repository has
    // never seen, and an ancestry test would quietly answer "unrelated" for the
    // exact case this exists to catch. Fetch it before deciding.
    if (!(await this.hasCommit(expectedRemoteSha))) {
      try {
        await this.fetchBranch(remote, branch);
      } catch {
        // Reported below: an unreadable remote is not a cleared one.
      }
    }
    if (!(await this.hasCommit(expectedRemoteSha))) {
      throw new Error(
        `Refusing to force-push ${remote}/${branch}: its remote tip is `
        + `${expectedRemoteSha.slice(0, 8)}, a commit this checkout does not have and could not `
        + `fetch, so ShipIt cannot tell whether overwriting it would discard work. Fetch the `
        + `branch and retry.`,
      );
    }
    if (!(await this.isAncestor(local, expectedRemoteSha))) return;

    const discarded = await this.countCommitsAhead(branch, expectedRemoteSha);
    throw new Error(
      `Refusing to force-push ${remote}/${branch}: it would move the branch BACKWARDS from `
      + `${expectedRemoteSha.slice(0, 8)} to ${local.slice(0, 8)}, discarding `
      + `${discarded} commit(s) the remote has and this checkout does not — and replacing them `
      + `with nothing. The local ref is stale; fetch and reconcile before publishing it. `
      + `(A rewritten branch is never a strict ancestor of its own old tip, so a deliberate `
      + `rewrite is unaffected by this check.)`,
    );
  }

  private async hasCommit(sha: string): Promise<boolean> {
    try {
      await this.git.raw(["cat-file", "-e", `${sha}^{commit}`]);
      return true;
    } catch {
      return false;
    }
  }

  // Null expects an absent remote branch and uses a plain push, without a lease.
  async forcePushWithLease(
    remote: string,
    branch: string,
    expectedRemoteSha: string | null,
    opts?: ForcePushOptions,
  ): Promise<string> {
    assertPlainBranchName(branch);
    if (expectedRemoteSha && !opts?.allowRewind) {
      await this.refuseRewindingForcePush(remote, branch, expectedRemoteSha);
    }
    const args = expectedRemoteSha
      ? [`--force-with-lease=${branch}:${expectedRemoteSha}`]
      : [];
    const credential = await this.remoteCredential(remote, { lfsHost: true });
    await this.uploadLfsObjects(credential, remote, branch);
    await this.pushScannedCommit(credential, remote, branch, args);
    const msg = `Force pushed to ${remote}/${branch}`;
    console.log("[git]", msg);
    return msg;
  }

  async stageAll(): Promise<void> {
    await this.git.add("-A");
  }

  async createBranchFrom(branch: string, startPoint: string): Promise<void> {
    await this.git.checkout(["-B", branch, startPoint]);
    console.log("[git] checkout -B", branch, "from", startPoint);
  }

  // branch -f refuses the checked-out branch; callers must skip that case.
  async forceUpdateBranchRef(branch: string, target: string): Promise<void> {
    await this.git.raw(["branch", "-f", branch, target]);
    console.log("[git] branch -f", branch, "→", target);
  }

  async cherryPick(shas: string[]): Promise<{ success: boolean; conflictedSha?: string; conflicts?: string[] }> {
    if (shas.length === 0) return { success: true };
    try {
      await this.git.raw(["cherry-pick", ...shas]);
      console.log("[git] cherry-picked", shas.join(" "));
      return { success: true };
    } catch (err: unknown) {
      const status = await this.git.status();
      let conflictedSha: string | undefined;
      try {
        conflictedSha = (await this.git.revparse(["CHERRY_PICK_HEAD"])).trim() || undefined;
      } catch {
        conflictedSha = undefined;
      }
      try {
        await this.git.raw(["cherry-pick", "--abort"]);
      } catch {
        // The pick may not have started.
      }
      if (status.conflicted.length > 0 || conflictedSha) {
        return {
          success: false,
          ...(conflictedSha ? { conflictedSha } : {}),
          conflicts: status.conflicted,
        };
      }
      throw err;
    }
  }

  async listTags(pattern?: string): Promise<string[]> {
    try {
      const args = ["tag", "--list", ...(pattern ? [pattern] : [])];
      const out = await this.git.raw(args);
      return out.split("\n").map((t) => t.trim()).filter(Boolean);
    } catch {
      return [];
    }
  }

  async listRemoteTags(remote: string, pattern: string): Promise<string[]> {
    const out = await this.withRemoteRead(remote, "listRemoteTags", (git) =>
      git.listRemote(["--tags", "--refs", remote, `refs/tags/${pattern}`]),
    );
    return [...out.matchAll(/\trefs\/tags\/(.+)$/gm)].map((m) => m[1]);
  }

  async tipCommitMessage(ref: string): Promise<string | null> {
    try {
      const out = await this.git.raw(["log", "-1", "--format=%B", ref]);
      return out;
    } catch {
      return null;
    }
  }

  async countCommitsAhead(base: string, head: string): Promise<number> {
    try {
      const out = await this.git.raw(["rev-list", "--count", `${base}..${head}`]);
      const n = Number.parseInt(out.trim(), 10);
      return Number.isFinite(n) ? n : 0;
    } catch {
      return 0;
    }
  }

  /** Whether the branch contains `sha`, or did at a tip that its reflog still names; `base` counts as contained. */
  async branchHasContained(branch: string, sha: string, base?: string): Promise<boolean> {
    const ref = `refs/heads/${branch}`;
    const tips = (await this.git.raw(["log", "-g", "--format=%H", ref, "--"])).split("\n").filter(Boolean);
    const missing = await this.git.raw(["rev-list", "--max-count=1", sha, "--not", ref, ...(base ? [base] : []), ...new Set(tips), "--"]);
    return missing.trim() === "";
  }

  async commitSubjects(range: string, maxCount = 10): Promise<{ sha: string; subject: string }[]> {
    try {
      const out = await this.git.raw([
        "log", `--max-count=${maxCount}`, "--format=%h %s", range,
      ]);
      return out
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean)
        .map((line) => {
          const sep = line.indexOf(" ");
          return sep === -1
            ? { sha: line, subject: "" }
            : { sha: line.slice(0, sep), subject: line.slice(sep + 1) };
        });
    } catch {
      return [];
    }
  }

  async showFileAtRef(ref: string, filePath: string): Promise<string | null> {
    try {
      return await this.git.raw(["show", `${ref}:${filePath}`]);
    } catch {
      return null;
    }
  }

  async resolveCommit(ref: string): Promise<string> {
    return (await this.git.revparse(["--verify", "--end-of-options", `${ref}^{commit}`])).trim();
  }

  /** The commit is on no branch, and the session's branch, index and files stay as they are. */
  async commitFilesOnto(parent: string, files: { path: string; content: string }[], message: string): Promise<string> {
    return commitFilesOnto(this.workspaceDir, parent, files, message);
  }

  /** Resolves with the commit that the tag names. */
  async createAndPushTag(tag: string, message: string, remote = "origin", ref?: string): Promise<string> {
    const sha = (await this.git.revparse([`${ref ?? "HEAD"}^{commit}`])).trim();
    const findings = await this.scanUnpublishedCommits(null, remote, sha);
    if (findings.length > 0) throw new SecretPushRefusedError(findings);
    const args = ["tag", "-a", tag, "-m", message, sha];
    await this.git.raw(args);
    try {
      const tagObject = (await this.git.revparse([`refs/tags/${tag}`])).trim();
      if ((await this.git.revparse([`${tagObject}^{commit}`])).trim() !== sha) {
        throw new Error(`Tag ${tag} was moved while ShipIt created it; nothing was pushed.`);
      }
      const credential = await this.remoteCredential(remote, { lfsHost: true });
      // An rc tag can name a commit no branch push has published.
      await this.uploadLfsObjects(credential, remote, tag);
      await this.gitWith(withoutLfsHost(credential)).push(remote, `${tagObject}:refs/tags/${tag}`);
    } catch (err) {
      // A tag left behind fails the retry at creation, and the planner skips to the next rc.
      try {
        await this.git.raw(["tag", "-d", tag]);
      } catch (deleteErr) {
        console.warn(`[git] could not delete the unpushed tag ${tag}:`, String(deleteErr));
      }
      throw err;
    }
    console.log("[git] created + pushed tag", tag);
    return sha;
  }

  async commitPaths(paths: string[], message: string): Promise<string | null> {
    if (paths.length === 0) return null;
    await this.git.add(paths);
    const status = await this.git.status();
    if (status.isClean()) return null;
    const { findings: secretFindings } = await this.scanStaged();
    if (secretFindings.length > 0) {
      console.warn(
        "[git] commitPaths refused — likely secret(s) in staged diff:",
        secretFindings.map((f) => `${f.rule} in ${f.file}`).join(", "),
      );
      try {
        await this.git.reset(["--mixed"]);
      } catch {
        // An unborn HEAD has nothing to reset to.
      }
      return null;
    }
    const safeMessage = redactSecretsInText(message);
    const result = await this.git.commit(safeMessage);
    const hash = result.commit || "";
    console.log("[git] Committed (path-scoped):", hash, safeMessage);
    return hash;
  }

}
