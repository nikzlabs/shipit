import fs from "node:fs";
import path from "node:path";

import semver from "semver";

import { resolveShipitConfig } from "./shipit-config.js";
import { readTreeFile } from "./session-tree.js";

/**
 * Which package manager a checkout uses, decided from the checkout alone. It lives in `shared/`
 * because both sides need the same answer from the same inputs: the orchestrator routes a pnpm
 * session to the verified base namespace (docs/276-shared-package-cache-integrity section 5) and
 * the worker requires the content hash in its install marker for the same repos.
 *
 * It reads the MUTABLE checkout, so it is a routing hint and never a trust boundary.
 */
export const PNPM_LOCKFILE = "pnpm-lock.yaml";
export const PNPM_WORKSPACE_FILE = "pnpm-workspace.yaml";

function readManifest(workspaceDir: string): unknown {
  try {
    return JSON.parse(readTreeFile(workspaceDir, "package.json").toString("utf-8"));
  } catch {
    return null;
  }
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function readPackageManagerField(workspaceDir: string): string | null {
  const pkg = asRecord(readManifest(workspaceDir));
  const field = pkg?.packageManager;
  return typeof field === "string" && field.trim() ? field.trim() : null;
}

function pnpmSignalFromInstall(install: string[]): boolean | null {
  let sawNonPnpm = false;
  for (const cmd of install) {
    if (/(?:^|[\s;&|(])pnpm(?:[\s;&|)]|$)/.test(cmd)) return true;
    if (/(?:^|[\s;&|(])(?:npm|yarn|bun)(?:[\s;&|)]|$)/.test(cmd)) sawNonPnpm = true;
  }
  return sawNonPnpm ? false : null;
}

export function isPnpmRepo(workspaceDir: string): boolean {
  const pm = readPackageManagerField(workspaceDir);
  if (pm !== null) return pm.startsWith("pnpm");
  let install: string[];
  try {
    install = resolveShipitConfig(workspaceDir).agent.install;
  } catch {
    install = [];
  }
  const installSignal = pnpmSignalFromInstall(install);
  if (installSignal !== null) return installSignal;
  return fs.existsSync(path.join(workspaceDir, PNPM_LOCKFILE));
}

/**
 * Whether the checkout has a pnpm lockfile right now — committed or written by the session's own
 * pnpm. A pnpm session without one gets no verified base lowerdir: pnpm would otherwise
 * synthesize the wanted graph from the base's carried `.pnpm/lock.yaml`, adopting the
 * orchestrator's version selection instead of resolving the session's own (measured, FINDINGS.md).
 */
export function hasPnpmLockfile(workspaceDir: string): boolean {
  return fs.existsSync(path.join(workspaceDir, PNPM_LOCKFILE));
}

/**
 * pnpm records its resolved store path (`<storeDir>/v<N>`) in `node_modules/.modules.yaml`. A
 * pnpm whose `N` differs from the base's (`v11`) does not fail: it recreates all of
 * `node_modules`, which whiteouts the base. pnpm 12 accepts a pnpm-10 lockfile, so nothing else
 * rejects such a repo (measured, docs/276-shared-package-cache-integrity FINDINGS.md).
 */
export const MIN_VERIFIED_BASE_PNPM_MAJOR = 11;

export interface DeclaredPnpm {
  /** The lowest major that the declaration allows. */
  major: number;
  /** How the manifest says it, for the outcome that reports the refusal. */
  declaration: string;
}

// Corepack answers a range with the highest matching version it has cached, so a wide range such as
// `>=10` can run its lowest major. A valid range without a readable minimum counts as the oldest.
function lowestMajor(version: string): number | null {
  return !version || semver.validRange(version) === null ? null : (semver.minVersion(version)?.major ?? 0);
}

/** Corepack selects from `devEngines.packageManager` when there is no top-level `packageManager`. */
export function declaredPnpmFromManifest(manifest: unknown): DeclaredPnpm | null {
  const pkg = asRecord(manifest);
  if (!pkg) return null;
  const pinned = typeof pkg.packageManager === "string" ? pkg.packageManager.trim() : "";
  if (pinned) {
    const major = pinned.startsWith("pnpm@") ? lowestMajor(pinned.slice("pnpm@".length)) : null;
    return major === null ? null : { major, declaration: pinned };
  }

  const dev = asRecord(asRecord(pkg.devEngines)?.packageManager);
  if (dev?.name !== "pnpm" || typeof dev.version !== "string") return null;
  const major = lowestMajor(dev.version);
  return major === null ? null : { major, declaration: `devEngines.packageManager pnpm@${dev.version}` };
}

/**
 * Whether a checkout's pnpm can consume a base the pinned builder produced.
 *
 * A checkout declaring nothing takes the image's corepack default, whose major is the builder's.
 * That is the only inference made here: an `agent.install` command naming a version explicitly
 * (`npx pnpm@10 install`) is a command string, not a declaration, and is not parsed — such a
 * session recreates the base tree, at rc=0, which is its own doing.
 */
export function usesVerifiedBaseCompatiblePnpm(workspaceDir: string): boolean {
  const declared = declaredPnpmFromManifest(readManifest(workspaceDir));
  return declared === null || declared.major >= MIN_VERIFIED_BASE_PNPM_MAJOR;
}
