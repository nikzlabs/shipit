import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import fsp, { type FileHandle } from "node:fs/promises";
import path from "node:path";
import { resolveShipitConfig, DEFAULT_DEP_DIRS } from "../shared/shipit-config.js";
import { identityForPath, sessionDirFor, type SessionIdentity } from "../shared/session-identity.js";
import { resolveGitTreeUid, type GitTreeUidDeps } from "../shared/git-tree-uid.js";
import { walkTree } from "./tree-walk.js";
import { EGRESS_RESOLVER_UID } from "./egress-dns.js";
import { EGRESS_PROXY_UID } from "./egress-proxy-install.js";

// Firewall owner-match exempts these UIDs; workloads must never inherit those exemptions.
export const RESERVED_EGRESS_UIDS: readonly number[] = [EGRESS_RESOLVER_UID, EGRESS_PROXY_UID];

export class ReservedWorkerUidError extends Error {
  constructor(readonly uid: number) {
    super(
      `[session-worker-uid] Refusing to start: SHIPIT_SESSION_WORKER_UID=${uid} is a reserved ` +
        `egress-sidecar UID (${EGRESS_RESOLVER_UID}=DNS resolver, ${EGRESS_PROXY_UID}=SNI proxy). ` +
        `The netns firewall exempts those UIDs from the controls that name them, so every agent, ` +
        `and plugin workload would silently escape ${uid === EGRESS_RESOLVER_UID
          ? "the DNS lock"
          : "the :443 SNI redirect"} in contained sessions. Set SHIPIT_SESSION_WORKER_UID to a ` +
        `non-root UID outside ${RESERVED_EGRESS_UIDS.join("/")} (the deployment files use 1000). ` +
        `Ownership follows on its own: the entrypoint's handoff marker (.shipit-uid-*, ` +
        `docker/session-worker/entrypoint.sh) carries the UID, so each session re-chowns once the next time ` +
        `its container is CREATED. Containers already running under ${uid} are adopted as-is on ` +
        `restart and keep that UID — archive or reset those sessions to retire them.`,
    );
    this.name = "ReservedWorkerUidError";
  }
}

// A reserved UID must throw: the entrypoint would still use the raw value if we returned null.
export function sessionWorkerUid(): number | null {
  const raw = process.env.SHIPIT_SESSION_WORKER_UID;
  if (!raw) return null;
  const n = Number.parseInt(raw, 10);
  if (!Number.isInteger(n) || n < 0) return null;
  if (RESERVED_EGRESS_UIDS.includes(n)) throw new ReservedWorkerUidError(n);
  return n;
}

export function assertWorkerUidNotReserved(): void {
  sessionWorkerUid();
}

// Sessions share a primary GID for dependency caches; their 0700 roots isolate private files.
// spawn({uid, gid}) does not initialize supplementary groups.
export function sessionWorkerGid(): number | null {
  return sessionWorkerUid();
}

export function identityForSession(sessionId: string): SessionIdentity | null {
  const dir = sessionDirFor(sessionId);
  return dir === null ? identityForTarget("") : identityForTarget(dir);
}

export function identityForTarget(targetPath: string): SessionIdentity | null {
  const owner = identityForPath(targetPath);
  if (owner !== null) return owner;
  const uid = sessionWorkerUid();
  return uid === null ? null : { uid, gid: uid };
}

// The 0700 root blocks other sessions regardless of the modes of files inside it.
export function sealSessionDir(sessionDir: string, identity: SessionIdentity): boolean {
  try {
    fs.chownSync(sessionDir, identity.uid, identity.gid);
    fs.chmodSync(sessionDir, 0o700);
    return true;
  } catch (err) {
    console.warn(`[session-worker-uid] could not seal session dir ${sessionDir}:`, err);
    return false;
  }
}

export function sealDirMode(dir: string): void {
  if (sessionWorkerGid() === null) return;
  try {
    fs.chmodSync(dir, 0o700);
  } catch (err) {
    console.warn(`[session-worker-uid] could not seal mode on ${dir}:`, err);
  }
}

// Overlay copy-up preserves lower ownership and mode, so shared bases need group write.
export function shareTreeWithAllSessions(targetPath: string): void {
  const gid = sessionWorkerGid();
  if (gid === null) return;
  shareRecursive(targetPath, gid);
}

// Repair existing caches once per GID. A changed repair needs a marker version bump.
// Use beside for overlay bases so the marker does not appear in the user's dependencies.
export function shareTreeOnce(targetPath: string, opts: { beside?: boolean } = {}): void {
  const gid = sessionWorkerGid();
  if (gid === null) return;
  const marker = opts.beside
    ? `${targetPath}${SHARED_GID_MARKER_PREFIX}${gid}`
    : path.join(targetPath, `${SHARED_GID_MARKER_PREFIX}${gid}`);
  try {
    if (fs.existsSync(marker)) return;
  } catch {
    return;
  }
  shareRecursive(targetPath, gid);
  try {
    fs.writeFileSync(marker, "");
    fs.chmodSync(marker, 0o664);
    fs.lchownSync(marker, fs.lstatSync(marker).uid, gid);
  } catch (err) {
    console.warn(`[session-worker-uid] shared-gid marker write failed for ${targetPath}:`, err);
  }
}

const SHARED_GID_MARKER_PREFIX = ".shipit-shared-gid-";

// Contents need a separate recursive pass; the entrypoint prunes shared mounts.
export function shareWithAllSessions(targetPath: string): void {
  const gid = sessionWorkerGid();
  if (gid === null) return;
  shareOne(targetPath, gid);
}

function shareOne(p: string, gid: number): fs.Stats | null {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(p);
  } catch {
    return null;
  }
  try {
    fs.lchownSync(p, stat.uid, gid);
  } catch (err) {
    console.warn(`[session-worker-uid] group share failed for ${p}:`, err);
  }
  addGroupWrite(p, stat);
  return stat;
}

/** Null when there is nothing to change. */
function groupWriteMode(stat: fs.Stats): number | null {
  // chmod follows symlinks and could change a file outside this tree.
  if (stat.isSymbolicLink()) return null;
  const mode = stat.mode & 0o7777;
  const next = stat.isDirectory() ? mode | 0o2070 : mode | 0o060;
  return next === mode ? null : next;
}

function addGroupWrite(p: string, stat: fs.Stats): void {
  const next = groupWriteMode(stat);
  if (next === null) return;
  try {
    fs.chmodSync(p, next);
  } catch (err) {
    console.warn(`[session-worker-uid] group-write chmod failed for ${p}:`, err);
  }
}

const DEFAULT_ACL_ARGS = ["-d", "-m", "g::rwx", "--"];

// Setgid preserves the group, not group write. Default ACLs also cover future service files.
export function applyDefaultGroupAcl(dirs: readonly string[]): void {
  try {
    execFileSync("setfacl", [...DEFAULT_ACL_ARGS, ...dirs], { stdio: "ignore" });
  } catch (err) {
    warnAclRefused(dirs.length, dirs.length, getErrorText(err));
  }
}

function getErrorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function warnAclRefused(refused: number, total: number, firstError: string): void {
  console.warn(
    `[session-worker-uid] default-ACL pass failed for ${refused} of ${total} directories — `
    + "what a foreign-uid Compose service creates in those will not be group-writable "
    + `(docs/271 §3): ${firstError}`,
  );
}

const DEFAULT_ACL_BATCH = 256;

type DefaultAclRunner = (dirs: readonly FileHandle[]) => Promise<void>;

// setfacl follows a link in its arguments, so it gets the open directories and not their names.
function spawnSetfacl(dirs: readonly FileHandle[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const firstFd = 3;
    const child = spawn(
      "setfacl",
      [...DEFAULT_ACL_ARGS, ...dirs.map((_, i) => `/proc/self/fd/${firstFd + i}`)],
      { stdio: ["ignore", "ignore", "ignore", ...dirs.map((dir) => dir.fd)] },
    );
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`setfacl exited with ${code ?? "a signal"}`));
    });
  });
}

/** Never throws: a walk that stopped here would leave its other directories open. */
async function closeDir(dir: FileHandle): Promise<void> {
  try {
    await dir.close();
  } catch (err) {
    console.warn("[session-worker-uid] could not close a directory:", err);
  }
}

/** Gives each added directory the default group ACL, in batches. */
export class DefaultGroupAclPass {
  private batch: FileHandle[] = [];
  private total = 0;
  private refused = 0;
  private firstError = "";
  private toolMissing = false;

  constructor(private readonly run: DefaultAclRunner = spawnSetfacl) {}

  /** Takes over `dir` and closes it. */
  async add(dir: FileHandle): Promise<void> {
    this.total += 1;
    this.batch.push(dir);
    if (this.batch.length >= DEFAULT_ACL_BATCH) await this.flush();
  }

  async finish(): Promise<void> {
    await this.flush();
    if (this.refused > 0) warnAclRefused(this.refused, this.total, this.firstError);
  }

  private async flush(): Promise<void> {
    const dirs = this.batch;
    if (dirs.length === 0) return;
    this.batch = [];
    try {
      if (this.toolMissing) this.refused += dirs.length;
      else await this.run(dirs);
    } catch (err) {
      this.refused += dirs.length;
      this.firstError ||= getErrorText(err);
      // Missing setfacl affects every batch; another failure affects only its batch.
      if ((err as NodeJS.ErrnoException).code === "ENOENT") this.toolMissing = true;
    } finally {
      await Promise.all(dirs.map(closeDir));
    }
  }
}

function shareRecursive(p: string, gid: number): void {
  const stat = shareOne(p, gid);
  if (!stat?.isDirectory()) return;
  let entries: string[];
  try {
    entries = fs.readdirSync(p);
  } catch {
    return;
  }
  for (const entry of entries) shareRecursive(path.join(p, entry), gid);
}

// Scan disk to include orphaned directories whose session rows are gone.
export function sealLegacySessionDirs(sessionsRoot: string): number {
  const gid = sessionWorkerGid();
  if (gid === null) return 0;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(sessionsRoot, { withFileTypes: true });
  } catch {
    return 0;
  }
  let sealed = 0;
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(sessionsRoot, entry.name);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(dir);
    } catch {
      continue;
    }
    if (stat.uid !== 0) continue;
    if (sealSessionDir(dir, { uid: gid, gid })) sealed += 1;
  }
  if (sealed > 0) {
    console.log(`[session-worker-uid] docs/270: sealed ${sealed} pre-existing session director${sealed === 1 ? "y" : "ies"} at the shared uid ${gid}`);
  }
  return sealed;
}

export function chownToSessionWorker(targetPath: string): void {
  const owner = identityForTarget(targetPath);
  if (owner === null) return;
  try {
    fs.lchownSync(targetPath, owner.uid, owner.gid);
  } catch (err) {
    console.warn(`[session-worker-uid] chown failed for ${targetPath}:`, err);
  }
}

// Do not use on git checkouts: object files can be hardlinked into a shared cache.
export function chownTreeToSessionWorker(
  targetPath: string,
  owner: SessionIdentity | null = identityForTarget(targetPath),
  /** Left out with everything below it. */
  exclude?: string,
): void {
  if (owner === null) return;
  chownRecursive(targetPath, owner, exclude);
}

export async function chownWorkspaceGitToSessionWorker(workspaceDir: string, deps?: GitTreeUidDeps): Promise<void> {
  const owner = resolveGitDirOwner(workspaceDir, deps);
  if (owner === null) return;
  await handOver(path.join(workspaceDir, ".git"), owner, gitMetadataRule);
}

// Prefer the identity orchestrator git actually uses; a recorded identity can disagree.
export function resolveGitDirOwner(
  workspaceDir: string,
  deps?: GitTreeUidDeps,
): SessionIdentity | null {
  const treeUid = deps ? resolveGitTreeUid(workspaceDir, deps) : resolveGitTreeUid(workspaceDir);
  if (treeUid !== null) return treeUid;
  return identityForTarget(workspaceDir);
}

export async function chownWorktreeToSessionWorker(workspaceDir: string, excludeRelDirs: string[] = []): Promise<void> {
  const owner = identityForTarget(workspaceDir);
  if (owner === null) return;
  const exclude = new Set<string>([".git", ...excludeRelDirs.map((d) => path.normalize(d))]);
  const acl = new DefaultGroupAclPass();
  await handOver(
    workspaceDir,
    owner,
    (rel) => (exclude.has(rel) ? LEAVE : { own: true, descend: true }),
    acl,
  );
  await acl.finish();
}

// Each half resolves its own identity: git's drop and the container UID can differ.
export async function handWorkspaceBackToWorker(workspaceDir: string): Promise<void> {
  await chownWorkspaceGitToSessionWorker(workspaceDir);
  let depDirs: string[];
  try {
    depDirs = resolveShipitConfig(workspaceDir).agent.depDirs;
  } catch {
    depDirs = [...DEFAULT_DEP_DIRS];
  }
  await chownWorktreeToSessionWorker(workspaceDir, depDirs);
}

// Include committed dependency directories: they become the plugin overlay's lower layer.
export async function handPluginCheckoutToWorker(checkoutDir: string): Promise<void> {
  await chownWorkspaceGitToSessionWorker(checkoutDir);
  await chownWorktreeToSessionWorker(checkoutDir);
}

// Use only a session's writable dep directory or overlay upperdir, never the shared lowerdir.
// Scan direct children and recurse only into trees whose ownership differs.
export function reconcileDepDirCacheOwnership(depDirPath: string): void {
  const owner = identityForTarget(depDirPath);
  if (owner === null) return;
  const rootStat = lstatOrNull(depDirPath);
  if (rootStat === null) return;
  // readdir would follow this link outside the session.
  if (rootStat.isSymbolicLink()) return;
  addGroupWrite(depDirPath, rootStat);
  let entries: string[];
  try {
    entries = fs.readdirSync(depDirPath);
  } catch {
    return;
  }
  for (const entry of entries) {
    const child = path.join(depDirPath, entry);
    const stat = lstatOrNull(child);
    if (stat === null) continue;
    if (stat.uid !== owner.uid || stat.gid !== owner.gid) {
      chownRecursive(child, owner);
      groupWriteRecursive(child);
    }
  }
}

function lstatOrNull(p: string): fs.Stats | null {
  try {
    return fs.lstatSync(p);
  } catch {
    return null;
  }
}

// Keep mode changes out of chownRecursive: its credential callers require private modes.
function groupWriteRecursive(p: string): void {
  const stat = lstatOrNull(p);
  if (stat === null) return;
  addGroupWrite(p, stat);
  if (!stat.isDirectory()) return;
  let entries: string[];
  try {
    entries = fs.readdirSync(p);
  } catch {
    return;
  }
  for (const entry of entries) groupWriteRecursive(path.join(p, entry));
}

interface HandOverStep {
  own: boolean;
  /** For a directory: visit its entries. */
  descend: boolean;
}

const LEAVE: HandOverStep = { own: false, descend: false };

type HandOverRule = (rel: string, isDirectory: boolean) => HandOverStep;

// Object data can be hardlinked to shared caches: chowning it changes the shared inode.
// Own directories so git can add and prune objects; existing data stays immutable and readable.
function gitMetadataRule(rel: string, isDirectory: boolean): HandOverStep {
  if (rel.startsWith("objects/")) return { own: isDirectory, descend: false };
  // LFS has two directory levels.
  if (rel.startsWith("lfs/objects/")) return { own: isDirectory, descend: isDirectory };
  return { own: true, descend: true };
}

/** An open directory, closed when its last entry is done. */
interface OpenDir {
  handle: FileHandle;
  entriesLeft: number;
}

interface HandOverItem {
  dir: OpenDir;
  name: string;
  /** Path below the root of the walk; "" for the root. */
  rel: string;
}

// Names an inode without opening it for I/O: safe on a FIFO, and it never follows a link with O_NOFOLLOW.
const O_PATH = 0o10000000;
const { O_RDONLY, O_DIRECTORY, O_NOFOLLOW } = fs.constants;

const boundTo = (handle: FileHandle): string => `/proc/self/fd/${handle.fd}`;

/**
 * Gives a tree in a session's reach to `owner`, off the event loop. The session can swap any entry
 * during the walk, so each step goes through an open directory and never follows a link. With `acl`
 * the tree also gets group write. What disappears during the walk is skipped.
 */
async function handOver(
  root: string,
  owner: SessionIdentity,
  rule: HandOverRule,
  acl?: DefaultGroupAclPass,
): Promise<void> {
  const visit = async (item: HandOverItem): Promise<HandOverItem[]> => {
    const at = path.join(boundTo(item.dir.handle), item.name);
    try {
      const stat = await fsp.lstat(at);
      const { own, descend } = rule(item.rel, stat.isDirectory());
      // An unneeded chown still writes the inode, and a pass over a whole checkout then waits for the disk.
      if (own && (stat.uid !== owner.uid || stat.gid !== owner.gid)) {
        try {
          await fsp.lchown(at, owner.uid, owner.gid);
        } catch (err) {
          warnUnlessGone("chown", root, item.rel, err);
        }
      }
      if (own && acl) await addGroupWriteAt(at, stat);
      if (!descend || !stat.isDirectory()) return [];
      return await openEntries(at, item.rel, own ? acl : undefined);
    } catch (err) {
      warnUnlessGone("ownership pass", root, item.rel, err);
      return [];
    } finally {
      item.dir.entriesLeft -= 1;
      if (item.dir.entriesLeft === 0) await closeDir(item.dir.handle);
    }
  };

  let parent: FileHandle;
  try {
    parent = await fsp.open(path.dirname(root), O_RDONLY | O_DIRECTORY);
  } catch (err) {
    warnUnlessGone("ownership pass", root, "", err);
    return;
  }
  await walkTree<HandOverItem>({ dir: { handle: parent, entriesLeft: 1 }, name: path.basename(root), rel: "" }, visit);
}

async function openEntries(at: string, rel: string, acl: DefaultGroupAclPass | undefined): Promise<HandOverItem[]> {
  const handle = await fsp.open(at, O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
  let names: string[] = [];
  try {
    if (acl) await acl.add(await fsp.open(boundTo(handle), O_RDONLY | O_DIRECTORY));
    names = await fsp.readdir(boundTo(handle));
  } finally {
    if (names.length === 0) await closeDir(handle);
  }
  const dir: OpenDir = { handle, entriesLeft: names.length };
  return names.map((name) => ({ dir, name, rel: rel === "" ? name : `${rel}/${name}` }));
}

async function addGroupWriteAt(at: string, stat: fs.Stats): Promise<void> {
  const next = groupWriteMode(stat);
  if (next === null) return;
  try {
    const handle = await fsp.open(at, O_PATH | O_NOFOLLOW);
    try {
      await fsp.chmod(boundTo(handle), next);
    } finally {
      await handle.close();
    }
  } catch (err) {
    warnUnlessGone("group-write chmod", at, "", err);
  }
}

function warnUnlessGone(what: string, root: string, rel: string, err: unknown): void {
  const { code } = err as NodeJS.ErrnoException;
  if (code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP") return;
  console.warn(`[session-worker-uid] ${what} failed for ${path.join(root, rel)}:`, err);
}

function chownRecursive(p: string, owner: SessionIdentity, exclude?: string): void {
  if (p === exclude) return;
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(p);
  } catch {
    return;
  }
  try {
    fs.lchownSync(p, owner.uid, owner.gid);
  } catch (err) {
    console.warn(`[session-worker-uid] chown failed for ${p}:`, err);
  }
  // lstat prevents traversal through symlinks.
  if (stat.isDirectory()) {
    let entries: string[];
    try {
      entries = fs.readdirSync(p);
    } catch {
      return;
    }
    for (const entry of entries) {
      chownRecursive(path.join(p, entry), owner, exclude);
    }
  }
}
