import crypto from "node:crypto";
import path from "node:path";

import { isPnpmRepo, PNPM_WORKSPACE_FILE } from "./pnpm-repo.js";
import { readTreeFile, readTreeText } from "./session-tree.js";

// These run the install in another directory than the root, whose files the names below do not describe.
const NODE_DIR_FLAG = /^(?:--?(?:config\.)?(?:prefix?|dir|cwd|lockfile(?:[-_]d|D)ir|C)=|-C(?!=))(?!(?:\.\/?)?$)/;
const OTHER_DIR_FLAGS = new Map([
  ["npm", NODE_DIR_FLAG],
  ["pnpm", NODE_DIR_FLAG],
  ["yarn", NODE_DIR_FLAG],
  ["uv", /^--(?:directory|project)(?:$|=(?!\.\/?$))/],
]);

/** Unknown commands return null: a reinstall is safer than reusing stale output. */
export function depInputsForCommand(command: string): string[] | null {
  const tokens = command.trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return null;
  const tool = tokens[0];
  const args = tokens.slice(1);
  if (args.some((t) => OTHER_DIR_FLAGS.get(tool)?.test(t))) return null;
  // Flag values also count as positionals, conservatively rejecting forms like --prefix pkg.
  const positionals = args.filter((t) => !t.startsWith("-"));

  switch (tool) {
    case "npm":
      return isBareSubcommand(positionals, ["install", "ci", "i"])
        ? ["package.json", "package-lock.json"]
        : null;
    case "pnpm":
      return isBareSubcommand(positionals, ["install", "i"])
        ? ["package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml"]
        : null;
    case "yarn":
      if (positionals.length === 0) return ["package.json", "yarn.lock"];
      return isBareSubcommand(positionals, ["install"]) ? ["package.json", "yarn.lock"] : null;
    case "pip":
    case "pip3":
      return pipRequirementInputs(args);
    case "uv":
      if (positionals[0] === "sync") {
        return isBareSubcommand(positionals, ["sync"]) ? ["pyproject.toml", "uv.lock"] : null;
      }
      if (isVenvCreation(positionals)) return [];
      if (positionals[0] === "pip") return uvPipInputs(args);
      return null;
    case "python":
    case "python3":
      return isVenvCreation(positionals) ? [] : null;
    default:
      return null;
  }
}

function isBareSubcommand(positionals: string[], accepted: string[]): boolean {
  return positionals.length === 1 && accepted.includes(positionals[0]);
}

function isVenvCreation(positionals: string[]): boolean {
  return positionals[0] === "venv" && positionals.length <= 2;
}

function uvPipInputs(args: string[]): string[] | null {
  const afterPip = args.slice(1);
  if (afterPip[0] === "install") return pipRequirementInputs(afterPip);
  if (afterPip[0] === "sync") {
    const files = afterPip.slice(1).filter((a) => !a.startsWith("-"));
    return files.length > 0 && !afterPip.some((a) => PIP_OTHER_INPUT.test(a)) ? files : null;
  }
  return null;
}

// Options that name an input this does not track. Their spaced forms are refused as positionals.
const PIP_OTHER_INPUT =
  /^(?:--(?:requirements|cons[a-z]*|overrides?|build-constraints?|excludes?|editable|group)=|-[bce].|-r=)/;

function pipRequirementInputs(args: string[]): string[] | null {
  if (args[0] !== "install") return null;
  const files: string[] = [];
  for (let i = 1; i < args.length; i++) {
    const a = args[i];
    if (PIP_OTHER_INPUT.test(a)) return null;
    if (a === "-r" || a === "--requirement") {
      const f = args[i + 1];
      if (!f || f.startsWith("-")) return null;
      files.push(f);
      i++;
    } else if (a.startsWith("--requirement=")) {
      files.push(a.slice("--requirement=".length));
    } else if (a.startsWith("-r") && a.length > 2) {
      files.push(a.slice(2));
    } else if (a.startsWith("-")) {
      continue;
    } else {
      return null;
    }
  }
  return files.length > 0 ? files : null;
}

const PIP_COMMAND = /^\s*(?:uv\s+)?pip3?\s/;
const REQUIREMENT_INCLUDE = /(?:^|\s)(?:-[rc]\s*=?|--(?:req|cons)[a-z]*(?:\s+|=))(\S.*?)\s*$/;
const REQUIREMENT_EDITABLE = /(?:^|\s)(?:-e\s*|--editable(?:\s+|=))([^[\s;]+)/;

/** Adds what a requirements file includes. False when that cannot be read as text. */
function addRequirementIncludes(workspaceDir: string, file: string, files: Set<string>, included = false): boolean {
  const text = readTreeText(workspaceDir, file);
  // A file the command names may still be created, and stays listed so that its creation is seen.
  if (text === null) return !included;
  if (text.includes("\0")) return false;
  // A comment line does not continue on the next line.
  for (const raw of text.replace(/^\s*#.*$/gm, "").replace(/\\\r?\n/g, "").split(/\r?\n/)) {
    const line = raw.replace(/(^|\s)#.*$/, "");
    const include = REQUIREMENT_INCLUDE.exec(line)?.[1].replace(/^(["'])(.*)\1$/, "$2");
    if (include !== undefined) {
      if (/^https?:/.test(include)) continue;
      const rel = path.posix.join(path.posix.dirname(file), include);
      if (files.has(rel)) continue;
      files.add(rel);
      if (path.posix.isAbsolute(include) || !addRequirementIncludes(workspaceDir, rel, files, true)) return false;
      continue;
    }
    // pip reads a project path from the working directory, not from the file's.
    const project = REQUIREMENT_EDITABLE.exec(line)?.[1];
    if (project !== undefined && !project.includes("://")) {
      for (const name of ["pyproject.toml", "setup.py", "setup.cfg"]) files.add(path.posix.join(project, name));
    }
  }
  return true;
}

/**
 * With `workspaceDir`, a requirements file adds the files it includes. A pnpm repo's non-empty
 * custom list, which replaces the defaults, gains `pnpm-workspace.yaml`: it holds the build
 * approvals (docs/276-shared-package-cache-integrity section 5).
 */
export function resolveDepsHashInputs(
  installCommands: string[],
  installInputs: string[] | null,
  workspaceDir?: string,
): string[] | null {
  if (installInputs !== null) {
    if (
      // An empty list turns content-keying off. Adding the file would turn it back on with that
      // file as the only input, and skip an install that a lockfile change needs.
      installInputs.length > 0 &&
      workspaceDir !== undefined &&
      !installInputs.includes(PNPM_WORKSPACE_FILE) &&
      isPnpmRepo(workspaceDir)
    ) {
      return [...installInputs, PNPM_WORKSPACE_FILE];
    }
    return installInputs;
  }

  const files = new Set<string>();
  for (const cmd of installCommands) {
    const inputs = depInputsForCommand(cmd);
    if (inputs === null) return null;
    for (const f of inputs) {
      files.add(f);
      if (workspaceDir === undefined || !PIP_COMMAND.test(cmd)) continue;
      if (!addRequirementIncludes(workspaceDir, f, files)) return null;
    }
  }
  return files.size > 0 ? [...files] : null;
}

export function computeDepsHash(workspaceDir: string, inputs: string[]): string | null {
  const hash = crypto.createHash("sha256");
  let any = false;
  for (const rel of [...inputs].sort()) {
    let bytes: Buffer;
    try {
      bytes = readTreeFile(workspaceDir, rel);
    } catch {
      continue;
    }
    any = true;
    // Paths and lengths prevent transposed or concatenated files from sharing a digest.
    hash.update(rel);
    hash.update("\0");
    hash.update(String(bytes.length));
    hash.update("\0");
    hash.update(bytes);
  }
  return any ? hash.digest("hex") : null;
}

export function computeInstallDepsHash(
  workspaceDir: string,
  installCommands: string[],
  installInputs: string[] | null,
): string | null {
  const inputs = resolveDepsHashInputs(installCommands, installInputs, workspaceDir);
  if (inputs === null) return null;
  return computeDepsHash(workspaceDir, inputs);
}

// npm also runs prepublish, and the prepare hooks, during install.
const INSTALL_LIFECYCLE_SCRIPTS = [
  "preinstall", "install", "postinstall", "preprepare", "prepare", "postprepare", "prepublish",
];

/** Lifecycle scripts can change installed output without changing the dependency hash. */
export function hasInstallLifecycleScript(checkoutDir: string): boolean {
  let pkg: unknown;
  try {
    pkg = JSON.parse(readTreeFile(checkoutDir, "package.json").toString("utf-8"));
  } catch {
    return false;
  }
  if (typeof pkg !== "object" || pkg === null) return false;
  const scripts = (pkg as { scripts?: unknown }).scripts;
  if (typeof scripts !== "object" || scripts === null) return false;
  return INSTALL_LIFECYCLE_SCRIPTS.some((name) => Boolean((scripts as Record<string, unknown>)[name]));
}

/** Whether a matching content hash means a matching install, so it can stand in for the commit. */
export function contentKeyDescribesTree(checkoutDir: string, installInputs: string[] | null): boolean {
  return (installInputs !== null && installInputs.length > 0) || !hasInstallLifecycleScript(checkoutDir);
}
