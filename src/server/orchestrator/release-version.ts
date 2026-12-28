import fs from "node:fs";
import path from "node:path";
import type { ReleaseBumpType } from "../shared/types/release-types.js";
import { readTreeFile } from "../shared/session-tree.js";

export interface SemVer {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
}

export function parseSemVer(input: string): SemVer | null {
  const trimmed = input.trim().replace(/^v/, "");
  const noBuild = trimmed.split("+")[0] ?? trimmed;
  const [core, pre] = noBuild.split("-", 2);
  const parts = core.split(".");
  if (parts.length !== 3) return null;
  const [major, minor, patch] = parts.map((p) => Number(p));
  if (![major, minor, patch].every((n) => Number.isInteger(n) && n >= 0)) return null;
  return {
    major,
    minor,
    patch,
    prerelease: pre ? pre.split(".") : [],
  };
}

export function formatSemVer(v: SemVer): string {
  const core = `${v.major}.${v.minor}.${v.patch}`;
  return v.prerelease.length > 0 ? `${core}-${v.prerelease.join(".")}` : core;
}

export function computeNextVersion(current: string, bump: ReleaseBumpType): string | null {
  const v = parseSemVer(current);
  if (!v) return null;
  switch (bump) {
    case "major":
      return formatSemVer({ major: v.major + 1, minor: 0, patch: 0, prerelease: [] });
    case "minor":
      return formatSemVer({ major: v.major, minor: v.minor + 1, patch: 0, prerelease: [] });
    case "patch":
      return formatSemVer({ major: v.major, minor: v.minor, patch: v.patch + 1, prerelease: [] });
    case "prerelease": {
      if (v.prerelease.length > 0) {
        const tail = [...v.prerelease];
        const lastIdx = tail.length - 1;
        const lastNum = Number(tail[lastIdx]);
        if (Number.isInteger(lastNum)) {
          tail[lastIdx] = String(lastNum + 1);
        } else {
          tail.push("1");
        }
        return formatSemVer({ ...v, prerelease: tail });
      }
      return formatSemVer({ major: v.major, minor: v.minor, patch: v.patch + 1, prerelease: ["rc", "1"] });
    }
  }
}

export type VersionSourceType = "package.json" | "Cargo.toml" | "pyproject.toml" | "VERSION" | "tag";

type FileVersionSource = Exclude<VersionSourceType, "tag">;

export interface DetectedVersionSource {
  source: VersionSourceType;
  /** Absolute; absent for tag-only sources. */
  path?: string;
  version: string;
}

export function parsePackageJsonVersion(raw: string): string | null {
  try {
    const parsed = JSON.parse(raw) as { version?: unknown };
    return typeof parsed.version === "string" && parsed.version.trim() ? parsed.version.trim() : null;
  } catch {
    return null;
  }
}

function readSource(root: string, file: string): string {
  return readTreeFile(root, path.relative(root, file)).toString("utf8");
}

function readVersion(source: FileVersionSource, dir: string, root = dir): string | null {
  try {
    return parseVersionFromContent(source, readSource(root, path.join(dir, source)));
  } catch {
    return null;
  }
}

export function readPackageJsonVersion(dir: string, root = dir): string | null {
  return readVersion("package.json", dir, root);
}

const CARGO_SECTIONS = [/\[package\]([\s\S]*?)(?=\n\[|\s*$)/];
const PYPROJECT_SECTIONS = [/\[project\]([\s\S]*?)(?=\n\[|\s*$)/, /\[tool\.poetry\]([\s\S]*?)(?=\n\[|\s*$)/];

function parseTomlVersion(raw: string, sections: RegExp[]): string | null {
  for (const sectionRe of sections) {
    const section = sectionRe.exec(raw);
    if (!section) continue;
    const m = /^\s*version\s*=\s*"([^"]+)"/m.exec(section[1] ?? "");
    if (m) return m[1]?.trim() ?? null;
  }
  return null;
}

export function parseCargoTomlVersion(raw: string): string | null {
  return parseTomlVersion(raw, CARGO_SECTIONS);
}

export function readCargoTomlVersion(dir: string, root = dir): string | null {
  return readVersion("Cargo.toml", dir, root);
}

export function parsePyprojectVersion(raw: string): string | null {
  return parseTomlVersion(raw, PYPROJECT_SECTIONS);
}

export function readPyprojectVersion(dir: string, root = dir): string | null {
  return readVersion("pyproject.toml", dir, root);
}

export function parseVersionFile(raw: string): string | null {
  const line = raw.split("\n")[0]?.trim() ?? "";
  return line || null;
}

export function readVersionFile(dir: string, root = dir): string | null {
  return readVersion("VERSION", dir, root);
}

export function parseVersionFromContent(source: VersionSourceType, raw: string): string | null {
  switch (source) {
    case "package.json":
      return parsePackageJsonVersion(raw);
    case "Cargo.toml":
      return parseCargoTomlVersion(raw);
    case "pyproject.toml":
      return parsePyprojectVersion(raw);
    case "VERSION":
      return parseVersionFile(raw);
    case "tag":
      return null;
  }
}

export function detectAllVersionSources(dir: string): DetectedVersionSource[] {
  const files: FileVersionSource[] = ["package.json", "Cargo.toml", "pyproject.toml", "VERSION"];
  return files.flatMap((source) => {
    const version = readVersion(source, dir);
    return version ? [{ source, path: path.join(dir, source), version }] : [];
  });
}

// Use detectAllVersionSources when the caller must detect ambiguity.
export function detectVersionSource(dir: string): DetectedVersionSource | null {
  return detectAllVersionSources(dir)[0] ?? null;
}

function detectJsonIndent(raw: string): string {
  const m = /\n([ \t]+)\S/.exec(raw);
  return m?.[1] ?? "  ";
}

function rewritePackageJson(raw: string, newVersion: string): string {
  const parsed = JSON.parse(raw) as Record<string, unknown>;
  parsed.version = newVersion;
  const indent = detectJsonIndent(raw);
  const out = JSON.stringify(parsed, null, indent);
  return raw.endsWith("\n") ? `${out}\n` : out;
}

function rewriteTomlVersion(raw: string, sectionRes: RegExp[], newVersion: string): string | null {
  for (const sectionRe of sectionRes) {
    const section = sectionRe.exec(raw);
    if (!section) continue;
    const body = section[1] ?? "";
    const versionRe = /^(\s*version\s*=\s*")([^"]+)(")/m;
    if (!versionRe.test(body)) continue;
    const newBody = body.replace(versionRe, `$1${newVersion}$3`);
    return raw.slice(0, section.index) + raw.slice(section.index).replace(body, () => newBody);
  }
  return null;
}

/** Null for a lockfile that cannot be parsed. */
export function rewriteNodeLockfile(raw: string, newVersion: string): string | null {
  try {
    const parsed = JSON.parse(raw) as { version?: unknown; packages?: Record<string, { version?: unknown }> };
    if (typeof parsed.version === "string") parsed.version = newVersion;
    const rootPkg = parsed.packages?.[""];
    if (rootPkg && typeof rootPkg.version === "string") rootPkg.version = newVersion;
    const indent = detectJsonIndent(raw);
    const out = JSON.stringify(parsed, null, indent);
    return raw.endsWith("\n") ? `${out}\n` : out;
  } catch {
    return null;
  }
}

function bumpNodeLockfile(root: string, pkgPath: string, newVersion: string): void {
  const lockPath = path.join(path.dirname(pkgPath), "package-lock.json");
  let raw: string;
  try {
    raw = readSource(root, lockPath);
  } catch {
    return;
  }
  const next = rewriteNodeLockfile(raw, newVersion);
  if (next === null) return;
  try {
    fs.writeFileSync(lockPath, next, "utf8");
  } catch {
    // A lockfile that cannot be written does not stop the release.
  }
}

/** Null when the content has no version field to change. */
export function rewriteVersionInContent(
  source: FileVersionSource,
  raw: string,
  newVersion: string,
): string | null {
  switch (source) {
    case "package.json":
      return rewritePackageJson(raw, newVersion);
    case "Cargo.toml":
      return rewriteTomlVersion(raw, CARGO_SECTIONS, newVersion);
    case "pyproject.toml":
      return rewriteTomlVersion(raw, PYPROJECT_SECTIONS, newVersion);
    case "VERSION": {
      const lines = raw.split("\n");
      lines[0] = newVersion;
      return lines.join("\n");
    }
  }
}

/** `root` is the checkout, which a file or its link must not leave. */
export function writeVersionToSource(
  detected: DetectedVersionSource,
  newVersion: string,
  root = path.dirname(detected.path ?? ""),
): void {
  if (detected.source === "tag") {
    throw new Error("Cannot write a version to a tag-only source — release-branch needs a version file.");
  }
  if (!detected.path) {
    throw new Error(`Version source ${detected.source} has no file path to write to.`);
  }
  const raw = readSource(root, detected.path);

  const next = rewriteVersionInContent(detected.source, raw, newVersion);
  if (next === null) {
    throw new Error(`Could not locate the version field in ${detected.path} to rewrite.`);
  }
  fs.writeFileSync(detected.path, next, "utf8");

  if (detected.source === "package.json") {
    bumpNodeLockfile(root, detected.path, newVersion);
  }
}
