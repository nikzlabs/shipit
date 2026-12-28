import { randomUUID } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import type { AgentId } from "../shared/types/agent-types.js";
import { removeDetachedTree } from "./tree-walk.js";

// Beside `sessions/`, on the same filesystem, so that finished credentials move in by rename.
const STAGING_SUBDIR = "sub-agent-staging";

export interface StagedCredentialsOwner {
  sessionId: string;
  agentId: AgentId;
  accountId: string | null;
}

interface StagedCredentials extends StagedCredentialsOwner {
  dir: string;
  controller: AbortController;
}

const inFlight = new Set<StagedCredentials>();

/**
 * Runs `fn` with a new directory that no session can reach, and that `fn` moves to its place. `signal` also aborts when the
 * credentials being copied are revoked, so `fn` must check it in the same tick as it publishes.
 */
export async function withCredentialStaging(
  credentialsRoot: string,
  owner: StagedCredentialsOwner,
  callerSignal: AbortSignal | undefined,
  fn: (dir: string, signal: AbortSignal) => Promise<void>,
): Promise<void> {
  const staged: StagedCredentials = {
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
    await removeDetachedTree(dir);
  } catch (err) {
    console.warn(`[session-credentials] could not remove ${dir}; the next start does:`, err);
  }
}

/**
 * Takes `target` out of its session at once and deletes it off the event loop. `target` can be a path
 * bound to a descriptor. A target that cannot be moved is deleted in place.
 */
export function discardCredentials(credentialsRoot: string, target: string): void {
  const dir = path.join(credentialsRoot, STAGING_SUBDIR, randomUUID());
  try {
    fs.mkdirSync(path.dirname(dir), { recursive: true, mode: 0o700 });
    fs.renameSync(target, dir);
  } catch {
    fs.rmSync(target, { recursive: true, force: true });
    return;
  }
  void removeStaged(dir);
}

/**
 * Credentials that are still being copied are in no session's directory, so a revocation cannot find it
 * there. Without `sessionId` it stops the copies of every session, and of runs that have none.
 */
export function abortStagedCredentials(
  agentId: AgentId,
  scope: { sessionId?: string; accountIds?: ReadonlySet<string> | undefined },
): void {
  for (const staged of inFlight) {
    if (staged.agentId !== agentId) continue;
    if (scope.sessionId !== undefined && staged.sessionId !== scope.sessionId) continue;
    if (scope.accountIds && !(staged.accountId !== null && scope.accountIds.has(staged.accountId))) continue;
    staged.controller.abort(new Error(`The ${agentId} credentials were removed while they were copied for this session.`));
  }
}

/** Removes what a stopped orchestrator left half copied or half deleted. */
export async function sweepCredentialStaging(credentialsRoot: string): Promise<void> {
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
    if (!live.has(dir)) await removeDetachedTree(dir);
  }
}
