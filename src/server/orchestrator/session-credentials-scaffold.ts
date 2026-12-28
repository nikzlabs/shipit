import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AgentId } from "../shared/types/agent-types.js";
import { GLOBAL_CREDENTIAL_FILENAME, writeContainerGitConfig } from "./git-config.js";
import { chownToSessionWorker, chownTreeToSessionWorker, identityForTarget, sealDirMode } from "./session-worker-uid.js";
import { copyFileIntoTree, withTreeDir, withTreeFile, writeTreeFile } from "../shared/session-tree.js";

export const SESSION_CREDENTIALS_SUBDIR = "sessions";

// Separate spawn homes keep a consult from replacing the live primary CLI's credentials.
export const SUB_AGENT_HOME_SUBDIR = "sub-agent-homes";

// Link token directories, not token files: refresh renames must not replace the link.
export const AGENT_CREDENTIAL_PATHS: Record<AgentId, readonly string[]> = {
  claude: [".claude", ".claude.json"],
  codex: [".codex"],
  opencode: [".local/share/opencode"],
  // Never v1's root: pointed at it, OpenCode 2 migrates v1's database (docs/269 req 2).
  opencode2: [".local/share/opencode2"],
  grok: [".grok"],
  // The token sits a level below, at .gemini/antigravity-cli/antigravity-oauth-token.
  antigravity: [".gemini"],
};

// JSON files cannot be scaffolded as empty directories.
const AGENT_CREDENTIAL_FILES: ReadonlySet<string> = new Set([".claude.json"]);

// Even key-billed agents need these directories as targets for the image's home symlinks.
export function agentCredentialDirs(agentId: AgentId): readonly string[] {
  return AGENT_CREDENTIAL_PATHS[agentId].filter((rel) => !AGENT_CREDENTIAL_FILES.has(rel));
}

// Generated, never copied: the orchestrator's .gitconfig can contain a token-bearing helper.
export function writeSessionGitConfig(credentialsRoot: string, sessionId: string): void {
  const dir = perSessionCredentialsDir(credentialsRoot, sessionId);
  // git writes this file by its path, so it is built where the session cannot reach it.
  const staging = fs.mkdtempSync(path.join(os.tmpdir(), "shipit-gitconfig-"));
  try {
    const built = path.join(staging, ".gitconfig");
    writeContainerGitConfig(built);
    copyFileIntoTree(built, dir, ".gitconfig");
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
  chownToSessionWorker(path.join(dir, ".gitconfig"));
}

export function perSessionCredentialsDir(credentialsRoot: string, sessionId: string): string {
  return path.join(credentialsRoot, SESSION_CREDENTIALS_SUBDIR, sessionId);
}

export function perSessionCredentialsRoot(credentialsRoot: string): string {
  return path.join(credentialsRoot, SESSION_CREDENTIALS_SUBDIR);
}

// Every orchestrator-side credential writer must hand new files back to the worker.
export function chownSessionCredentialsTree(credentialsRoot: string, sessionId: string): void {
  const dir = perSessionCredentialsDir(credentialsRoot, sessionId);
  // A spawn home can hold thousands of files, and its own provision gives it to the worker.
  chownTreeToSessionWorker(dir, undefined, path.join(dir, SUB_AGENT_HOME_SUBDIR));
  sealDirMode(dir);
}

/** Hands over `rels` and the directories on the way to them, for a writer that knows what it wrote. */
export function chownSessionCredentialEntries(credentialsRoot: string, sessionId: string, rels: readonly string[]): void {
  const dir = perSessionCredentialsDir(credentialsRoot, sessionId);
  const owner = identityForTarget(dir);
  if (owner === null || !fs.existsSync(dir)) return;
  chownToSessionWorker(dir);
  sealDirMode(dir);
  const entries = new Set(rels.flatMap((rel) => {
    const segments = rel.split("/");
    return segments.map((_, i) => segments.slice(0, i + 1).join("/"));
  }));
  for (const rel of entries) {
    try {
      withTreeDir(dir, path.dirname(rel), (at) => { fs.lchownSync(path.join(at, path.basename(rel)), owner.uid, owner.gid); });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
      console.warn(`[session-credentials] chown failed for ${path.join(dir, rel)}:`, err);
    }
  }
}

// Token write-back uses this account identity; rotating token bytes cannot identify it.
const SESSION_ACCOUNT_MARKER = ".shipit-provider-accounts.json";

// The session can edit the records that name its account, and the id becomes a directory name.
export function isAccountDirName(id: string): boolean {
  return /^[A-Za-z0-9._-]+$/.test(id) && id !== "." && id !== "..";
}

export function isAgentId(key: string): key is AgentId {
  return Object.hasOwn(AGENT_CREDENTIAL_PATHS, key);
}

/**
 * Throws when the record is there and cannot be read. Use it before a credential is written: taken
 * for "no account", such a record lets one account's token replace another's, or a newer one.
 */
export function requireSessionAccountMarker(
  credentialsRoot: string,
  sessionId: string,
): Partial<Record<AgentId, string>> {
  const dir = perSessionCredentialsDir(credentialsRoot, sessionId);
  const raw = withTreeFile(dir, SESSION_ACCOUNT_MARKER, (file) => fs.readFileSync(file, "utf8"));
  if (raw === null) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object") return {};
    const out: Partial<Record<AgentId, string>> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (isAgentId(key) && typeof value === "string" && isAccountDirName(value)) out[key] = value;
    }
    return out;
  } catch {
    return {};
  }
}

/** For a caller that only compares the account: a record that cannot be read names none. */
export function readSessionAccountMarker(
  credentialsRoot: string,
  sessionId: string,
): Partial<Record<AgentId, string>> {
  try {
    return requireSessionAccountMarker(credentialsRoot, sessionId);
  } catch (err) {
    console.warn(`[session-credentials] could not read which accounts ${sessionId} holds:`, err);
    return {};
  }
}

export function writeSessionAccountMarker(
  credentialsRoot: string,
  sessionId: string,
  agentId: AgentId,
  accountId: string | null,
  /** The record as already read, for a caller that must not fail on a second read. */
  current = requireSessionAccountMarker(credentialsRoot, sessionId),
): void {
  const dir = perSessionCredentialsDir(credentialsRoot, sessionId);
  if (!fs.existsSync(dir)) return;
  if (accountId === null) {
    // eslint-disable-next-line @typescript-eslint/no-dynamic-delete -- keyed by the AgentId union, not arbitrary input
    delete current[agentId];
  } else {
    current[agentId] = accountId;
  }
  // Atomic replacement prevents a partial read from discarding a token rotation.
  writeTreeFile(dir, SESSION_ACCOUNT_MARKER, JSON.stringify(current));
}

export function perSessionCredentialsSubpath(sessionId: string): string {
  return path.posix.join(SESSION_CREDENTIALS_SUBDIR, sessionId);
}

export function ensureSessionCredentialsScaffold(credentialsRoot: string, sessionId: string): void {
  const dir = perSessionCredentialsDir(credentialsRoot, sessionId);
  fs.mkdirSync(dir, { recursive: true });
  writeSessionGitConfig(credentialsRoot, sessionId);
  // Remove stale credentials left by an orchestrator-shaped writer inside the sandbox.
  fs.rmSync(path.join(dir, GLOBAL_CREDENTIAL_FILENAME), { force: true });
  chownSessionCredentialsTree(credentialsRoot, sessionId);
}

export function removeSessionCredentials(credentialsRoot: string, sessionId: string): void {
  const dir = perSessionCredentialsDir(credentialsRoot, sessionId);
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // Best-effort — the next disk-janitor pass will retry.
  }
}

export function sessionCredentialsRoot(credentialsRoot: string): string {
  return path.join(credentialsRoot, SESSION_CREDENTIALS_SUBDIR);
}
