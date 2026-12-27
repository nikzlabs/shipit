import { randomUUID } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import type { AgentId } from "../shared/types/agent-types.js";

// Beside `sessions/`, on the same filesystem, so that a finished home moves in with one rename.
const STAGING_SUBDIR = "sub-agent-staging";

export interface SpawnHomeOwner {
  sessionId: string;
  agentId: AgentId;
  accountId: string | null;
}

interface StagedHome extends SpawnHomeOwner {
  dir: string;
  controller: AbortController;
}

const inFlight = new Set<StagedHome>();

/**
 * Runs `fn` with a new directory that no session can reach, and that `fn` moves to its place. `signal` also aborts when the
 * credentials being copied are revoked, so `fn` must check it in the same tick as it publishes.
 */
export async function withSpawnHomeStaging(
  credentialsRoot: string,
  owner: SpawnHomeOwner,
  callerSignal: AbortSignal | undefined,
  fn: (dir: string, signal: AbortSignal) => Promise<void>,
): Promise<void> {
  const staged: StagedHome = {
    ...owner,
    dir: path.join(credentialsRoot, STAGING_SUBDIR, randomUUID()),
    controller: new AbortController(),
  };
  const signal = callerSignal
    ? AbortSignal.any([callerSignal, staged.controller.signal])
    : staged.controller.signal;
  inFlight.add(staged);
  try {
    signal.throwIfAborted();
    await fsp.mkdir(path.dirname(staged.dir), { recursive: true, mode: 0o700 });
    await fsp.mkdir(staged.dir);
    await fn(staged.dir, signal);
  } catch (err) {
    await removeStaged(staged.dir);
    throw err;
  } finally {
    inFlight.delete(staged);
  }
}

async function removeStaged(dir: string): Promise<void> {
  try {
    await fsp.rm(dir, { recursive: true, force: true });
  } catch (err) {
    console.warn(`[session-credentials] could not remove ${dir}; the next start does:`, err);
  }
}

/**
 * Takes `home` out of its session at once and deletes it off the event loop. `home` can be a path
 * bound to a descriptor. False when it could not be moved.
 */
export function discardSpawnHome(credentialsRoot: string, home: string): boolean {
  const dir = path.join(credentialsRoot, STAGING_SUBDIR, randomUUID());
  try {
    fs.mkdirSync(path.dirname(dir), { recursive: true, mode: 0o700 });
    fs.renameSync(home, dir);
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT";
  }
  void removeStaged(dir);
  return true;
}

/**
 * A home that is still being copied is in no session's directory, so a revocation cannot find it
 * there. Without `sessionId` it stops the copies of every session, and of runs that have none.
 */
export function abortStagedSpawnHomes(
  agentId: AgentId,
  scope: { sessionId?: string; accountIds?: ReadonlySet<string> | undefined },
): void {
  for (const staged of inFlight) {
    if (staged.agentId !== agentId) continue;
    if (scope.sessionId !== undefined && staged.sessionId !== scope.sessionId) continue;
    if (scope.accountIds && !(staged.accountId !== null && scope.accountIds.has(staged.accountId))) continue;
    staged.controller.abort(new Error(`The ${agentId} credentials were removed while they were copied for this run.`));
  }
}

/** Removes the homes that a stopped orchestrator left half copied. */
export async function sweepSpawnHomeStaging(credentialsRoot: string): Promise<void> {
  const root = path.join(credentialsRoot, STAGING_SUBDIR);
  let entries: string[];
  try {
    entries = await fsp.readdir(root);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
    throw err;
  }
  const live = new Set([...inFlight].map((staged) => staged.dir));
  for (const entry of entries) {
    const dir = path.join(root, entry);
    if (!live.has(dir)) await fsp.rm(dir, { recursive: true, force: true });
  }
}
