import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AgentId } from "../shared/types/agent-types.js";
import { GLOBAL_CREDENTIAL_FILENAME, writeContainerGitConfig } from "./git-config.js";
import { chownToSessionWorker, chownTreeToSessionWorker, sealDirMode } from "./session-worker-uid.js";
import { clearNonDirectories, copyFileIntoTree, copyIntoTree, readTreeText, writeTreeFile } from "../shared/session-tree.js";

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
  chownTreeToSessionWorker(dir);
  sealDirMode(dir);
}

// Token write-back uses this account identity; rotating token bytes cannot identify it.
const SESSION_ACCOUNT_MARKER = ".shipit-provider-accounts.json";

// The session can edit the records that name its account, and the id becomes a directory name.
export function isAccountDirName(id: string): boolean {
  return /^[A-Za-z0-9._-]+$/.test(id) && id !== "." && id !== "..";
}

function isAgentId(key: string): key is AgentId {
  return Object.hasOwn(AGENT_CREDENTIAL_PATHS, key);
}

export function readSessionAccountMarker(
  credentialsRoot: string,
  sessionId: string,
): Partial<Record<AgentId, string>> {
  const dir = perSessionCredentialsDir(credentialsRoot, sessionId);
  const raw = readTreeText(dir, SESSION_ACCOUNT_MARKER);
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

export function writeSessionAccountMarker(
  credentialsRoot: string,
  sessionId: string,
  agentId: AgentId,
  accountId: string | null,
): void {
  const dir = perSessionCredentialsDir(credentialsRoot, sessionId);
  if (!fs.existsSync(dir)) return;
  const current = readSessionAccountMarker(credentialsRoot, sessionId);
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

function materializeCredentialDestination(dest: string): void {
  const stat = fs.lstatSync(dest, { throwIfNoEntry: false });
  if (!stat?.isSymbolicLink()) return;
  let target = "?";
  try {
    target = fs.readlinkSync(dest);
  } catch {
    // Unreadable link — still remove it.
  }
  fs.rmSync(dest, { recursive: true, force: true });
  console.warn(
    `[session-credentials] removed symlink at credential destination ${dest} -> ${target}; `
      + `materializing a real path instead. Any state under the old target is recovered by the `
      + `per-turn orphan repair (docs/153).`,
  );
}

export function copyCredentialPath(
  srcRoot: string,
  destRoot: string,
  rel: string,
  exclude: readonly string[] = [],
  /** Where the credentials go below `destRoot`, which must be a directory the session cannot replace. */
  destPrefix = "",
): void {
  const src = path.join(srcRoot, rel);
  if (!fs.existsSync(src)) return;
  const destRel = path.join(destPrefix, rel);
  clearNonDirectories(destRoot, path.dirname(destRel));
  materializeCredentialDestination(path.join(destRoot, destRel));
  const excluded = new Set(exclude.map((sub) => path.join(src, sub)));
  // Absolute source links would resolve to different files inside the session's subpath mount.
  copyIntoTree(src, destRoot, destRel, (source) => !excluded.has(source));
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
