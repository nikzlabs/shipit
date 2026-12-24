import { rm } from "node:fs/promises";
import type { RepoStore } from "../repo-store.js";
import type { RepoInfo } from "../../shared/types.js";
import { canonicalRepoKey, hasUrlCredentials, stripUrlCredentials } from "../git-utils.js";
import { REPO_COLOR_COUNT, isValidRepoColorIndex } from "../../shared/repo-colors.js";
import { getErrorMessage } from "../validation.js";
import { ServiceError } from "./types.js";
import { validateStringArray } from "./validation.js";

export function listRepos(repoStore: RepoStore): RepoInfo[] {
  return repoStore.list();
}

export function addRepo(
  repoStore: RepoStore,
  url: string,
): RepoInfo {
  if (!url?.trim()) {
    throw new ServiceError(400, "Repository URL is required");
  }

  let normalized = url.trim();

  if (/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(normalized)) {
    normalized = `https://github.com/${normalized}.git`;
  }

  // Stored URLs reach clone configs; never retain embedded credentials.
  if (hasUrlCredentials(normalized)) {
    normalized = stripUrlCredentials(normalized);
    console.warn(
      `[repos] Dropped the credential embedded in the URL for ${normalized} — ShipIt never stores one. `
      + "Access is supplied by the GitHub connection (PAT or App installation) at fetch time; "
      + "if that connection cannot reach this repository, adding it will fail to clone.",
    );
  }

  return repoStore.add(normalized);
}

export function setRepoTrusted(
  repoStore: RepoStore,
  url: string | undefined,
): void {
  if (!url?.trim()) {
    throw new ServiceError(400, "Repository URL is required");
  }
  const trimmed = url.trim();
  const key = canonicalRepoKey(trimmed);
  const known = repoStore.list().some((r) => canonicalRepoKey(r.url) === key);
  if (!known) {
    throw new ServiceError(404, "Repository not found");
  }
  repoStore.setTrusted(trimmed, true);
}

export interface GrantRepoTrustDeps {
  repoStore: RepoStore;
  sessionManager: { get(sessionId: string): { remoteUrl?: string } | undefined };
  runnerRegistry: { ids(): string[]; get(sessionId: string): unknown };
  sseBroadcast: (event: string, data: unknown) => void;
  warmSessionForRepo?: (url: string) => Promise<void>;
}

/** Grants trust, then starts the setup that the trust gate deferred. */
export function grantRepoTrust(deps: GrantRepoTrustDeps, url: string | undefined): void {
  setRepoTrusted(deps.repoStore, url);
  const trusted = url!.trim();
  deps.sseBroadcast("repo_list", { repos: listRepos(deps.repoStore) });
  // The runner registry includes claimed warm sessions that sessionManager.list omits.
  const key = canonicalRepoKey(trusted);
  for (const sessionId of deps.runnerRegistry.ids()) {
    const session = deps.sessionManager.get(sessionId);
    if (session?.remoteUrl && canonicalRepoKey(session.remoteUrl) === key) {
      const runner = deps.runnerRegistry.get(sessionId) as
        | { rerunServiceSetup?: () => void }
        | undefined;
      runner?.rerunServiceSetup?.();
    }
  }
  void deps.warmSessionForRepo?.(trusted);
}

export function setRepoHidden(
  repoStore: RepoStore,
  url: string | undefined,
  hidden: boolean,
): void {
  if (!url?.trim()) {
    throw new ServiceError(400, "Repository URL is required");
  }
  const updated = repoStore.setHidden(url.trim(), hidden);
  if (!updated) {
    throw new ServiceError(404, "Repository not found");
  }
}

// Routes validate combined updates before writing any field.
export function assertValidRepoColorIndex(colorIndex: unknown): asserts colorIndex is number {
  if (!isValidRepoColorIndex(colorIndex)) {
    throw new ServiceError(400, `colorIndex must be an integer between 0 and ${REPO_COLOR_COUNT - 1}`);
  }
}

export function setRepoColorIndex(
  repoStore: RepoStore,
  url: string | undefined,
  colorIndex: unknown,
): void {
  if (!url?.trim()) {
    throw new ServiceError(400, "Repository URL is required");
  }
  assertValidRepoColorIndex(colorIndex);
  const updated = repoStore.setColorIndex(url.trim(), colorIndex);
  if (!updated) {
    throw new ServiceError(404, "Repository not found");
  }
}

export function removeRepo(
  repoStore: RepoStore,
  url: string,
): boolean {
  if (!url?.trim()) {
    throw new ServiceError(400, "Repository URL is required");
  }
  const removed = repoStore.remove(url.trim());
  if (!removed) {
    throw new ServiceError(404, "Repository not found");
  }
  return true;
}

export function reorderRepos(
  repoStore: RepoStore,
  urls: string[],
): RepoInfo[] {
  const list = validateStringArray(urls, "urls");
  if (list.some((u) => !u.trim())) {
    throw new ServiceError(400, "Each url must be a non-empty string");
  }
  repoStore.setOrder(urls);
  return repoStore.list();
}

const MAX_CLONE_ERROR_LENGTH = 300;

const NO_ACCESS_PATTERN =
  /could not read (Username|Password)|Authentication failed|Invalid username or token|Permission denied \(|Repository not found|repository '.*' not found|returned error: 40[134]/i;

/** The part of a git clone failure that a user can act on; the log keeps the full text. */
export function cloneFailureReason(err: unknown): string {
  const message = getErrorMessage(err);
  if (NO_ACCESS_PATTERN.test(message)) {
    return "No access, or no such repository. Check its address, and that the connected GitHub account can read it.";
  }
  const lines = message.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const line = lines.filter((l) => /^(fatal|error):/i.test(l)).at(-1)
    ?? lines.find((l) => !l.startsWith("Cloning into"))
    ?? "git gave no reason";
  return line.replace(/^(fatal|error):\s*/i, "").slice(0, MAX_CLONE_ERROR_LENGTH);
}

export interface CloneRepoDeps {
  repoStore: {
    setReady(url: string): void;
    setCloneFailed(url: string, reason: string): void;
    list(): { url: string }[];
  };
  getSharedRepoDir: (url: string) => string;
  ensureBareCache: (cacheDir: string, url: string) => Promise<unknown>;
  sseBroadcast: (event: string, data: unknown) => void;
}

const clonesInFlight = new Map<string, Promise<void>>();

// A half-written bare repository already has a HEAD, so a second caller must wait for the
// running clone: `ensureBareCache` would accept that directory as a finished one.
function cloneOnce(cacheDir: string, url: string, ensureBareCache: CloneRepoDeps["ensureBareCache"]): Promise<void> {
  const running = clonesInFlight.get(cacheDir);
  if (running) return running;
  const clone = (async () => {
    try {
      await ensureBareCache(cacheDir, url);
    } catch (err) {
      try {
        await rm(cacheDir, { recursive: true, force: true });
      } catch (rmErr) {
        console.error("[repos] Could not remove failed cache:", getErrorMessage(rmErr));
      }
      throw err;
    } finally {
      clonesInFlight.delete(cacheDir);
    }
  })();
  clonesInFlight.set(cacheDir, clone);
  return clone;
}

/** Clone the bare cache of a registered repository, and record the result on its row. */
export async function cloneRepo(url: string, deps: CloneRepoDeps, failureNote = ""): Promise<void> {
  try {
    await cloneOnce(deps.getSharedRepoDir(url), url, deps.ensureBareCache);
  } catch (err) {
    deps.repoStore.setCloneFailed(url, `${cloneFailureReason(err)}${failureNote}`);
    deps.sseBroadcast("repo_list", { repos: deps.repoStore.list() });
    throw err;
  }
  deps.repoStore.setReady(url);
}

export interface EnsureRepoReadyDeps extends CloneRepoDeps {
  repoStore: CloneRepoDeps["repoStore"] & {
    get(url: string): { status: string } | undefined;
    add(url: string): unknown;
  };
}

/**
 * Register a repository and clone its bare cache, synchronously, so a claim can
 * follow immediately — `claimSession` refuses anything not already `ready`.
 * Used where a session must start on a repository ShipIt may never have seen:
 * Ops fix sessions (docs/162) and cross-repo session proposals (docs/303).
 */
export async function ensureRepoReady(
  url: string,
  deps: EnsureRepoReadyDeps,
): Promise<string> {
  const clean = stripUrlCredentials(url);
  const wanted = canonicalRepoKey(url);
  const existing = deps.repoStore.list().find((r) => canonicalRepoKey(r.url) === wanted);
  // Claims need the existing store key even when an equivalent URL has another spelling.
  const key = existing?.url ?? clean;
  if (deps.repoStore.get(key)?.status === "ready") return key;
  deps.repoStore.add(key);
  await cloneRepo(key, deps);
  deps.sseBroadcast("repo_list", { repos: deps.repoStore.list() });
  return key;
}
