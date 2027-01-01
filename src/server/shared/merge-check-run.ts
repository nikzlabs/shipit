import { spawn, type SpawnOptions } from "node:child_process";
import { createHash } from "node:crypto";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { gitArgsWithHooksDisabled } from "./git-hooks-guard.js";
import { gitSpawnOverridesForTree } from "./git-tree-uid.js";
import { killProcessTree } from "./kill-child.js";
import { MERGE_CHECK_TIMEOUT_MS, type MergeCheckResult } from "./merge-check.js";
import { stripAnsi } from "./strip-ansi.js";
import { getErrorMessage } from "./utils.js";

const OUTPUT_TAIL_CHARS = 6_000;
// A process the command left behind can keep its output open after the command itself ended.
const DRAIN_MS = 2_000;
const KILL_WAIT_MS = 10_000;

export interface MergeCheckRunOptions {
  /** The session's clone. Its branch, index and files are not touched. */
  repoDir: string;
  commit: string;
  command: string;
  install: readonly string[];
  signal?: AbortSignal;
  timeoutMs?: number;
  tuneInstall?: (command: string) => string;
}

// One checkout per clone: a new run waits until the files of the one before it are gone.
const active = new Map<string, Promise<unknown>>();

/** docs/362-merge-check-command — never rejects: what could not run has failed. */
export async function runMergeCheck(opts: MergeCheckRunOptions): Promise<MergeCheckResult> {
  const previous = active.get(opts.repoDir);
  const done = (async () => {
    await previous;
    return runInCheckout(opts, opts.signal ?? new AbortController().signal);
  })().catch((err: unknown): MergeCheckResult => ({
    ok: false, reason: `could not be run: ${getErrorMessage(err)}`, output: "",
  }));
  active.set(opts.repoDir, done);
  try {
    return await done;
  } finally {
    if (active.get(opts.repoDir) === done) active.delete(opts.repoDir);
  }
}

async function runInCheckout(opts: MergeCheckRunOptions, signal: AbortSignal): Promise<MergeCheckResult> {
  const timeoutMs = opts.timeoutMs ?? MERGE_CHECK_TIMEOUT_MS;
  const limit = AbortSignal.timeout(timeoutMs);
  const stop = AbortSignal.any([signal, limit]);
  // A fixed place, so what a killed process left there is removed by the next run.
  const root = path.join(
    os.tmpdir(), `shipit-merge-check-${createHash("sha256").update(opts.repoDir).digest("hex").slice(0, 12)}`,
  );
  const checkout = path.join(root, "checkout");
  let output = "";

  const step = async (
    what: string, run: Run, cwd: string,
  ): Promise<MergeCheckResult | null> => {
    const ended = stop.aborted
      ? { code: null }
      : await runStep(run, cwd, stop, (text) => { output = (output + text).slice(-4 * OUTPUT_TAIL_CHARS); });
    if (!stop.aborted && ended.code === 0) return null;
    const reason = signal.aborted ? "was stopped before it ended"
      : limit.aborted ? `did not end within ${Math.round(timeoutMs / 60_000)} minutes, the limit for the checkout, the install and the command together`
      : `${what} (${ended.code === null ? "ended by a signal" : `exit code ${ended.code}`})`;
    return { ok: false, reason, output: stripAnsi(output).slice(-OUTPUT_TAIL_CHARS).trim() };
  };

  const clean = async (): Promise<void> => {
    await fsp.rm(root, { recursive: true, force: true, maxRetries: 3 });
    await runStep({ git: ["worktree", "prune"] }, opts.repoDir, AbortSignal.timeout(KILL_WAIT_MS), () => {});
  };

  await clean();
  try {
    await fsp.mkdir(root, { recursive: true });
    const owner = gitSpawnOverridesForTree(opts.repoDir);
    if (owner.uid !== undefined && owner.gid !== undefined) await fsp.chown(root, owner.uid, owner.gid);
    const failedCheckout = await step(
      "could not be run: the checkout of the merged commit failed",
      { git: ["--no-replace-objects", "worktree", "add", "--detach", checkout, opts.commit] }, opts.repoDir,
    );
    if (failedCheckout) return failedCheckout;

    for (const raw of opts.install) {
      const install = opts.tuneInstall?.(raw) ?? raw;
      const failedInstall = await step(`could not be run: \`${install}\` from \`agent.install\` failed`, { shell: install }, checkout);
      if (failedInstall) return failedInstall;
    }

    // An install can rewrite committed files (npm and its lockfile); those are not what would merge.
    const failedRestore = opts.install.length === 0 ? null : await step(
      "could not be run: the committed files could not be restored after the install",
      { git: ["--no-replace-objects", "reset", "--hard", "--quiet", opts.commit] }, checkout,
    );
    if (failedRestore) return failedRestore;

    output = "";
    return await step("failed", { shell: opts.command }, checkout) ?? { ok: true };
  } finally {
    await clean().catch((err: unknown) => {
      console.warn(`[merge-check] could not remove ${root}: ${getErrorMessage(err)}`);
    });
  }
}

type Run = { git: string[] } | { shell: string };

function runStep(
  run: Run, cwd: string, stop: AbortSignal, onText: (text: string) => void,
): Promise<{ code: number | null }> {
  return new Promise((resolve, reject) => {
    const options: SpawnOptions = {
      cwd,
      // A process group of its own, so that what the command leaves behind can be ended with it.
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
      // The worker image sets production, which leaves out the tools that a check needs.
      env: { ...process.env, NODE_ENV: "development" },
    };
    const child = "git" in run
      ? spawn("git", gitArgsWithHooksDisabled(run.git), { ...options, ...gitSpawnOverridesForTree(cwd) })
      : spawn("/bin/sh", ["-c", run.shell], { ...options, ...gitSpawnOverridesForTree(cwd) });
    for (const stream of [child.stdout, child.stderr]) {
      const decoder = new StringDecoder("utf8");
      stream?.on("data", (chunk: Buffer) => { onText(decoder.write(chunk)); });
    }
    let timer: NodeJS.Timeout | undefined;
    const settle = (code: number | null): void => {
      clearTimeout(timer);
      stop.removeEventListener("abort", onStop);
      resolve({ code });
    };
    const onStop = (): void => {
      killProcessTree(child, "SIGTERM", { label: "merge check" });
      timer = setTimeout(() => { settle(null); }, KILL_WAIT_MS);
    };
    child.on("error", (err) => {
      clearTimeout(timer);
      stop.removeEventListener("abort", onStop);
      reject(err);
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      killGroup(child.pid);
      timer = setTimeout(() => { settle(code); }, DRAIN_MS);
    });
    child.on("close", (code) => { settle(code); });
    if (stop.aborted) onStop();
    else stop.addEventListener("abort", onStop, { once: true });
  });
}

/** Call it as the leader exits: while a member lives, the kernel gives the number to no other group. */
function killGroup(leader: number | undefined): void {
  if (leader === undefined) return;
  try {
    process.kill(-leader, "SIGKILL");
  } catch {
    // Nothing was left behind.
  }
}
