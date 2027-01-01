import path from "node:path";
import type { GitManager } from "../../shared/git.js";
import { MERGE_CHECK_TIMEOUT_MS, untilAborted, type MergeCheckResult } from "../../shared/merge-check.js";
import { readMergeCheckConfig, type MergeCheckConfig } from "../../shared/shipit-config.js";
import { getErrorMessage } from "../../shared/utils.js";
import type { GitHubAuthManager } from "../github-auth.js";
import type { SessionRunnerInterface } from "../session-runner.js";

const BASE_QUERY = `
query MergeCheckBase($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    id
    pullRequest(number: $number) { headRefOid baseRef { name target { oid } } }
  }
}`;

const CONFIG_QUERY = `
query MergeCheckConfig($owner: String!, $repo: String!, $root: String!, $file: String!) {
  repository(owner: $owner, name: $repo) {
    root: object(expression: $root) { ... on Tree { entries { name mode } } }
    file: object(expression: $file) { __typename ... on Blob { text isTruncated } }
  }
}`;

// GitHub gives a symbolic link as the path that it points to, which can read as an empty file.
const SYMLINK_MODE = 0o120000;

// The run ends itself in the session; this only bounds a worker that never answers.
const TRANSPORT_GRACE_MS = 5 * 60_000;
// How long GitHub may still name the old base after a merge that it confirmed.
const STALE_BASE_MS = 60_000;
const MAX_CONFIGS = 200;

export interface MergeCheckTarget {
  sessionId: string;
  owner: string;
  repo: string;
  prNumber: number;
  /** Absent: the head that the pull request has now. */
  headSha?: string | undefined;
}

/**
 * Who waits for a run: the agent's `gh pr merge`, its `--auto` request, or the user's merge on the
 * card. They share a run, and each is told once that it failed; asking again then runs it again.
 */
export type MergeCheckAsker = "command" | "request" | "card";

export interface MergeCheckFailure {
  prNumber: number;
  headSha: string;
  /** For the card and the transcript. */
  summary: string;
  /** What only an agent has to know. */
  agentNote: string;
  output: string;
}

export type MergeCheckGate<T> =
  | { gate: "open"; result: T }
  /** `failure` tells this asker, once `done`, how this very run failed. */
  | { gate: "running"; command: string; done: Promise<void>; failure: () => MergeCheckFailure | null }
  | ({ gate: "failed" } & MergeCheckFailure)
  | { gate: "unreadable"; message: string };

/** The failure as one text, for an agent. */
export function describeMergeCheckFailure(failure: MergeCheckFailure): string {
  const text = `${failure.summary} ${failure.agentNote}`;
  if (!failure.output) return text;
  return `${text}\n\nThe end of the output:\n\n\`\`\`\n${failure.output.replaceAll("```", "'''")}\n\`\`\`\n`;
}

interface Base {
  /** GitHub's own, because a renamed or transferred repository is known here by two names. */
  repoId: string;
  name: string;
  sha: string;
  headSha: string;
  config: MergeCheckConfig;
}

interface Run {
  sessionId: string;
  prNumber: number;
  headSha: string;
  key: string;
  askers: Set<MergeCheckAsker>;
  told: Set<MergeCheckAsker>;
  /** The failure of the run before this one, for those that another asker's new run overtook. */
  owed: Map<MergeCheckAsker, MergeCheckFailure>;
  controller: AbortController;
  done: Promise<void>;
  /** Null while it runs. */
  outcome: "passed" | MergeCheckFailure | null;
}

interface RunWhat {
  command: string;
  install: string[];
  gitDir: string;
}

export interface MergeCheckDeps {
  githubAuthManager: Pick<GitHubAuthManager, "graphqlQuery">;
  createGitManager: (dir: string) => Pick<GitManager, "fetchBranch" | "fetchPullRequest" | "mergedCommit" | "getRefHash">;
  /** The session's runner, with its container started when none runs. */
  runnerFor: (sessionId: string) => Promise<Pick<SessionRunnerInterface, "sessionDir" | "runMergeCheck">>;
  /** A run ended by itself. */
  onRunEnded?: (sessionId: string) => void;
}

/**
 * docs/362-merge-check-command — runs the command that the BASE branch names, on the merge of the
 * head into the current base, before ShipIt merges. In memory: after a restart it runs again.
 */
export class MergeCheckGatekeeper {
  /** One for each pull request of a session; a sandbox can have several. */
  private readonly runs = new Map<string, Run>();
  private readonly configs = new Map<string, MergeCheckConfig>();
  /** From owner/name, as GitHub answered last. */
  private readonly repoIds = new Map<string, string>();
  private readonly locks = new Map<string, Promise<unknown>>();
  /** Bases that ShipIt merged onto, and until when GitHub may still show them. */
  private readonly mergedOver = new Map<string, number>();

  constructor(private readonly deps: MergeCheckDeps) {}

  /**
   * Merges when no command is named, or when it succeeded on exactly this head and this base.
   * Otherwise starts the command, or says how it stands. One merge at a time in a repository, so
   * the second of two sees the base that the first one made.
   */
  async guard<T>(
    target: MergeCheckTarget,
    opts: {
      gitDir: string;
      asker: MergeCheckAsker;
      /**
       * Gets the commit that was checked, and must merge no other; undefined when nothing was
       * checked. Calls `baseMoved` as soon as GitHub accepted the merge, or its answer got lost.
       */
      merge: (checkedSha: string | undefined, baseMoved: () => void) => Promise<T>;
    },
  ): Promise<MergeCheckGate<T>> {
    const repoName = `${target.owner}/${target.repo}`.toLowerCase();
    if (!this.repoIds.has(repoName)) {
      const first = await this.readBase(target);
      if ("unreadable" in first) return { gate: "unreadable", message: first.unreadable };
    }
    const repoId = this.repoIds.get(repoName) ?? "";
    return this.exclusive(repoId, async (release) => {
      const base = await this.readBase(target);
      if ("unreadable" in base) return { gate: "unreadable", message: base.unreadable };
      if (base.repoId !== repoId) return { gate: "unreadable", message: `${target.owner}/${target.repo} is now another repository` };
      const { headSha } = base;
      const runKey = `${target.sessionId}\n${repoId}#${target.prNumber}`;
      const merge = async (checkedSha: string | undefined): Promise<MergeCheckGate<T>> => {
        const result = await opts.merge(checkedSha, () => {
          this.drop(runKey);
          const now = Date.now();
          for (const [old, until] of this.mergedOver) if (until < now) this.mergedOver.delete(old);
          this.mergedOver.set(baseKey(base), now + STALE_BASE_MS);
          // What the caller still does, such as recording the merge, holds up no other merge.
          release();
        });
        return { gate: "open", result };
      };
      if (base.config.kind !== "command") this.drop(runKey);
      if (base.config.kind === "none") return merge(undefined);
      if (base.config.kind === "invalid") {
        return {
          gate: "failed", prNumber: target.prNumber, headSha, output: "",
          summary: `\`shipit.yaml\` on ${base.name} does not name a check command that ShipIt can read: ${base.config.reason}.`,
          agentNote: "No agent can merge until it is corrected there. The user can merge the correction from the pull request card.",
        };
      }

      const { command, install } = base.config;
      const key = [headSha, base.sha, command].join("\n");
      let run = this.runs.get(runKey);
      if (run?.key !== key) {
        run?.controller.abort();
        run = this.start(key, target, base, { command, install, gitDir: opts.gitDir });
        this.runs.set(runKey, run);
      } else if (run.outcome !== null && run.outcome !== "passed" && run.told.has(opts.asker)) {
        const { askers, told, owed: owedBefore, outcome } = run;
        run = this.start(key, target, base, { command, install, gitDir: opts.gitDir });
        for (const other of askers) {
          run.askers.add(other);
          const untold = owedBefore.get(other) ?? (told.has(other) ? undefined : outcome);
          if (untold) run.owed.set(other, untold);
        }
        this.runs.set(runKey, run);
      }
      run.askers.add(opts.asker);
      const failure = untoldFailure(run, opts.asker);
      if (failure) return { gate: "failed", ...failure };
      if (!run.outcome) {
        const waited = run;
        return { gate: "running", command, done: run.done, failure: () => (waited.controller.signal.aborted ? null : untoldFailure(waited, opts.asker)) };
      }
      return merge(headSha);
    });
  }

  /** A failure that this asker was not told, for when it cannot merge now anyway. Starts nothing. */
  takeFailure(sessionId: string, asker: MergeCheckAsker, prNumber: number, headSha: string | undefined): MergeCheckFailure | null {
    for (const run of this.runs.values()) {
      if (run.sessionId !== sessionId || run.prNumber !== prNumber || run.headSha !== headSha || !run.askers.has(asker)) continue;
      return untoldFailure(run, asker);
    }
    return null;
  }

  /** What the base branch names now, without running it. */
  async lookup(
    target: Omit<MergeCheckTarget, "sessionId" | "headSha">,
  ): Promise<MergeCheckConfig | { kind: "unreadable"; reason: string }> {
    const base = await this.readBase(target);
    return "unreadable" in base ? { kind: "unreadable", reason: base.unreadable } : base.config;
  }

  /** This asker no longer wants to merge. A run that nobody waits for stops. */
  leave(sessionId: string, asker: MergeCheckAsker): void {
    this.leaveWhere(asker, (run) => run.sessionId === sessionId);
  }

  /** Agents' requests can end in several places; what is not in the list has ended. */
  leaveEndedRequests(sessionsWithRequest: ReadonlySet<string>): void {
    this.leaveWhere("request", (run) => !sessionsWithRequest.has(run.sessionId));
  }

  private leaveWhere(asker: MergeCheckAsker, matches: (run: Run) => boolean): void {
    for (const [runKey, run] of this.runs) {
      if (!matches(run) || !run.askers.delete(asker)) continue;
      run.owed.delete(asker);
      if (run.askers.size === 0) this.drop(runKey);
    }
  }

  private drop(runKey: string): void {
    this.runs.get(runKey)?.controller.abort();
    this.runs.delete(runKey);
  }

  private async exclusive<T>(key: string, fn: (release: () => void) => Promise<T>): Promise<T> {
    const before = this.locks.get(key);
    let release = (): void => {};
    const released = new Promise<void>((resolve) => { release = resolve; });
    const mine = (async () => {
      await before;
      return fn(release);
    })();
    const settled = Promise.race([released, mine.catch(() => undefined)]);
    this.locks.set(key, settled);
    try {
      return await mine;
    } finally {
      if (this.locks.get(key) === settled) this.locks.delete(key);
    }
  }

  // Everything that cannot be read stops the merge: a file that was not seen may name a command.
  private async readBase(
    target: Omit<MergeCheckTarget, "sessionId">,
  ): Promise<Base | { unreadable: string }> {
    const { owner, repo, prNumber } = target;
    const baseAnswer = await this.query<{
      id?: string;
      pullRequest?: { headRefOid?: string; baseRef?: { name?: string; target?: { oid?: string } | null } | null } | null;
    }>(BASE_QUERY, { owner, repo, number: prNumber });
    const repoId = baseAnswer?.id;
    const pr = baseAnswer?.pullRequest;
    const name = pr?.baseRef?.name;
    const sha = pr?.baseRef?.target?.oid;
    const headSha = pr?.headRefOid;
    if (!repoId || !pr || !name || !sha || !headSha) {
      return { unreadable: `ShipIt could not read the branches of pull request #${prNumber}` };
    }
    this.repoIds.set(`${owner}/${repo}`.toLowerCase(), repoId);
    if (target.headSha !== undefined && headSha !== target.headSha) {
      return { unreadable: `the head of pull request #${prNumber} moved` };
    }
    const configKey = `${repoId}@${sha}`;
    let config = this.configs.get(configKey);
    if (!config) {
      const answer = await this.query<{
        root?: { entries?: { name: string; mode: number }[] | null } | null;
        file?: { __typename?: string; text?: string | null; isTruncated?: boolean } | null;
      }>(CONFIG_QUERY, { owner, repo, root: `${sha}:`, file: `${sha}:shipit.yaml` });
      const entries = answer?.root?.entries;
      const file = answer?.file;
      if (!entries || file === undefined) return { unreadable: `ShipIt could not read \`shipit.yaml\` on ${name}` };
      const entry = entries.find(({ name: entryName }) => entryName === "shipit.yaml");
      if (entry && !file) return { unreadable: `ShipIt could not read \`shipit.yaml\` on ${name}` };
      config = entry?.mode === SYMLINK_MODE ? { kind: "invalid", reason: "it is a symbolic link, which ShipIt does not follow here" } : file?.__typename !== "Blob" ? { kind: "none" }
        : typeof file.text !== "string" || file.isTruncated ? { kind: "invalid", reason: "it is not a text file that GitHub returns whole" }
        : readMergeCheckConfig(file.text);
      if (this.configs.size >= MAX_CONFIGS) this.configs.clear();
      this.configs.set(configKey, config);
    }
    if (config.kind !== "none" && Date.now() < (this.mergedOver.get(baseKey({ repoId, name, sha })) ?? 0)) {
      return { unreadable: `GitHub does not show the last merge into ${name} yet` };
    }
    return { repoId, name, sha, headSha, config };
  }

  private async query<T>(query: string, variables: Record<string, unknown>): Promise<T | null> {
    try {
      const body = await this.deps.githubAuthManager.graphqlQuery<{ data?: { repository?: T | null }; errors?: unknown[] }>(
        query, variables,
      );
      if (!body || (Array.isArray(body.errors) && body.errors.length > 0)) return null;
      return body.data?.repository ?? null;
    } catch {
      return null;
    }
  }

  private start(key: string, target: MergeCheckTarget, base: Base, what: RunWhat): Run {
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(MERGE_CHECK_TIMEOUT_MS + TRANSPORT_GRACE_MS)]);
    const label = `${target.sessionId} PR #${target.prNumber} ${base.headSha.slice(0, 8)} on ${base.sha.slice(0, 8)}`;
    console.log(`[merge-check] ${label}: started`);
    const run: Run = { sessionId: target.sessionId, prNumber: target.prNumber, headSha: base.headSha, key, askers: new Set(), told: new Set(), owed: new Map(), controller, done: Promise.resolve(), outcome: null };
    run.done = (async () => {
      let result: MergeCheckResult;
      try {
        // A fetch or a container start takes no signal, and must not hold the run for ever.
        result = await untilAborted(this.execute(target, base, what, signal), signal);
      } catch (err) {
        result = { ok: false, reason: `could not be run: ${getErrorMessage(err)}`, output: "" };
      }
      run.outcome = result.ok ? "passed" : {
        prNumber: target.prNumber, headSha: base.headSha, output: result.output, ...describeRun(base, what.command, result.reason),
      };
      console.log(`[merge-check] ${label}: ${result.ok ? "passed" : result.reason}`);
      if (!controller.signal.aborted) this.deps.onRunEnded?.(target.sessionId);
    })();
    return run;
  }

  private async execute(
    target: MergeCheckTarget, base: Base, { command, install, gitDir }: RunWhat, signal: AbortSignal,
  ): Promise<MergeCheckResult> {
    // First: starting the session also restores a workspace that was reclaimed.
    const runner = await this.deps.runnerFor(target.sessionId);
    signal.throwIfAborted();
    const prepare = async () => {
      const commit = await this.mergeResult(base, target.prNumber, gitDir, signal);
      return { repoSubdir: path.relative(runner.sessionDir, gitDir), commit, command, install };
    };
    try {
      return await runner.runMergeCheck(prepare, signal);
    } catch (err) {
      // A container that started before this feature has no such route.
      if (getErrorMessage(err) !== "Not Found") throw err;
      throw new Error("this session's container is older than the merge check. Run `shipit session restart --note \"merge again\"`", { cause: err });
    }
  }

  private async mergeResult(base: Base, prNumber: number, gitDir: string, signal: AbortSignal): Promise<string> {
    const git = this.deps.createGitManager(gitDir);
    await git.fetchBranch("origin", base.name);
    signal.throwIfAborted();
    if (!await git.getRefHash(`${base.headSha}^{commit}`)) await git.fetchPullRequest("origin", prNumber);
    signal.throwIfAborted();
    try {
      return await git.mergedCommit(base.sha, base.headSha);
    } catch (err) {
      throw new Error(
        `the branch does not merge into ${base.name} without conflicts, or this is not a clone of the repository (${getErrorMessage(err)})`,
        { cause: err },
      );
    }
  }
}

function untoldFailure(run: Run, asker: MergeCheckAsker): MergeCheckFailure | null {
  const owed = run.owed.get(asker);
  if (owed) {
    run.owed.delete(asker);
    return owed;
  }
  if (run.outcome === null || run.outcome === "passed" || run.told.has(asker)) return null;
  run.told.add(asker);
  return run.outcome;
}

function baseKey(base: Pick<Base, "repoId" | "name" | "sha">): string {
  return `${base.repoId}:${base.name}@${base.sha}`;
}

function describeRun(base: Base, command: string, reason: string): Pick<MergeCheckFailure, "summary" | "agentNote"> {
  return {
    summary: `Check of ${base.headSha.slice(0, 8)} merged into ${base.name} at ${base.sha.slice(0, 8)}: `
      + `the command \`${command}\` ${reason}.`,
    agentNote: `The command comes from \`shipit.yaml\` on ${base.name}, so a change of it in this branch has no `
      + "effect before it is merged.",
  };
}
