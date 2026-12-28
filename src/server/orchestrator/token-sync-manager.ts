
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { AgentId } from "../shared/types/agent-types.js";
import {
  STRANDED_CREDENTIAL_MARKER,
  isStrandedCredentialOf,
} from "../shared/fs-constants.js";
import { PROVIDER_ACCOUNTS_SUBDIR, providerAccountCredentialRoot } from "./provider-account-manager.js";
import { probeNestedString } from "./agents/agent-auth-base.js";
import { readAntigravityTokenFreshnessFile } from "./agents/antigravity/auth-manager.js";
import { ANTIGRAVITY_TOKEN_REL } from "../shared/antigravity-home.js";
import { readXaiTokenFreshnessFile } from "./agents/grok/auth-manager.js";
import {
  AGENT_CREDENTIAL_PATHS,
  chownSessionCredentialEntries,
  chownSessionCredentialsTree,
  perSessionCredentialsDir,
  requireSessionAccountMarker,
  writeSessionAccountMarker,
} from "./session-credentials-scaffold.js";
import {
  copyFileIntoTree,
  copyIntoTree,
  mergeWithinTree,
  treeEntry,
  readTreeFile,
  withTreeDir,
  withTreeFile,
  writeTreeFile,
} from "../shared/session-tree.js";

// Sync tokens only, preserving CLI history/config. New entries need a reader and fixture.
export const AGENT_TOKEN_FILES: Partial<Record<AgentId, readonly string[]>> = {
  claude: [".claude/.credentials.json", ".claude/credentials.json", ".claude/auth.json"],
  codex: [".codex/auth.json"],
  // Grok's adapter must copy back auth.json when the CLI replaces its file symlink.
  grok: [".grok/auth.json"],
  // Three components: the token sits below the linked .gemini root, so a CLI
  // refresh rename cannot replace the link (docs/266 step 3).
  antigravity: [ANTIGRAVITY_TOKEN_REL],
};

/** `dst` must be outside every session's tree; `copyFileIntoTree` writes inside one. */
function atomicCopyFile(src: string, dst: string): void {
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  const tmp = `${dst}.tmp-${process.pid}-${Date.now()}`;
  fs.copyFileSync(src, tmp);
  fs.renameSync(tmp, dst);
}

// Match the refresher's numeric expiry policy; Date.parse also accepts malformed values.
function readClaudeTokenExpiry(file: string): number | null {
  try {
    const o = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
    const oauth = o.claudeAiOauth as Record<string, unknown> | undefined;
    const raw = oauth?.expiresAt ?? oauth?.expires_at ?? o.expiresAt ?? o.expires_at;
    if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
      return raw < 10_000_000_000 ? raw * 1000 : raw; // seconds → ms heuristic
    }
  } catch {
    // missing / invalid JSON
  }
  return null;
}

// Check all token aliases: an unreadable expiry alone does not make a credential blank.
export function isBlankedClaudeCredential(parsed: unknown): boolean {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
  const o = parsed as Record<string, unknown>;
  const oauth = o.claudeAiOauth;
  if (!oauth || typeof oauth !== "object" || Array.isArray(oauth)) return false;
  return probeNestedString(o, ["accessToken", "access_token"], "claudeAiOauth") === null
    && probeNestedString(o, ["refreshToken", "refresh_token"], "claudeAiOauth") === null;
}

const AGENT_BLANK_CREDENTIAL: Partial<Record<AgentId, (parsed: unknown) => boolean>> = {
  claude: isBlankedClaudeCredential,
};

// Repair blank replicas only; repairing a source can overwrite a concurrent sign-in.
type TokenFileRole = "replica" | "source";

export function readCodexTokenFreshness(file: string): number | null {
  try {
    const o = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
    const tokens = (o.tokens && typeof o.tokens === "object" ? o.tokens : {}) as Record<string, unknown>;
    const explicit = o.expires_at ?? o.expiresAt ?? tokens.expires_at ?? tokens.expiresAt;
    if (typeof explicit === "number" && Number.isFinite(explicit) && explicit > 0) {
      return explicit < 10_000_000_000 ? explicit * 1000 : explicit; // seconds → ms
    }
    for (const k of ["access_token", "id_token"]) {
      const jwt = tokens[k] ?? o[k];
      if (typeof jwt !== "string") continue;
      const parts = jwt.split(".");
      if (parts.length < 2) continue;
      try {
        const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")) as Record<string, unknown>;
        if (typeof payload.exp === "number" && Number.isFinite(payload.exp) && payload.exp > 0) {
          return payload.exp * 1000; // JWT exp is seconds
        }
      } catch { /* malformed JWT segment — try the next token */ }
    }
    if (typeof o.last_refresh === "string") {
      const t = Date.parse(o.last_refresh);
      if (Number.isFinite(t)) return t;
    }
  } catch {
    // missing / invalid JSON
  }
  return null;
}

export const TOKEN_FRESHNESS: Partial<Record<AgentId, (file: string) => number | null>> = {
  claude: readClaudeTokenExpiry,
  codex: readCodexTokenFreshness,
  grok: readXaiTokenFreshnessFile,
  antigravity: readAntigravityTokenFreshnessFile,
};

// Unknown freshness does not mean absence: preserve credentials the reader cannot order.
type TokenFreshnessReading =
  | { kind: "ordered"; at: number }
  | { kind: "unorderable" }
  | { kind: "absent" };

function holdsProtectableCredential(agentId: AgentId, role: TokenFileRole, file: string): boolean {
  const text = fs.readFileSync(file, "utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    return false;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
  const record = parsed as Record<string, unknown>;
  if (Object.keys(record).length === 0) return false;
  if (role === "source") return true;
  return !(AGENT_BLANK_CREDENTIAL[agentId]?.(record) ?? false);
}

/**
 * Throws for a file that cannot be read: a reader reports that as no freshness, and a caller that
 * took it for absence would overwrite the credential, or delete the only copy of a newer one.
 */
function classifyTokenFreshness(
  agentId: AgentId,
  role: TokenFileRole,
  read: (file: string) => number | null,
  file: string,
): TokenFreshnessReading {
  if (!fs.statSync(file, { throwIfNoEntry: false })?.isFile()) return { kind: "absent" };
  const at = read(file);
  if (at !== null) return { kind: "ordered", at };
  return holdsProtectableCredential(agentId, role, file) ? { kind: "unorderable" } : { kind: "absent" };
}

/** A session's own copy: what is not a regular file inside its tree is no credential. */
function classifySessionToken(
  agentId: AgentId,
  read: (file: string) => number | null,
  root: string,
  rel: string,
): TokenFreshnessReading {
  return withTreeFile(root, rel, (file) => classifyTokenFreshness(agentId, "replica", read, file)) ?? { kind: "absent" };
}

function logUnorderableToken(
  outcome: "refused-copy" | "skipped-copy" | "stranded-rotation" | "refused-publish",
  fields: { sessionId: string; agentId: AgentId; direction: "sync-in" | "sync-back"; file: string },
  prose: string,
): void {
  console.warn(
    `[session-credentials] token-freshness=unorderable outcome=${outcome} session=${fields.sessionId} `
      + `agent=${fields.agentId} direction=${fields.direction} file=${fields.file} — ${prose}`,
  );
}

const UNORDERABLE_HINT =
  "the file parses as a credential but carries no freshness signal this reader recognizes, "
  + "which is what a renamed field or a changed encoding looks like — re-check the reader "
  + "against a REAL captured credential file (docs/266-harness-integration-recipe)";

interface SyncTokenInOptions {
  // Set false under a live CLI: subtree replacement briefly removes its credentials.
  repairLeakedSubtrees?: boolean;
}

export function syncAgentTokenIn(
  credentialsRoot: string,
  sessionId: string,
  agentId: AgentId,
  opts?: SyncTokenInOptions,
): void {
  syncAgentTokenInFromRoot(credentialsRoot, sessionId, agentId, credentialsRoot, opts);
}

export function syncProviderAccountTokenIn(
  credentialsRoot: string,
  sessionId: string,
  agentId: AgentId,
  accountId: string,
  opts?: SyncTokenInOptions,
): void {
  syncAgentTokenInFromRoot(
    credentialsRoot,
    sessionId,
    agentId,
    providerAccountCredentialRoot(credentialsRoot, agentId, accountId),
    opts,
  );
}

/**
 * Where a leaked link leads, relative to the session's own directory. Null when it leads anywhere
 * else: the session can write the link, and ShipIt merges from and deletes at the result.
 */
function leakedLinkTarget(credentialsRoot: string, target: string): string | null {
  let rel: string | null = null;
  if (target.startsWith(CREDENTIALS_MOUNT_PREFIX)) {
    rel = target.slice(CREDENTIALS_MOUNT_PREFIX.length);
  } else if (target.startsWith(`${credentialsRoot}${path.sep}`)) {
    rel = target.slice(credentialsRoot.length + 1);
  }
  return rel && !rel.split(path.sep).includes("..") ? rel : null;
}

// Leaked absolute symlinks resolve differently under the container's credentials submount.
function containerVisibleCredentialPath(
  credentialsRoot: string,
  sessionDir: string,
  rel: string,
): string {
  const segments = rel.split("/");
  const subtreeRoot = segments[0];
  const rest = segments.slice(1);
  if (!subtreeRoot || rest.length === 0) return rel;

  let target: string;
  try {
    if (!fs.lstatSync(path.join(sessionDir, subtreeRoot)).isSymbolicLink()) return rel;
    target = fs.readlinkSync(path.join(sessionDir, subtreeRoot));
  } catch {
    return rel;
  }

  const relativeFromVolume = leakedLinkTarget(credentialsRoot, target);
  return relativeFromVolume ? path.join(relativeFromVolume, ...rest) : rel;
}

function syncAgentTokenInFromRoot(
  credentialsRoot: string,
  sessionId: string,
  agentId: AgentId,
  sourceRoot: string,
  opts?: SyncTokenInOptions,
): void {
  const files = AGENT_TOKEN_FILES[agentId];
  if (!files) return;
  const freshness = TOKEN_FRESHNESS[agentId] ?? (() => null);
  const sessionDir = perSessionCredentialsDir(credentialsRoot, sessionId);
  const repaired = (opts?.repairLeakedSubtrees ?? true)
    && materializeLeakedSubtreeSymlinks(credentialsRoot, sessionDir, agentId, sourceRoot);
  const delivered = files.map((rel) => containerVisibleCredentialPath(credentialsRoot, sessionDir, rel));
  for (const [i, rel] of files.entries()) {
    const src = path.join(sourceRoot, rel);
    if (!fs.existsSync(src)) continue;
    const dstRel = delivered[i];
    const dst = path.join(sessionDir, dstRel);
    const dstReading = classifySessionToken(agentId, freshness, sessionDir, dstRel);
    if (dstReading.kind === "unorderable") {
      logUnorderableToken(
        "refused-copy",
        { sessionId, agentId, direction: "sync-in", file: dst },
        `refusing to copy ${src} over the session's own credential: ${UNORDERABLE_HINT}`,
      );
      continue;
    }
    if (dstReading.kind === "ordered") {
      const srcReading = classifyTokenFreshness(agentId, "source", freshness, src);
      if (srcReading.kind === "unorderable") {
        logUnorderableToken(
          "skipped-copy",
          { sessionId, agentId, direction: "sync-in", file: src },
          `not pulling the source token into ${sessionId}: ${UNORDERABLE_HINT}`,
        );
        continue;
      }
      if (srcReading.kind !== "ordered" || srcReading.at <= dstReading.at) continue;
    }
    copyFileIntoTree(src, sessionDir, dstRel);
  }
  // This runs at every turn, and Codex keeps thousands of files beside its token.
  if (repaired) chownSessionCredentialsTree(credentialsRoot, sessionId);
  else chownSessionCredentialEntries(credentialsRoot, sessionId, delivered);
}

// Re-auth bypasses expiry checks: a dead token can have a later expiry than its replacement.
export function repushAgentToken(
  credentialsRoot: string,
  sessionId: string,
  agentId: AgentId,
  opts?: SyncTokenInOptions,
): boolean {
  return repushAgentTokenFromRoot(credentialsRoot, sessionId, agentId, credentialsRoot, opts);
}

export function repushProviderAccountToken(
  credentialsRoot: string,
  sessionId: string,
  agentId: AgentId,
  accountId: string,
  opts?: SyncTokenInOptions,
): boolean {
  return repushAgentTokenFromRoot(
    credentialsRoot,
    sessionId,
    agentId,
    providerAccountCredentialRoot(credentialsRoot, agentId, accountId),
    opts,
  );
}

function repushAgentTokenFromRoot(
  credentialsRoot: string,
  sessionId: string,
  agentId: AgentId,
  sourceRoot: string,
  opts?: SyncTokenInOptions,
): boolean {
  const files = AGENT_TOKEN_FILES[agentId];
  if (!files) return false;
  const sessionDir = perSessionCredentialsDir(credentialsRoot, sessionId);

  const repaired = (opts?.repairLeakedSubtrees ?? true)
    && materializeLeakedSubtreeSymlinks(credentialsRoot, sessionDir, agentId, sourceRoot);

  const delivered: string[] = [];
  for (const rel of files) {
    const src = path.join(sourceRoot, rel);
    if (!fs.existsSync(src)) continue;
    const dstRel = containerVisibleCredentialPath(credentialsRoot, sessionDir, rel);
    if (withTreeFile(sessionDir, dstRel, () => true) === null) continue; // don't seed creds into a non-holder
    copyFileIntoTree(src, sessionDir, dstRel);
    delivered.push(dstRel);
  }
  if (repaired) chownSessionCredentialsTree(credentialsRoot, sessionId);
  else if (delivered.length > 0) chownSessionCredentialEntries(credentialsRoot, sessionId, delivered);
  return delivered.length > 0;
}

const CLAUDE_SESSION_STATE_SUBPATHS: readonly string[] = [
  "projects",
  "sessions",
  "history.jsonl",
];

const CODEX_SESSION_STATE_SUBPATHS: readonly string[] = [
  "sessions",
  "archived_sessions",
  "history.jsonl",
];

const GROK_SESSION_STATE_SUBPATHS: readonly string[] = ["sessions"];

// The Antigravity token sits BESIDE its state inside antigravity-cli/, so the
// preserved entries are paths one level deeper. settings.json is deliberately
// absent: the adapter derives it at every spawn.
const ANTIGRAVITY_SESSION_STATE_SUBPATHS: readonly string[] = [
  "antigravity-cli/conversations",
  "antigravity-cli/brain",
  "antigravity-cli/conversation_summaries.db",
  "antigravity-cli/mcp",
  "antigravity-cli/plugin_data",
  "antigravity-cli/cache",
  "antigravity-cli/log",
];

// Shared by leak repair and account replacement; keep auth/config out of state merges.
export const SUBTREE_STATE_SUBPATHS: Readonly<Record<string, readonly string[]>> = {
  ".claude": CLAUDE_SESSION_STATE_SUBPATHS,
  ".codex": CODEX_SESSION_STATE_SUBPATHS,
  ".grok": GROK_SESSION_STATE_SUBPATHS,
  ".gemini": ANTIGRAVITY_SESSION_STATE_SUBPATHS,
  ".local/share/opencode": ["shipit-data", "opencode.db", "opencode.db-wal", "opencode.db-shm", "storage", "snapshot"],
  // The ChatGPT projection in shipit-account is disposable and never merged.
  ".local/share/opencode2": ["shipit-data", "shipit-state", "shipit-config"],
};

const CREDENTIALS_MOUNT_PREFIX = "/credentials/";

/**
 * Root-RELATIVE remainders, not bare filenames: a token can sit more than one
 * level below its declared root (`.gemini/antigravity-cli/…`), and every caller
 * path.joins the result onto a subtree root. A bare-filename match made such a
 * token invisible to orphan discovery and leak repair.
 */
function tokenFileNamesForSubtree(rel: string): string[] {
  const prefix = `${rel}/`;
  const names: string[] = [];
  for (const files of Object.values(AGENT_TOKEN_FILES)) {
    for (const file of files ?? []) {
      if (!file.startsWith(prefix)) continue;
      const remainder = file.slice(prefix.length);
      if (remainder.length > 0 && !names.includes(remainder)) names.push(remainder);
    }
  }
  return names;
}

// Orphans can belong to renamed/deleted accounts, not just the current source root.
function discoverOrphanBases(
  credentialsRoot: string,
  sessionDir: string,
  agentId: AgentId,
  sourceRoot: string,
): string[] {
  const sourceRelToCredentials = path.relative(credentialsRoot, sourceRoot);
  const expectedBase =
    sourceRelToCredentials
      && sourceRelToCredentials !== ""
      && !sourceRelToCredentials.startsWith("..")
      && !path.isAbsolute(sourceRelToCredentials)
      ? sourceRelToCredentials
      : null;

  const bases: string[] = expectedBase ? [expectedBase] : [];

  const entries = withTreeDir(sessionDir, path.join(PROVIDER_ACCOUNTS_SUBDIR, agentId), (dir) =>
    fs.readdirSync(dir, { withFileTypes: true })) ?? [];
  const discovered = entries
    .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
    .map((entry) => path.join(PROVIDER_ACCOUNTS_SUBDIR, agentId, entry.name))
    .sort();
  for (const base of discovered) {
    if (!bases.includes(base)) bases.push(base);
  }
  return bases;
}

/** Relative to the session's directory. One agent's accounts only: another's hold state it has yet to recover. */
function orphanRootFor(relBase: string): string | null {
  const [first, second] = path.normalize(relBase).split(path.sep);
  if (!first || first === ".") return null;
  return first === PROVIDER_ACCOUNTS_SUBDIR && second ? path.join(first, second) : first;
}

function removeOrphanRoot(sessionDir: string, orphanRoot: string): void {
  withTreeDir(sessionDir, path.dirname(orphanRoot), (dir) => {
    fs.rmSync(path.join(dir, path.basename(orphanRoot)), { recursive: true, force: true });
  });
  if (path.dirname(orphanRoot) === ".") return;
  try {
    fs.rmdirSync(path.join(sessionDir, path.dirname(orphanRoot)));
  } catch {
    // Another agent's orphans are still there.
  }
}

interface Orphan {
  /** Relative to the session's directory. */
  rel: string;
  root: string | null;
  /** Its token may become the session's. Otherwise nothing shows whose it is, and it is set aside. */
  restoresToken: boolean;
}

/**
 * In the session, a token of unknown owner would be published as the selected account's. Throws, so
 * that nothing is merged, when one could not be set aside.
 */
function quarantineOrphanTokens(
  sourceRoot: string,
  sessionDir: string,
  orphans: readonly Orphan[],
  rel: string,
): void {
  for (const orphan of orphans) {
    if (orphan.restoresToken) continue;
    for (const name of tokenFileNamesForSubtree(rel)) {
      const token = path.join(orphan.rel, name);
      // Under the orphan's own path, so that the copies of one account do not push out another's.
      const kept = withTreeFile(sessionDir, token, (file) => quarantineTokenCopy(sourceRoot, token, file));
      if (kept === false) throw new Error(`could not set aside ${path.join(sessionDir, token)}`);
      // A link that leads nowhere goes too: the merge can bring its target into being.
      if (kept === null && treeEntry(sessionDir, token) !== "linked") continue;
      withTreeDir(sessionDir, path.dirname(token), (dir) => { fs.rmSync(path.join(dir, path.basename(token)), { force: true }); });
    }
  }
}

function mergeOrphans(
  sessionDir: string,
  orphans: readonly Orphan[],
  rel: string,
): OrphanMergeResult {
  const combined: OrphanMergeResult = { preserved: false, failed: false };
  for (const orphan of orphans) {
    const merge = mergeOrphanState(sessionDir, orphan.rel, rel, orphan.restoresToken);
    if (merge.preserved) combined.preserved = true;
    if (merge.failed) combined.failed = true;
  }
  return combined;
}

// Layout only: never reads a conversation file and never decides the session's resume id. True when it wrote something.
function materializeLeakedSubtreeSymlinks(
  credentialsRoot: string,
  sessionDir: string,
  agentId: AgentId,
  sourceRoot: string,
): boolean {
  let aCaseFired = false;
  const orphanRootsToRemove = new Set<string>();
  // For all of them: a link that is not followed can lead into any account's orphan.
  let keepOrphans = false;

  // A session without any of the agent's files is not repaired. One that has some also gets those it
  // lacks, because the cleanup below takes an account's whole orphan.
  const holdsAny = AGENT_CREDENTIAL_PATHS[agentId].some((rel) =>
    fs.lstatSync(path.join(sessionDir, rel), { throwIfNoEntry: false }));
  if (!holdsAny) return false;

  const orphanBases = discoverOrphanBases(credentialsRoot, sessionDir, agentId, sourceRoot);

  for (const rel of AGENT_CREDENTIAL_PATHS[agentId]) {
    if (withTreeDir(sessionDir, path.dirname(rel), () => true) === null) continue;
    const dst = path.join(sessionDir, rel);
    const dstStat = fs.lstatSync(dst, { throwIfNoEntry: false });

    const orphans: Orphan[] = [];
    const addOrphan = (orphanRel: string, root: string | null, restoresToken: boolean): void => {
      if (orphans.some((orphan) => path.normalize(orphan.rel) === path.normalize(orphanRel))) return;
      const entry = treeEntry(sessionDir, orphanRel);
      if (entry === "linked") keepOrphans = true;
      if (entry === "present") orphans.push({ rel: orphanRel, root, restoresToken });
    };
    let isSymlinkLeak = false;

    if (dstStat?.isSymbolicLink()) {
      isSymlinkLeak = true;
      const relativeFromVolume = leakedLinkTarget(credentialsRoot, fs.readlinkSync(dst));
      if (relativeFromVolume) {
        addOrphan(relativeFromVolume, orphanRootFor(relativeFromVolume), true);
      }
    }
    // Cleanup takes every account of this agent, so a leaked link must not hide the others' state.
    // A real destination may already contain new CLI state; do not recopy the baseline.
    if (!isSymlinkLeak || SUBTREE_STATE_SUBPATHS[rel]) {
      for (const base of orphanBases) {
        addOrphan(path.join(base, rel), orphanRootFor(base), dstStat !== undefined && !isSymlinkLeak);
      }
    }

    for (const orphan of orphans) {
      if (orphan.root) orphanRootsToRemove.add(orphan.root);
    }

    if (!isSymlinkLeak && orphans.length === 0) {
      // Key-billed sessions use environment credentials and can have empty subtrees.
      const tokenNames = tokenFileNamesForSubtree(rel);
      if (
        tokenNames.length > 0
        && sourceRoot !== credentialsRoot
        && dstStat?.isDirectory()
        && !tokenNames.some((name) => fs.existsSync(path.join(dst, name)))
      ) {
        console.warn(
          `[session-credentials] ${sessionDir}: ${rel} has no token file (looked for ${tokenNames.join(", ")}) `
            + `and no orphan to recover one from — this session will fail authentication until its credentials `
            + `are reprovisioned (source root ${sourceRoot})`,
        );
      }
      continue;
    }

    // Orphans that stay are merged on every repair, and would undo each later change to this file.
    if (rel === ".claude.json" && keepOrphans && dstStat && !isSymlinkLeak) continue;

    const orphanPathsNote = orphans.map((orphan) => path.join(sessionDir, orphan.rel)).join(", ") || null;

    quarantineOrphanTokens(sourceRoot, sessionDir, orphans, rel);
    if (isSymlinkLeak) {
      // Node 24.13.0 needs recursive:true to remove a directory symlink without EISDIR.
      fs.rmSync(dst, { force: true, recursive: true });
      copyIntoTree(path.join(sourceRoot, rel), sessionDir, rel);
      const merge = mergeOrphans(sessionDir, orphans, rel);
      if (merge.failed) keepOrphans = true;
      console.log(
        `[session-credentials] repaired leaked symlink in ${sessionDir}: ${rel}${describeMerge(merge, orphanPathsNote)}`,
      );
    } else {
      const merge = mergeOrphans(sessionDir, orphans, rel);
      if (merge.failed) keepOrphans = true;
      console.log(
        `[session-credentials] recovered orphaned history in ${sessionDir}: ${rel} (no leaked symlink, but ${orphanPathsNote} present)${describeMerge(merge, orphanPathsNote)}`,
      );
    }

    aCaseFired = true;
  }

  if (aCaseFired) {
    for (const orphanRoot of orphanRootsToRemove) {
      if (keepOrphans) {
        console.warn(
          `[session-credentials] keeping orphan ${orphanRoot}: some conversation state could not be preserved (an orphan can hold the only copy)`,
        );
        continue;
      }
      try {
        removeOrphanRoot(sessionDir, orphanRoot);
      } catch (err) {
        console.warn(`[session-credentials] failed to drop orphan ${orphanRoot}:`, err);
      }
    }
  }
  return aCaseFired;
}

interface OrphanMergeResult {
  preserved: boolean;
  failed: boolean;
}

function describeMerge(merge: OrphanMergeResult, orphanPath: string | null): string {
  if (!orphanPath) return "";
  if (merge.failed) {
    return merge.preserved
      ? ` (orphan PARTIALLY merged from ${orphanPath}; kept — some state could not be preserved)`
      : ` (orphan NOT merged from ${orphanPath}; kept — nothing could be preserved)`;
  }
  return merge.preserved
    ? ` (orphan merged from ${orphanPath})`
    : ` (orphan at ${orphanPath} held no conversation state)`;
}

function mergeOrphanState(
  sessionDir: string,
  orphanRel: string,
  rel: string,
  restoresToken: boolean,
): OrphanMergeResult {
  const orphanPath = path.join(sessionDir, orphanRel);
  const stateSubpaths = SUBTREE_STATE_SUBPATHS[rel];
  if (stateSubpaths) {
    const result: OrphanMergeResult = { preserved: false, failed: false };
    for (const sub of stateSubpaths) {
      try {
        const found = mergeWithinTree(
          sessionDir,
          path.join(orphanRel, sub),
          path.join(rel, sub),
          // OpenCode projections are disposable; repair carries state only.
          (name) => rel !== ".local/share/opencode" || !["auth.json", ".shipit-openai-account.json"].includes(name),
        );
        if (found) result.preserved = true;
      } catch (err) {
        result.failed = true;
        console.warn(`[session-credentials] failed to merge orphan ${path.join(orphanPath, sub)}:`, err);
      }
    }
    // The orphan may hold the only token after its account root was deleted.
    for (const name of restoresToken ? tokenFileNamesForSubtree(rel) : []) {
      const dstToken = path.join(rel, name);
      if (withTreeFile(sessionDir, dstToken, () => true) !== null) continue;
      try {
        const restored = withTreeFile(sessionDir, path.join(orphanRel, name), (file) => {
          copyFileIntoTree(file, sessionDir, dstToken);
          return true;
        });
        if (!restored) continue;
        result.preserved = true;
        console.log(
          `[session-credentials] restored missing ${rel}/${name} from orphan ${orphanPath}`,
        );
      } catch (err) {
        result.failed = true;
        console.warn(`[session-credentials] failed to restore ${path.join(orphanPath, name)}:`, err);
      }
    }
    return result;
  }
  if (rel === ".claude.json") {
    try {
      const orphanContent = readTreeFile(sessionDir, orphanRel);
      const dstContent = withTreeFile(sessionDir, rel, (file) => fs.readFileSync(file));
      if (!dstContent || !orphanContent.equals(dstContent)) {
        writeTreeFile(sessionDir, rel, orphanContent);
      }
      return { preserved: true, failed: false };
    } catch (err) {
      console.warn(`[session-credentials] failed to merge orphan .claude.json from ${orphanPath}:`, err);
      return { preserved: false, failed: true };
    }
  }
  console.warn(
    `[session-credentials] no merge strategy for orphan subtree ${rel} at ${orphanPath}; keeping it rather than deleting unknown state`,
  );
  return { preserved: false, failed: true };
}

export function agentTokenFilePaths(
  credentialsRoot: string,
  sessionId: string,
  agentId: AgentId,
): string[] {
  const files = AGENT_TOKEN_FILES[agentId];
  if (!files) return [];
  const sessionDir = perSessionCredentialsDir(credentialsRoot, sessionId);
  return files.map((rel) => path.join(sessionDir, rel));
}

// Avoid sync-back/chown on non-token writes; sync-back must still repeat the freshness check.
export function sessionTokenIsAheadOfSource(
  credentialsRoot: string,
  sessionId: string,
  agentId: AgentId,
  accountId?: string,
): boolean {
  const files = AGENT_TOKEN_FILES[agentId];
  if (!files) return false;
  const sourceRoot = accountId
    ? providerAccountCredentialRoot(credentialsRoot, agentId, accountId)
    : credentialsRoot;
  const freshness = TOKEN_FRESHNESS[agentId] ?? (() => null);
  const sessionDir = perSessionCredentialsDir(credentialsRoot, sessionId);
  for (const rel of files) {
    let sessionReading: TokenFreshnessReading;
    let sourceReading: TokenFreshnessReading;
    try {
      sessionReading = classifySessionToken(agentId, freshness, sessionDir, rel);
      if (sessionReading.kind !== "ordered") continue;
      sourceReading = classifyTokenFreshness(agentId, "source", freshness, path.join(sourceRoot, rel));
    } catch {
      continue;
    }
    // Turn-end sync-back reports refusals; this per-file-change probe stays silent.
    if (sourceReading.kind === "unorderable") continue;
    if (sourceReading.kind === "absent" && accountId !== undefined) continue;
    if (sourceReading.kind === "ordered" && sessionReading.at <= sourceReading.at) continue;
    return true;
  }
  return false;
}

export function syncAgentTokenBack(
  credentialsRoot: string,
  sessionId: string,
  agentId: AgentId,
): void {
  // Publishing an account token to the flat root also creates a false legacy migration.
  const holder = requireSessionAccountMarker(credentialsRoot, sessionId)[agentId];
  if (holder !== undefined) {
    logWriteBackOutcome(
      "refused",
      { sessionId, agentId, target: "flat-root", holder, reason: "subtree-holds-account" },
      `refusing ${agentId} token write-back for ${sessionId} to the flat root: `
        + `the subtree holds account ${holder}`,
    );
    return;
  }
  syncAgentTokenBackToRoot(credentialsRoot, sessionId, agentId, credentialsRoot);
}

interface ProviderTokenWriteBackOptions {
  // Only the session's resolved turn route can repair a missing account marker.
  sessionOwnRoute?: boolean;
}

function logWriteBackOutcome(
  outcome: "repaired" | "refused",
  fields: { sessionId: string; agentId: AgentId; target: string; holder: string | undefined; reason: string },
  prose: string,
): void {
  console.warn(
    `[session-credentials] write-back=${outcome} session=${fields.sessionId} agent=${fields.agentId} `
      + `target=${fields.target} holder=${fields.holder ?? "none"} reason=${fields.reason} — ${prose}`,
  );
}

// An account's source is missing while a sign-in runs and after a sign-out. A replica holds the
// credential that was removed, so it must not refill the source (docs/153).
function refuseAbsentAccountSource(sessionId: string, agentId: AgentId, accountId: string, replica: string): void {
  logWriteBackOutcome(
    "refused",
    { sessionId, agentId, target: `account:${accountId}`, holder: accountId, reason: "source-absent" },
    `refusing to publish ${replica} to account ${accountId}: the account holds no credential `
      + `(a sign-in in progress, or a sign-out)`,
  );
}

export function syncProviderAccountTokenBack(
  credentialsRoot: string,
  sessionId: string,
  agentId: AgentId,
  accountId: string,
  opts?: ProviderTokenWriteBackOptions,
): void {
  // Check ownership before freshness; a newer token may belong to another account.
  const holder = requireSessionAccountMarker(credentialsRoot, sessionId)[agentId];
  if (holder !== accountId) {
    const repairable = holder === undefined && opts?.sessionOwnRoute === true;
    if (!repairable) {
      logWriteBackOutcome(
        "refused",
        {
          sessionId, agentId, target: `account:${accountId}`, holder,
          reason: holder === undefined ? "no-recorded-account" : "other-account",
        },
        `refusing ${agentId} token write-back for ${sessionId} to account ${accountId}: `
          + `the subtree holds ${holder ?? "no recorded account"}`,
      );
      return;
    }
    logWriteBackOutcome(
      "repaired",
      { sessionId, agentId, target: `account:${accountId}`, holder, reason: "lost-marker" },
      `repairing lost ${agentId} account marker for ${sessionId}: recording ${accountId} `
        + `(the session's own turn route) and publishing its rotation`,
    );
    writeSessionAccountMarker(credentialsRoot, sessionId, agentId, accountId);
  }
  syncAgentTokenBackToRoot(
    credentialsRoot,
    sessionId,
    agentId,
    providerAccountCredentialRoot(credentialsRoot, agentId, accountId),
    accountId,
  );
}

function syncAgentTokenBackToRoot(
  credentialsRoot: string,
  sessionId: string,
  agentId: AgentId,
  sourceRoot: string,
  accountId?: string,
): void {
  const files = AGENT_TOKEN_FILES[agentId];
  if (!files) return;
  const freshness = TOKEN_FRESHNESS[agentId] ?? (() => null);
  const sessionDir = perSessionCredentialsDir(credentialsRoot, sessionId);
  // One descriptor for the check and the copy, so another file cannot take the judged one's place.
  const publish = (rel: string, opened: string): void => {
    const sessionFile = path.join(sessionDir, rel);
    const sessionReading = classifyTokenFreshness(agentId, "replica", freshness, opened);
    if (sessionReading.kind === "absent") return;
    if (sessionReading.kind === "unorderable") {
      logUnorderableToken(
        "stranded-rotation",
        { sessionId, agentId, direction: "sync-back", file: sessionFile },
        `not publishing this session's token to ${sourceRoot}: ${UNORDERABLE_HINT}`,
      );
      return;
    }
    const sourceFile = path.join(sourceRoot, rel);
    const sourceReading = classifyTokenFreshness(agentId, "source", freshness, sourceFile);
    if (sourceReading.kind === "unorderable") {
      logUnorderableToken(
        "refused-publish",
        { sessionId, agentId, direction: "sync-back", file: sourceFile },
        `refusing to overwrite the source credential with ${sessionFile}: ${UNORDERABLE_HINT}`,
      );
      return;
    }
    if (sourceReading.kind === "absent" && accountId !== undefined) {
      refuseAbsentAccountSource(sessionId, agentId, accountId, sessionFile);
      return;
    }
    if (sourceReading.kind === "ordered" && sessionReading.at <= sourceReading.at) return;
    atomicCopyFile(opened, sourceFile);
  };
  for (const rel of files) withTreeFile(sessionDir, rel, (opened) => { publish(rel, opened); });
}

// Keep quarantined tokens outside provisioned subtrees so new sessions do not inherit them.
const STRANDED_TOKEN_SUBDIR = ".shipit-stranded-tokens";

const STRANDED_TOKEN_KEEP = 5;

// A refused publish can still hold the only live token. Delete only after successful rescue.
function quarantineTokenCopy(targetRoot: string, rel: string, sourceFile: string): boolean {
  const flat = rel.replaceAll("/", "_");
  // UUID suffix prevents same-millisecond releases from overwriting each other's rescue.
  const alreadyStamped = isStrandedCredential(flat);
  const base = alreadyStamped ? flat.slice(0, flat.lastIndexOf(STRANDED_CREDENTIAL_MARKER)) : flat;
  const stamped = alreadyStamped ? flat : `${flat}${STRANDED_CREDENTIAL_MARKER}${Date.now()}`;
  const quarantined = path.join(targetRoot, STRANDED_TOKEN_SUBDIR, `${stamped}-${randomUUID().slice(0, 8)}`);
  try {
    atomicCopyFile(sourceFile, quarantined);
    fs.chmodSync(quarantined, 0o600);
    console.warn(`[session-credentials] quarantined unpublishable token at ${quarantined}`);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    console.warn(`[session-credentials] failed to quarantine ${sourceFile} at ${quarantined}: ${reason}`);
    return false;
  }
  pruneStrandedTokens(targetRoot, base);
  return true;
}

function isStrandedCredential(flat: string): boolean {
  const at = flat.lastIndexOf(STRANDED_CREDENTIAL_MARKER);
  return at >= 0 && isStrandedCredentialOf(flat, flat.slice(0, at));
}

function pruneStrandedTokens(targetRoot: string, flat: string): void {
  const dir = path.join(targetRoot, STRANDED_TOKEN_SUBDIR);
  try {
    const mine = fs.readdirSync(dir).filter((n) => n.startsWith(`${flat}${STRANDED_CREDENTIAL_MARKER}`)).sort();
    for (const stale of mine.slice(0, Math.max(0, mine.length - STRANDED_TOKEN_KEEP))) {
      fs.rmSync(path.join(dir, stale), { force: true });
    }
  } catch {
    // Unreadable directory — leave the pile alone.
  }
}

// Adapter quarantines may be inside the home that cleanup will delete.
function rescueAdapterQuarantines(targetRoot: string, sessionDir: string, homeRel: string, rel: string): boolean {
  const base = path.basename(rel);
  const entries = withTreeDir(sessionDir, path.join(homeRel, path.dirname(rel)), (dir) => fs.readdirSync(dir)) ?? [];
  let allRescued = true;
  for (const entry of entries) {
    if (!isStrandedCredentialOf(entry, base)) continue;
    const found = path.join(path.dirname(rel), entry);
    const rescued = withTreeFile(sessionDir, path.join(homeRel, found), (file) => quarantineTokenCopy(targetRoot, found, file));
    if (rescued === false) allRescued = false;
  }
  return allRescued;
}

/**
 * `homeRel` is the spawn home below the session's credentials. Caller must use the provisioning
 * account ID and keep the home if this returns false or throws.
 */
export function syncSubAgentSpawnHomeTokenBack(
  credentialsRoot: string,
  sessionId: string,
  homeRel: string,
  agentId: AgentId,
  accountId?: string,
): boolean {
  const files = AGENT_TOKEN_FILES[agentId];
  if (!files) return true;
  const freshness = TOKEN_FRESHNESS[agentId] ?? (() => null);
  const targetRoot = accountId
    ? providerAccountCredentialRoot(credentialsRoot, agentId, accountId)
    : credentialsRoot;
  let safeToDelete = true;
  const sessionDir = perSessionCredentialsDir(credentialsRoot, sessionId);
  const publish = (rel: string, opened: string): void => {
    const spawnFile = path.join(sessionDir, homeRel, rel);
    const spawnReading = classifyTokenFreshness(agentId, "replica", freshness, opened);
    if (spawnReading.kind === "absent") return;
    const targetFile = path.join(targetRoot, rel);
    if (spawnReading.kind === "unorderable") {
      logUnorderableToken(
        "stranded-rotation",
        { sessionId, agentId, direction: "sync-back", file: spawnFile },
        `not publishing this spawn home's token to ${targetRoot}: ${UNORDERABLE_HINT}`,
      );
      if (!quarantineTokenCopy(targetRoot, rel, opened)) safeToDelete = false;
      return;
    }
    const targetReading = classifyTokenFreshness(agentId, "source", freshness, targetFile);
    if (targetReading.kind === "unorderable") {
      logUnorderableToken(
        "refused-publish",
        { sessionId, agentId, direction: "sync-back", file: targetFile },
        `refusing to overwrite the source credential with ${spawnFile}: ${UNORDERABLE_HINT}`,
      );
      if (!quarantineTokenCopy(targetRoot, rel, opened)) safeToDelete = false;
      return;
    }
    if (targetReading.kind === "absent" && accountId !== undefined) {
      refuseAbsentAccountSource(sessionId, agentId, accountId, spawnFile);
      return;
    }
    if (targetReading.kind === "ordered" && spawnReading.at <= targetReading.at) return;
    try {
      atomicCopyFile(opened, targetFile);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      console.warn(`[session-credentials] failed to publish ${spawnFile} to ${targetFile}: ${reason}`);
      if (!quarantineTokenCopy(targetRoot, rel, opened)) safeToDelete = false;
    }
  };
  for (const rel of files) {
    if (!rescueAdapterQuarantines(targetRoot, sessionDir, homeRel, rel)) safeToDelete = false;
    withTreeFile(sessionDir, path.join(homeRel, rel), (opened) => { publish(rel, opened); });
  }
  return safeToDelete;
}
