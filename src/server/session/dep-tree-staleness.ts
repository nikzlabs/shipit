// Compare npm's install record with the manifest lockfile to detect stale deps.
// No hidden lockfile (for example, after partial npm ci) means no comparison.
import fs from "node:fs";
import path from "node:path";
import { resolveShipitConfig } from "../shared/shipit-config.js";

export const HIDDEN_LOCKFILE = ".package-lock.json";
export const NPM_LOCKFILE = "package-lock.json";
export const MAX_REPORTED_MISMATCHES = 3;

export interface LockMismatch {
  packagePath: string;
  expected: string;
  found: string | null;
}

export interface StaleDepDir {
  depDir: string;
  mismatches: LockMismatch[];
}

export interface LockEntry {
  version?: unknown;
  resolved?: unknown;
  dev?: unknown;
  optional?: unknown;
  devOptional?: unknown;
  peer?: unknown;
  link?: unknown;
  extraneous?: unknown;
  inBundle?: unknown;
  os?: unknown;
  cpu?: unknown;
  libc?: unknown;
}

export function parsePackages(text: string): Record<string, LockEntry> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const packages = (parsed as { packages?: unknown }).packages;
  if (typeof packages !== "object" || packages === null || Array.isArray(packages)) return null;
  return packages as Record<string, LockEntry>;
}

// Apply exclusions to the manifest only; hidden lockfiles record installed files.
function isRequired(key: string, entry: LockEntry, treeHasDev: boolean): boolean {
  if (!key.startsWith("node_modules/")) return false;
  if (typeof entry.version !== "string" || entry.version.length === 0) return false;
  if (entry.link === true || entry.extraneous === true || entry.inBundle === true) return false;
  if (entry.optional === true || entry.devOptional === true || entry.peer === true) return false;
  if (entry.os !== undefined || entry.cpu !== undefined || entry.libc !== undefined) return false;
  if (entry.dev === true) return treeHasDev;
  return true;
}

const LOCKFILE_BYPASS_FLAGS = ["--no-package-lock", "--package-lock=false", "--package-lock-only"];

// A false substring match skips validation rather than rejecting a valid install.
export function bypassesLockfile(installCommands: string[]): boolean {
  return installCommands.some((cmd) => LOCKFILE_BYPASS_FLAGS.some((flag) => cmd.includes(flag)));
}

export function npmLockfileMismatches(
  lockfileText: string,
  hiddenLockfileText: string,
): LockMismatch[] | null {
  const required = parsePackages(lockfileText);
  const installed = parsePackages(hiddenLockfileText);
  if (required === null || installed === null) return null;

  // Missing workspace links can indicate a filtered install; skip the comparison.
  for (const [key, entry] of Object.entries(required)) {
    if (entry?.link === true && installed[key] === undefined) return null;
  }

  // Permit --omit=dev without parsing the install command.
  const treeHasDev = Object.values(installed).some((e) => e?.dev === true);

  const mismatches: LockMismatch[] = [];
  for (const [key, entry] of Object.entries(required)) {
    if (entry === null || typeof entry !== "object") continue;
    if (!isRequired(key, entry, treeHasDev)) continue;
    const expected = entry.version as string;
    const have = installed[key];
    const found = have && typeof have.version === "string" ? have.version : null;
    if (found !== expected) mismatches.push({ packagePath: key, expected, found });
  }
  return mismatches;
}

/** pnpm's virtual store, and its own record that it reconciled the tree beside it. */
const PNPM_VIRTUAL_STORE = ".pnpm";
const PNPM_INSTALL_STATE_PREFIX = ".pnpm-workspace-state";

/**
 * Declared pnpm dep dirs over which no install ran. A mounted base may be pruned of packages
 * with install-time builds (docs/276-shared-package-cache-integrity section 5), and a guarded
 * command such as `test -d node_modules || pnpm install` then leaves them missing at exit 0.
 * The signal is pnpm's state file, which the prune removes and every install writes, `--prod`
 * and filtered ones included; a comparison of package sets would reject those.
 */
export function unreconciledPnpmDepDirs(workspaceRoot: string): string[] {
  let depDirs: string[];
  try {
    depDirs = resolveShipitConfig(workspaceRoot).agent.depDirs;
  } catch {
    return [];
  }

  const out: string[] = [];
  for (const depDir of depDirs) {
    const root = path.join(workspaceRoot, depDir);
    // Only a pnpm tree is in scope; anything else has no state file to be missing.
    if (!fs.existsSync(path.join(root, PNPM_VIRTUAL_STORE, "lock.yaml"))) continue;
    let entries: string[];
    try {
      entries = fs.readdirSync(root);
    } catch {
      continue;
    }
    if (!entries.some((name) => name.startsWith(PNPM_INSTALL_STATE_PREFIX))) out.push(depDir);
  }
  return out;
}

export interface IncompleteDepDir {
  depDir: string;
  /** Recorded packages absent from disk; empty when npm left no record at all. */
  missing: string[];
}

// npm's linked strategy records paths under node_modules that it never creates there.
const NPM_LINKED_STORE = ".store";
const OTHER_PM_LOCKFILES = ["yarn.lock", "pnpm-lock.yaml", "bun.lock", "bun.lockb"];
const TOP_LEVEL_PACKAGE_KEY = /^node_modules\/((?:@[^/]+\/)?[^/@][^/]*)$/;

/**
 * Declared npm dep dirs the install marker can no longer vouch for (nikzlabs/shipit#3234). npm
 * deletes its record (`.package-lock.json`) and `.bin` first and writes them back last, so a run
 * killed part-way leaves a non-empty tree with no record; a tree WITH a record is whole only if
 * every package it lists is on disk. For the marker-skip path only: the post-install check
 * deliberately accepts an unrecorded tree (`staleDepDirs`). A path it cannot inspect is never
 * read as missing, so no healthy tree reinstalls on every start.
 */
export function incompleteNpmDepDirs(workspaceRoot: string): IncompleteDepDir[] {
  let depDirs: string[];
  try {
    depDirs = resolveShipitConfig(workspaceRoot).agent.depDirs;
  } catch {
    return [];
  }

  const incomplete: IncompleteDepDir[] = [];
  for (const depDir of depDirs) {
    if (path.posix.basename(depDir) !== "node_modules") continue;
    const projectDir = path.join(workspaceRoot, path.dirname(depDir));
    const treeDir = path.join(workspaceRoot, depDir);
    let lockText: string;
    let entries: string[];
    try {
      lockText = fs.readFileSync(path.join(projectDir, NPM_LOCKFILE), "utf8");
      entries = fs.readdirSync(treeDir);
    } catch {
      continue;
    }
    // An empty dir is classifyEmptyDepDirs' to judge.
    if (entries.length === 0 || entries.includes(NPM_LINKED_STORE)) continue;
    // A workspace member's tree is recorded, and reinstalled, at the workspace root.
    if (isWorkspaceMember(workspaceRoot, projectDir)) continue;

    let hiddenText: string;
    try {
      hiddenText = fs.readFileSync(path.join(treeDir, HIDDEN_LOCKFILE), "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") continue;
      if (npmLeftTreeUnrecorded(lockText, treeDir, projectDir)) incomplete.push({ depDir, missing: [] });
      continue;
    }
    const installed = parsePackages(hiddenText);
    if (installed === null) continue;
    const missing: string[] = [];
    let inspectable = true;
    for (const key of Object.keys(installed)) {
      if (!key.startsWith("node_modules/")) continue;
      const state = pathState(path.join(projectDir, key));
      if (state === "unknown") inspectable = false;
      if (state === "absent") missing.push(key);
    }
    if (inspectable && missing.length > 0) incomplete.push({ depDir, missing });
  }
  return incomplete;
}

function isWorkspaceMember(workspaceRoot: string, projectDir: string): boolean {
  const root = path.resolve(workspaceRoot);
  let dir = path.resolve(projectDir);
  while (dir !== root && dir.startsWith(root)) {
    dir = path.dirname(dir);
    let packages: Record<string, LockEntry> | null;
    try {
      packages = parsePackages(fs.readFileSync(path.join(dir, NPM_LOCKFILE), "utf8"));
    } catch {
      continue;
    }
    const rel = path.relative(dir, projectDir).split(path.sep).join("/");
    if (packages?.[rel] !== undefined) return true;
  }
  return false;
}

// A tree with locked packages and no record, unless an installer that never writes one made it.
function npmLeftTreeUnrecorded(lockText: string, treeDir: string, projectDir: string): boolean {
  if (OTHER_PM_LOCKFILES.some((name) => fs.existsSync(path.join(projectDir, name)))) return false;
  const packages = parsePackages(lockText);
  if (packages === null) return false;
  const present: string[] = [];
  for (const key of Object.keys(packages)) {
    const name = TOP_LEVEL_PACKAGE_KEY.exec(key)?.[1];
    if (name === undefined) continue;
    const state = pathState(path.join(treeDir, name));
    if (state === "unknown") return false;
    if (state === "present") present.push(name);
  }
  if (present.length === 0) return false;
  return !installedByNpm6(treeDir, present);
}

// npm 6 writes no record but stamps `_from`/`_resolved` into each package.json; npm 7+ never does.
function installedByNpm6(treeDir: string, names: string[]): boolean {
  for (const name of names) {
    let manifest: { _from?: unknown; _resolved?: unknown };
    try {
      manifest = JSON.parse(fs.readFileSync(path.join(treeDir, name, "package.json"), "utf8")) as typeof manifest;
    } catch {
      continue;
    }
    return typeof manifest._from === "string" || typeof manifest._resolved === "string";
  }
  return false;
}

function pathState(p: string): "present" | "absent" | "unknown" {
  try {
    fs.lstatSync(p);
    return "present";
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR" ? "absent" : "unknown";
  }
}

export function staleDepDirs(workspaceRoot: string, installCommands: string[]): StaleDepDir[] {
  if (bypassesLockfile(installCommands)) return [];

  let depDirs: string[];
  try {
    depDirs = resolveShipitConfig(workspaceRoot).agent.depDirs;
  } catch {
    return [];
  }
  if (depDirs.length === 0) return [];

  const stale: StaleDepDir[] = [];
  for (const depDir of depDirs) {
    // Nested workspace dirs without their own manifest lockfile are skipped.
    const hiddenPath = path.join(workspaceRoot, depDir, HIDDEN_LOCKFILE);
    const lockPath = path.join(workspaceRoot, path.dirname(depDir), NPM_LOCKFILE);
    let hiddenText: string;
    let lockText: string;
    try {
      hiddenText = fs.readFileSync(hiddenPath, "utf8");
      lockText = fs.readFileSync(lockPath, "utf8");
    } catch {
      continue;
    }
    const mismatches = npmLockfileMismatches(lockText, hiddenText);
    if (mismatches !== null && mismatches.length > 0) stale.push({ depDir, mismatches });
  }
  return stale;
}
