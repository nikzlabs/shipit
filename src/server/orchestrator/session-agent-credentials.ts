import { provisionOpenCodeAccount, revokeOpenCodeAccount } from "./openai-account-delivery.js";
import { isOpenCodeHarness } from "../shared/opencode-harness.js";
import fs from "node:fs";
import path from "node:path";
import type { AgentId } from "../shared/types/agent-types.js";
import {
  ensureClaudeWorkspaceTrusted,
  ensureSessionClaudeUserConfigDefaults,
} from "./agents/claude/user-config.js";
import { CONTAINER_CREDENTIALS_DIR } from "../shared/fs-constants.js";
import { allHarnesses } from "../shared/catalogue/index.js";
import { providerAccountCredentialRoot } from "./provider-account-manager.js";
import {
  AGENT_TOKEN_FILES,
  SUBTREE_STATE_SUBPATHS,
  syncSubAgentSpawnHomeTokenBack,
} from "./token-sync-manager.js";
import {
  AGENT_CREDENTIAL_PATHS,
  SUB_AGENT_HOME_SUBDIR,
  agentCredentialDirs,
  chownSessionCredentialsTree,
  copyCredentialPath,
  isAccountDirName,
  perSessionCredentialsDir,
  readSessionAccountMarker,
  requireSessionAccountMarker,
  writeSessionAccountMarker,
  writeSessionGitConfig,
} from "./session-credentials-scaffold.js";
import { abortStagedSpawnHomes, discardSpawnHome, withSpawnHomeStaging } from "./spawn-home-staging.js";
import { chownTrustedTree, copyTrustedTree } from "./tree-walk.js";
import { chownTreeToSessionWorker, identityForTarget } from "./session-worker-uid.js";
import {
  clearNonDirectories,
  isTreeDir,
  readTreeText,
  withTreeDir,
  withTreeFile,
  writeTreeFile,
} from "../shared/session-tree.js";

export function provisionAgentCredentials(
  credentialsRoot: string,
  sessionId: string,
  agentId: AgentId,
): void {
  provisionAgentCredentialsFromRoot(credentialsRoot, sessionId, agentId, credentialsRoot, false);
}

export function provisionProviderAccountCredentials(
  credentialsRoot: string,
  sessionId: string,
  agentId: AgentId,
  accountId: string,
): void {
  // Read before the credentials are replaced: a failed read after it would leave them under the earlier account's name.
  const record = requireSessionAccountMarker(credentialsRoot, sessionId);
  // OpenCode needs an access-only ChatGPT projection in a private XDG home.
  if (isOpenCodeHarness(agentId)) {
    provisionOpenCodeAccount(providerAccountCredentialRoot(credentialsRoot, agentId, accountId), perSessionCredentialsDir(credentialsRoot, sessionId), accountId, undefined, agentId);
    chownSessionCredentialsTree(credentialsRoot, sessionId);
  } else {
    provisionAgentCredentialsFromRoot(
      credentialsRoot,
      sessionId,
      agentId,
      providerAccountCredentialRoot(credentialsRoot, agentId, accountId),
      true,
    );
  }
  writeSessionAccountMarker(credentialsRoot, sessionId, agentId, accountId, record);
}

export { readSessionAccountMarker, requireSessionAccountMarker, writeSessionAccountMarker };

// Recovery reads the last spawn's route; the account marker describes only files on disk.
const SESSION_RESIDENT_ROUTE = ".shipit-resident-route.json";

export interface RecordedResidentRoute {
  kind: "account" | "reserved" | "string";
  id: string;
}

export function readSessionResidentRoute(
  credentialsRoot: string,
  sessionId: string,
): Partial<Record<AgentId, RecordedResidentRoute>> {
  const dir = perSessionCredentialsDir(credentialsRoot, sessionId);
  const raw = readTreeText(dir, SESSION_RESIDENT_ROUTE);
  if (raw === null) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object") return {};
    const out: Partial<Record<AgentId, RecordedResidentRoute>> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!allHarnesses().some((h) => (h.id as string) === key)) continue;
      const route = value as { kind?: unknown; id?: unknown };
      if (
        (route?.kind === "account" || route?.kind === "reserved" || route?.kind === "string")
        && typeof route.id === "string"
      ) {
        out[key as AgentId] = { kind: route.kind, id: route.id };
      }
    }
    return out;
  } catch {
    return {};
  }
}

export function writeSessionResidentRoute(
  credentialsRoot: string,
  sessionId: string,
  agentId: AgentId,
  route: RecordedResidentRoute,
): void {
  const dir = perSessionCredentialsDir(credentialsRoot, sessionId);
  if (!fs.existsSync(dir)) return;
  const current = readSessionResidentRoute(credentialsRoot, sessionId);
  current[agentId] = route;
  writeTreeFile(dir, SESSION_RESIDENT_ROUTE, JSON.stringify(current));
}

export function ensureSessionAccountCredentials(
  credentialsRoot: string,
  sessionId: string,
  agentId: AgentId,
  accountId: string,
): "match" | "provisioned" | "adopted" | "replaced" {
  const recorded = requireSessionAccountMarker(credentialsRoot, sessionId)[agentId];
  if (recorded === accountId) {
    if (isOpenCodeHarness(agentId)) provisionOpenCodeAccount(providerAccountCredentialRoot(credentialsRoot, agentId, accountId), perSessionCredentialsDir(credentialsRoot, sessionId), accountId, undefined, agentId);
    return "match";
  }
  const sessionDir = perSessionCredentialsDir(credentialsRoot, sessionId);
  // A switch replaces the token of the recorded account, so only an unrecorded one is read.
  const sessionToken = recorded === undefined ? readFirstTokenFile(sessionDir, agentId) : null;
  if (recorded === undefined && sessionToken === null) {
    provisionProviderAccountCredentials(credentialsRoot, sessionId, agentId, accountId);
    return "provisioned";
  }
  if (recorded === undefined && sessionToken !== null) {
    const rootToken = readFirstTokenFile(
      providerAccountCredentialRoot(credentialsRoot, agentId, accountId),
      agentId,
    );
    if (rootToken !== null && sessionToken === rootToken) {
      writeSessionAccountMarker(credentialsRoot, sessionId, agentId, accountId);
      return "adopted";
    }
  }
  provisionProviderAccountCredentials(credentialsRoot, sessionId, agentId, accountId);
  return "replaced";
}

function readFirstTokenFile(root: string, agentId: AgentId): string | null {
  for (const rel of AGENT_TOKEN_FILES[agentId] ?? []) {
    // Throws for a token that cannot be read: a caller that took it for none would overwrite it.
    const token = withTreeFile(root, rel, (file) => fs.readFileSync(file, "utf8"));
    if (token !== null) return token;
  }
  return null;
}

/** The credentials are already gone; a sign-out goes on to the other sessions when the record cannot be changed. */
function clearSessionAccountMarker(credentialsRoot: string, sessionId: string, agentId: AgentId): void {
  try {
    writeSessionAccountMarker(credentialsRoot, sessionId, agentId, null);
  } catch (err) {
    console.warn(`[session-credentials] could not clear the recorded ${agentId} account of ${sessionId}:`, err);
  }
}

export function revokeSessionProviderCredentials(
  credentialsRoot: string,
  sessionId: string,
  agentId: AgentId,
): void {
  if (isOpenCodeHarness(agentId)) {
    revokeOpenCodeAccount(perSessionCredentialsDir(credentialsRoot, sessionId), undefined, agentId);
    clearSessionAccountMarker(credentialsRoot, sessionId, agentId);
    return;
  }
  const dir = perSessionCredentialsDir(credentialsRoot, sessionId);
  if (!fs.existsSync(dir)) return;
  for (const rel of AGENT_CREDENTIAL_PATHS[agentId]) {
    removeProviderSubtreeForReplacement(dir, rel);
  }
  // A stale marker would skip reprovisioning on the next turn.
  clearSessionAccountMarker(credentialsRoot, sessionId, agentId);
}

// Preserve conversation state when replacing credentials, including unknown agent subtrees.
function removeProviderSubtreeForReplacement(sessionDir: string, rel: string): void {
  clearNonDirectories(sessionDir, path.dirname(rel));
  const target = path.join(sessionDir, rel);
  const stat = fs.lstatSync(target, { throwIfNoEntry: false });
  if (!stat) return;

  // Remove symlinks themselves, never their targets.
  if (!stat.isDirectory()) {
    fs.rmSync(target, { recursive: true, force: true });
    return;
  }

  const preserved = SUBTREE_STATE_SUBPATHS[rel];
  if (!preserved) return;

  prunePreserving(target, preserved.map((sub) => sub.split("/")));
}

// A preserved entry can be a path: Antigravity keeps its token beside its conversation state in `antigravity-cli/`.
function prunePreserving(dir: string, keep: string[][]): void {
  for (const entry of fs.readdirSync(dir)) {
    const matching = keep.filter((segments) => segments[0] === entry);
    const child = path.join(dir, entry);
    if (matching.some((segments) => segments.length === 1)) continue;
    const deeper = matching.map((segments) => segments.slice(1)).filter((segments) => segments.length > 0);
    if (deeper.length === 0 || !fs.lstatSync(child).isDirectory()) {
      fs.rmSync(child, { recursive: true, force: true });
      continue;
    }
    prunePreserving(child, deeper);
  }
}

/** The second argument is the agent's home below the session's credentials, "" for the session's own. */
const POST_PROVISION_CONFIG: Partial<Record<AgentId, (sessionDir: string, homeRel: string) => boolean>> = {
  claude: ensureSessionClaudeUserConfigDefaults,
};

export function ensureSessionAgentUserConfig(
  credentialsRoot: string,
  sessionId: string,
  agentId: AgentId,
): void {
  const wrote = POST_PROVISION_CONFIG[agentId]?.(perSessionCredentialsDir(credentialsRoot, sessionId), "");
  // Files created after container boot still need worker ownership.
  if (wrote) chownSessionCredentialsTree(credentialsRoot, sessionId);
}

// Codex sets project trust in its adapter, for both local and container runtimes.
const LOCAL_WORKSPACE_TRUST: Partial<Record<AgentId, (home: string, workspaceDir: string) => void>> = {
  claude: (home, workspaceDir) => {
    ensureClaudeWorkspaceTrusted(path.join(home, ".claude.json"), workspaceDir);
  },
};

export function ensureLocalWorkspaceTrust(
  home: string,
  agentId: AgentId,
  workspaceDir: string,
): void {
  LOCAL_WORKSPACE_TRUST[agentId]?.(home, workspaceDir);
}

// A source root's conversation state belongs to runs made in it, never to a session (planning#698).
function copyProviderSubtree(sourceRoot: string, destRoot: string, rel: string): void {
  copyCredentialPath(sourceRoot, destRoot, rel, SUBTREE_STATE_SUBPATHS[rel]);
}

function provisionAgentCredentialsFromRoot(
  credentialsRoot: string,
  sessionId: string,
  agentId: AgentId,
  sourceRoot: string,
  replaceExistingProviderSubtree: boolean,
): void {
  const dir = perSessionCredentialsDir(credentialsRoot, sessionId);
  fs.mkdirSync(dir, { recursive: true });
  // The Git identity may have changed since the warm scaffold.
  writeSessionGitConfig(credentialsRoot, sessionId);
  for (const rel of AGENT_CREDENTIAL_PATHS[agentId]) {
    if (replaceExistingProviderSubtree) {
      removeProviderSubtreeForReplacement(dir, rel);
    }
    copyProviderSubtree(sourceRoot, dir, rel);
  }
  // Create symlink targets even for key-only agents, before handing ownership to the worker.
  for (const rel of agentCredentialDirs(agentId)) {
    try {
      withTreeDir(dir, rel, () => true, { create: true, replace: true });
    } catch (err) {
      console.warn(`[session-credentials] could not materialize ${rel} for ${agentId}:`, err);
    }
  }
  POST_PROVISION_CONFIG[agentId]?.(dir, "");
  chownSessionCredentialsTree(credentialsRoot, sessionId);
}

// Sign-out sweep: an older build could leave a consult's credentials in the session's own subtree.
export function removeSubAgentCredentials(
  credentialsRoot: string,
  sessionId: string,
  subAgentId: AgentId,
): void {
  const dir = perSessionCredentialsDir(credentialsRoot, sessionId);
  for (const rel of AGENT_CREDENTIAL_PATHS[subAgentId]) {
    try {
      removeProviderSubtreeForReplacement(dir, rel);
    } catch {
      // Retry cleanup on the next provision.
    }
  }
  clearSessionAccountMarker(credentialsRoot, sessionId, subAgentId);
}

export function subAgentSpawnHomeDir(
  credentialsRoot: string,
  sessionId: string,
  spawnId: string,
): string {
  return path.join(perSessionCredentialsDir(credentialsRoot, sessionId), SUB_AGENT_HOME_SUBDIR, spawnId);
}

export function subAgentSpawnHomeContainerDir(spawnId: string): string {
  return path.posix.join(CONTAINER_CREDENTIALS_DIR, SUB_AGENT_HOME_SUBDIR, spawnId);
}

// Token write-back uses this record, since the caller's selected account may have changed.
const SPAWN_HOME_PROVENANCE = ".shipit-spawn-home.json";

interface SpawnHomeProvenance {
  agentId: AgentId;
  accountId: string | null;
}

function spawnHomeRel(spawnId: string): string {
  return path.join(SUB_AGENT_HOME_SUBDIR, spawnId);
}

/** Null for a home that was never finished. Throws when the record is there and cannot be read. */
function readSpawnHomeProvenance(sessionDir: string, spawnId: string): SpawnHomeProvenance | null {
  const rel = path.join(spawnHomeRel(spawnId), SPAWN_HOME_PROVENANCE);
  const raw = withTreeFile(sessionDir, rel, (file) => fs.readFileSync(file, "utf8"));
  if (raw === null) return null;
  try {
    const parsed = JSON.parse(raw) as { agentId?: unknown; accountId?: unknown };
    if (typeof parsed?.agentId !== "string" || !Object.hasOwn(AGENT_CREDENTIAL_PATHS, parsed.agentId)) {
      return null;
    }
    if (typeof parsed.accountId === "string" && !isAccountDirName(parsed.accountId)) return null;
    return {
      agentId: parsed.agentId as AgentId,
      accountId: typeof parsed.accountId === "string" ? parsed.accountId : null,
    };
  } catch {
    return null;
  }
}

/** What a home needs besides the copied credentials. */
function finishSpawnHome(root: string, homeRel: string, provenance: SpawnHomeProvenance): void {
  // Record provenance only after copying; partial copies must never be published.
  writeTreeFile(root, path.join(homeRel, SPAWN_HOME_PROVENANCE), JSON.stringify(provenance));
  for (const rel of agentCredentialDirs(provenance.agentId)) {
    try {
      withTreeDir(root, path.join(homeRel, rel), () => true, { create: true, replace: true });
    } catch (err) {
      console.warn(`[session-credentials] could not materialize ${rel} in spawn home for ${provenance.agentId}:`, err);
    }
  }
  POST_PROVISION_CONFIG[provenance.agentId]?.(root, homeRel);
}

/** Empties the home's place in the session and calls `fill` with it, all in one tick. */
function placeSpawnHome(sessionDir: string, spawnId: string, fill: (home: string) => void): void {
  clearNonDirectories(sessionDir, SUB_AGENT_HOME_SUBDIR);
  const placed = withTreeDir(sessionDir, SUB_AGENT_HOME_SUBDIR, (dir) => {
    const home = path.join(dir, spawnId);
    fs.rmSync(home, { recursive: true, force: true });
    fill(home);
    const owner = identityForTarget(sessionDir);
    try {
      if (owner) fs.chownSync(dir, owner.uid, owner.gid);
    } catch (err) {
      console.warn(`[session-credentials] chown failed for ${path.join(sessionDir, SUB_AGENT_HOME_SUBDIR)}:`, err);
    }
    return true;
  }, { create: true });
  if (!placed) throw new Error(`${path.join(sessionDir, SUB_AGENT_HOME_SUBDIR)} is not a real directory`);
}

// One home for each run: runs must not replace the live agent's tokens, or each other's CLI state.
export async function provisionSubAgentSpawnHome(
  credentialsRoot: string,
  sessionId: string,
  spawnId: string,
  subAgentId: AgentId,
  accountId?: string,
  signal?: AbortSignal,
): Promise<void> {
  const sourceRoot = accountId
    ? providerAccountCredentialRoot(credentialsRoot, subAgentId, accountId)
    : credentialsRoot;
  const sessionDir = perSessionCredentialsDir(credentialsRoot, sessionId);
  const provenance: SpawnHomeProvenance = { agentId: subAgentId, accountId: accountId ?? null };
  if (!fs.existsSync(sessionDir)) {
    fs.mkdirSync(sessionDir, { recursive: true });
    chownSessionCredentialsTree(credentialsRoot, sessionId);
  }

  // OpenCode needs an access-only ChatGPT projection in a private XDG home. Its record names the
  // home's path, and it is a few small files, so it is written in place.
  if (isOpenCodeHarness(subAgentId) && accountId !== undefined) {
    placeSpawnHome(sessionDir, spawnId, (home) => { fs.mkdirSync(home); });
    const home = subAgentSpawnHomeDir(credentialsRoot, sessionId, spawnId);
    provisionOpenCodeAccount(sourceRoot, home, accountId, undefined, subAgentId);
    finishSpawnHome(sessionDir, spawnHomeRel(spawnId), provenance);
    chownTreeToSessionWorker(home);
    return;
  }

  // An account's directory can hold thousands of files (Codex keeps its plugin catalogue there).
  await withSpawnHomeStaging(credentialsRoot, { sessionId, ...provenance }, signal, async (staging, aborted) => {
    for (const rel of AGENT_CREDENTIAL_PATHS[subAgentId]) {
      const src = path.join(sourceRoot, rel);
      const exclude = new Set((SUBTREE_STATE_SUBPATHS[rel] ?? []).map((sub) => path.join(src, sub)));
      fs.mkdirSync(path.dirname(path.join(staging, rel)), { recursive: true });
      await copyTrustedTree(src, path.join(staging, rel), { exclude, signal: aborted });
    }
    finishSpawnHome(staging, "", provenance);
    const owner = identityForTarget(sessionDir);
    if (owner) await chownTrustedTree(staging, owner, aborted);

    aborted.throwIfAborted();
    // Made again here, the directory of a removed session would keep credentials that nothing revokes.
    if (!fs.existsSync(sessionDir)) throw new Error("The session was removed while its run was prepared.");
    placeSpawnHome(sessionDir, spawnId, (home) => { fs.renameSync(staging, home); });
  });
}

function removeSpawnHome(credentialsRoot: string, sessionId: string, spawnId: string): void {
  try {
    withTreeDir(perSessionCredentialsDir(credentialsRoot, sessionId), SUB_AGENT_HOME_SUBDIR, (dir) => {
      const home = path.join(dir, spawnId);
      if (!discardSpawnHome(credentialsRoot, home)) fs.rmSync(home, { recursive: true, force: true });
    });
  } catch {
    // Retry at the next container create.
  }
}

function listSpawnHomes(credentialsRoot: string, sessionId: string): string[] {
  try {
    return withTreeDir(
      perSessionCredentialsDir(credentialsRoot, sessionId),
      SUB_AGENT_HOME_SUBDIR,
      (dir) => fs.readdirSync(dir),
    ) ?? [];
  } catch {
    return [];
  }
}

export function releaseSubAgentSpawnHome(
  credentialsRoot: string,
  sessionId: string,
  spawnId: string,
): void {
  const sessionDir = perSessionCredentialsDir(credentialsRoot, sessionId);
  const home = subAgentSpawnHomeDir(credentialsRoot, sessionId, spawnId);
  let safeToDelete = true;
  try {
    if (isTreeDir(sessionDir, spawnHomeRel(spawnId))) {
      revokeOpenCodeAccount(home);
      revokeOpenCodeAccount(home, undefined, "opencode2");
      const provenance = readSpawnHomeProvenance(sessionDir, spawnId);
      if (provenance) {
        safeToDelete = syncSubAgentSpawnHomeTokenBack(
          credentialsRoot,
          sessionId,
          spawnHomeRel(spawnId),
          provenance.agentId,
          provenance.accountId ?? undefined,
        );
      }
    }
  } catch (err) {
    console.warn(`[session-credentials] spawn-home token sync-back failed for ${home}:`, err);
    safeToDelete = false;
  }
  // Retain the only copy of a rotated token if publication and quarantine both failed.
  if (!safeToDelete) {
    console.warn(
      `[session-credentials] KEEPING spawn home ${home}: a rotation in it is neither published nor `
      + "quarantined, and deleting it now would be the only copy. Retried at the next container create.",
    );
    return;
  }
  removeSpawnHome(credentialsRoot, sessionId, spawnId);
}

// Revocation: no rotation is published before the delete. A spawn home sets no session
// marker, so its provenance is the only record of the account it holds.
export function removeSubAgentSpawnHomesOf(
  credentialsRoot: string,
  sessionId: string,
  subAgentId: AgentId,
  /** Only the homes provisioned from these accounts; every home of the agent when absent. */
  accountIds?: ReadonlySet<string>,
): void {
  abortStagedSpawnHomes(subAgentId, { sessionId, accountIds });
  for (const entry of listSpawnHomes(credentialsRoot, sessionId)) {
    const home = subAgentSpawnHomeDir(credentialsRoot, sessionId, entry);
    let provenance: SpawnHomeProvenance | null = null;
    try {
      provenance = readSpawnHomeProvenance(perSessionCredentialsDir(credentialsRoot, sessionId), entry);
    } catch (err) {
      console.warn(`[session-credentials] could not read whose credentials ${home} holds:`, err);
    }
    if (provenance?.agentId !== subAgentId) continue;
    if (accountIds && !(provenance.accountId !== null && accountIds.has(provenance.accountId))) continue;
    revokeOpenCodeAccount(home);
    revokeOpenCodeAccount(home, undefined, "opencode2");
    removeSpawnHome(credentialsRoot, sessionId, entry);
  }
}

// Run before the new container has a worker; no spawn can still own these homes.
export function sweepSubAgentSpawnHomes(credentialsRoot: string, sessionId: string): void {
  const dir = path.join(perSessionCredentialsDir(credentialsRoot, sessionId), SUB_AGENT_HOME_SUBDIR);
  for (const entry of listSpawnHomes(credentialsRoot, sessionId)) {
    releaseSubAgentSpawnHome(credentialsRoot, sessionId, entry);
  }
  try {
    // Never recursively remove homes retained to protect unpublished tokens.
    fs.rmdirSync(dir);
  } catch {
    // Retained homes or an already removed directory are expected.
  }
}
