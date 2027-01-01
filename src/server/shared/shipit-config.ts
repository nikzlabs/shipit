import { parse as parseYaml } from "yaml";
import type { ReleaseMechanism } from "./types/release-types.js";
import { normalizeLinearTeamKey, parseOwnerRepo } from "./tracker-id.js";
import type { DeclaredTracker } from "./declared-tracker.js";
import { declaredTrackerKey } from "./declared-tracker.js";
import type { PluginExport, PluginReposConfig } from "./plugin-repos.js";
import { EMPTY_PLUGIN_REPOS, parsePluginExports, parsePluginRepos } from "./plugin-repos.js";
import { mcpServerNameError, parseServiceMcpPath } from "./service-mcp.js";
import { readTreeFile } from "./session-tree.js";
import { getErrorMessage } from "./utils.js";
import { parseMergeSection } from "./merge-check.js";

export interface AgentConfig {
  install: string[];
  /** Literal relative paths; the overlay builder checks existence and tracked source. */
  depDirs: string[];
  /** null derives inputs from commands; any list, including [], replaces that default. */
  installInputs: string[] | null;
}

export interface ComposeConfig {
  /** Workspace-relative. */
  file: string;
  dockerSocket: boolean;
}

export type ReleaseVersionSource = "package.json" | "Cargo.toml" | "pyproject.toml" | "VERSION" | "tag";

export interface ReleaseConfig {
  versionSource?: ReleaseVersionSource;
  /** Repo-relative location; versionSource selects the parser. */
  versionSourcePath?: string;
  branch?: string;
  mechanism?: ReleaseMechanism;
}

/** Container creation must also require server-side kind === "ops". */
export interface HostMount {
  source: string;
  target: string;
  readOnly: true;
}

export type { DeclaredTracker } from "./declared-tracker.js";

export interface IssuesConfig {
  trackers: DeclaredTracker[];
}

/** A Git LFS server that is not GitHub, and the name of the secret that authenticates to it. */
export interface LfsHostConfig {
  /** Exact host, optionally with a port, e.g. `lfs.example.com` or `lfs.example.com:8443`. */
  host: string;
  credential: string;
}

/** docs/327 — an MCP server on one of the project's own Compose services. */
export interface ProjectMcpServer {
  name: string;
  service: string;
  port: number;
  path: string;
}

/** docs/356-hosted-previews — an app the Preview pane loads from its own address. */
export interface HostedPreview {
  name: string;
  url: string;
}

export interface ShipitConfig {
  version?: number;
  agent: AgentConfig;
  compose?: ComposeConfig;
  lfs?: LfsHostConfig;
  hostMounts: HostMount[];
  release?: ReleaseConfig;
  issues: IssuesConfig;
  plugins: PluginReposConfig;
  pluginExports: PluginExport[];
  mcp: ProjectMcpServer[];
  hostedPreviews: HostedPreview[];
  warnings: string[];
}

export class ShipitConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ShipitConfigError";
  }
}

export const DEFAULT_DEP_DIRS: readonly string[] = ["node_modules"];

export const AGENT_DEFAULTS: Readonly<AgentConfig> = {
  install: [],
  depDirs: [...DEFAULT_DEP_DIRS],
  installInputs: null,
};

const KNOWN_TOP_LEVEL_KEYS = new Set([
  "version",
  "agent",
  "compose",
  "release",
  "issues",
  "x-shipit-host-mounts",
  "plugins",
  "exports",
  "lfs",
  "mcp",
  "hosted-previews",
  "merge",
]);
const KNOWN_AGENT_KEYS = new Set(["install", "dep-dirs", "install-inputs"]);

const DEPRECATED_AGENT_KEYS: Record<string, string> = {
  memory:
    "`agent.memory` is no longer used — session memory is sized automatically from host capacity (docs/229). Set the deployment env `DEFAULT_SESSION_MEMORY_MB` / `MAX_SESSION_MEMORY_MB` to override.",
  cpu: "`agent.cpu` is no longer used — CPU is no longer a per-repo limit (docs/229).",
  pids: "`agent.pids` is no longer used — the per-session process ceiling is fixed (docs/229).",
};

const ALLOWED_HOST_MOUNT_SOURCES: Readonly<Record<string, string>> = {
  "/var/run/docker.sock": "/var/run/docker.sock",
  "/var/log/journal": "/var/log/journal",
  "/run/log/journal": "/run/log/journal",
};

const OLD_FORMAT_KEYS: Record<string, string> = {
  preview: "The `preview` block has been removed. Define services in docker-compose.yml instead. See /shipit-docs/compose.md.",
  resources: "The `resources` block has been removed. Session sizing is automatic (docs/229); preview resources are set per-service in docker-compose.yml.",
  capabilities: "The `capabilities` block has been replaced. Use `compose.docker-socket: true` instead of `capabilities.docker: true`.",
  services: "The `services` block has been removed. Define services in docker-compose.yml instead.",
  install: "The top-level `install` field has moved to `agent.install`.",
};

export function parseShipitConfig(doc: unknown): ShipitConfig {
  const warnings: string[] = [];

  if (doc === null || doc === undefined) {
    return {
      agent: { ...AGENT_DEFAULTS, install: [] },
      hostMounts: [],
      issues: { trackers: [] },
      plugins: { ...EMPTY_PLUGIN_REPOS },
      pluginExports: [],
      mcp: [],
      hostedPreviews: [],
      warnings,
    };
  }

  if (typeof doc !== "object" || Array.isArray(doc)) {
    throw new ShipitConfigError("shipit.yaml must be a YAML mapping (object)");
  }

  const raw = doc as Record<string, unknown>;

  for (const [key, hint] of Object.entries(OLD_FORMAT_KEYS)) {
    if (key in raw) {
      warnings.push(hint);
    }
  }

  for (const key of Object.keys(raw)) {
    if (!KNOWN_TOP_LEVEL_KEYS.has(key) && !(key in OLD_FORMAT_KEYS)) {
      warnings.push(`Unknown top-level key \`${key}\` in shipit.yaml.`);
    }
  }

  let version: number | undefined;
  if ("version" in raw) {
    if (typeof raw.version !== "number" || !Number.isInteger(raw.version) || raw.version < 1) {
      throw new ShipitConfigError("`version` must be a positive integer");
    }
    version = raw.version;
  }

  const agent = parseAgentConfig(raw.agent, warnings);

  const compose = parseComposeConfig(raw.compose);

  const release = parseReleaseConfig(raw.release, warnings);

  const issues = parseIssuesConfig(raw.issues, warnings);

  // Trackers reserve names before plugin repositories.
  const plugins = "plugins" in raw ? parsePluginRepos(raw.plugins, issues.trackers, warnings) : { ...EMPTY_PLUGIN_REPOS };
  const pluginExports = parsePluginExports(raw.exports, warnings);

  const hostMounts = parseHostMounts(raw["x-shipit-host-mounts"]);

  const lfs = parseLfsHostConfig(raw.lfs, warnings);

  const mcp = parseProjectMcp(raw.mcp, warnings);

  // Checked only: the gate reads `merge.check` from the base branch (docs/362-merge-check-command).
  const merge = parseMergeSection(raw.merge);
  if (merge.kind === "invalid") {
    warnings.push(`${merge.reason} in shipit.yaml. Once this is on the base branch, agents cannot merge.`);
  }

  const hostedPreviews = parseHostedPreviews(raw["hosted-previews"], warnings);

  return {
    version, agent, compose, release, issues, plugins, pluginExports, hostMounts, mcp, hostedPreviews,
    ...(lfs ? { lfs } : {}),
    warnings,
  };
}

const KNOWN_PROJECT_MCP_KEYS = new Set(["service", "port", "path"]);
const COMPOSE_SERVICE_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;

/** An invalid entry warns and is skipped; the rest of the file still applies. */
function parseProjectMcp(raw: unknown, warnings: string[]): ProjectMcpServer[] {
  if (raw === undefined || raw === null) return [];
  if (typeof raw !== "object" || Array.isArray(raw)) {
    warnings.push("`mcp` must be a mapping of server name → `{ service, port, path }`; ignoring it.");
    return [];
  }
  const servers: ProjectMcpServer[] = [];
  for (const [name, entry] of Object.entries(raw as Record<string, unknown>)) {
    const skip = (reason: string): void => {
      warnings.push(`Ignoring \`mcp.${name}\` in shipit.yaml: ${reason}.`);
    };
    const nameError = mcpServerNameError(name);
    if (nameError) {
      skip(`the server's name ${nameError}`);
      continue;
    }
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      skip("each server must be a mapping with `service:` and `port:`");
      continue;
    }
    const obj = entry as Record<string, unknown>;
    for (const key of Object.keys(obj)) {
      if (!KNOWN_PROJECT_MCP_KEYS.has(key)) warnings.push(`Unknown key \`mcp.${name}.${key}\` in shipit.yaml.`);
    }
    const service = typeof obj.service === "string" ? obj.service.trim() : "";
    if (!COMPOSE_SERVICE_NAME_RE.test(service)) {
      skip("`service` must name one of the project's Compose services");
      continue;
    }
    const { port } = obj;
    if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65_535) {
      skip("`port` must be the port the service serves the MCP server on, a whole number between 1 and 65535");
      continue;
    }
    const path = parseServiceMcpPath(obj.path, `mcp.${name}.path`);
    if (typeof path === "object") {
      skip(path.error);
      continue;
    }
    if (servers.some((s) => s.name.toLowerCase() === name.toLowerCase())) {
      skip("another server already has that name");
      continue;
    }
    servers.push({ name, service, port, path });
  }
  return servers;
}

/** An invalid entry warns and is skipped; the rest of the file still applies. */
function parseHostedPreviews(raw: unknown, warnings: string[]): HostedPreview[] {
  if (raw === undefined || raw === null) return [];
  if (typeof raw !== "object" || Array.isArray(raw)) {
    warnings.push("`hosted-previews` must be a mapping of app name → `{ url }`; ignoring it.");
    return [];
  }
  const previews: HostedPreview[] = [];
  for (const [name, entry] of Object.entries(raw as Record<string, unknown>)) {
    const skip = (reason: string): void => {
      warnings.push(`Ignoring \`hosted-previews.${name}\` in shipit.yaml: ${reason}.`);
    };
    if (!COMPOSE_SERVICE_NAME_RE.test(name)) {
      skip("the name may hold only letters, digits, `.`, `_` and `-`, and must start with a letter or digit");
      continue;
    }
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      skip("each app must be a mapping with `url:`");
      continue;
    }
    const obj = entry as Record<string, unknown>;
    for (const key of Object.keys(obj)) {
      if (key !== "url") warnings.push(`Unknown key \`hosted-previews.${name}.${key}\` in shipit.yaml.`);
    }
    const url = typeof obj.url === "string" && URL.canParse(obj.url.trim()) ? new URL(obj.url.trim()) : null;
    if (!url || (url.protocol !== "https:" && url.protocol !== "http:")) {
      skip("`url` must be a full `https://` or `http://` address");
      continue;
    }
    if (url.username || url.password) {
      skip("`url` must not contain a user name or password");
      continue;
    }
    previews.push({ name, url: url.href });
  }
  return previews;
}

const KNOWN_LFS_KEYS = new Set(["host", "credential"]);
// One exact host: no scheme, path, wildcard or trailing dot (`github.com.` is github.com).
const LFS_HOST_RE = /^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*(:\d+)?$/;
// The name rule compose and plugin credentials use: a name outside it is a secret
// the agent cannot otherwise reach, and the session's credential helper would hand it over.
const LFS_CREDENTIAL_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

function parseLfsHostConfig(raw: unknown, warnings: string[]): LfsHostConfig | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    warnings.push("`lfs` must be a mapping with `host` and `credential`; ignoring it.");
    return undefined;
  }
  const obj = raw as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!KNOWN_LFS_KEYS.has(key)) warnings.push(`Unknown key \`lfs.${key}\` in shipit.yaml.`);
  }
  const { host, credential } = obj;
  if (typeof host !== "string" || typeof credential !== "string" || !credential.trim()) {
    warnings.push("`lfs` needs both `host` and `credential` as strings; ignoring it.");
    return undefined;
  }
  if (!LFS_CREDENTIAL_NAME_RE.test(credential.trim())) {
    warnings.push(
      `\`lfs.credential\` must be a secret name of letters, digits and underscores (got \`${credential}\`); ignoring \`lfs\`.`,
    );
    return undefined;
  }
  if (!LFS_HOST_RE.test(host)) {
    warnings.push(
      `\`lfs.host\` must be one exact host name, optionally with a port (got \`${host}\`); `
      + "a scheme, a path or a wildcard is refused. Ignoring `lfs`.",
    );
    return undefined;
  }
  if (host.toLowerCase().split(":")[0] === "github.com") {
    warnings.push("`lfs.host` is github.com, which ShipIt already authenticates; ignoring `lfs`.");
    return undefined;
  }
  // https's default port, spelled the way the secret's URL reads back.
  return { host: host.toLowerCase().replace(/:443$/, ""), credential: credential.trim() };
}

const KNOWN_ISSUES_KEYS = new Set(["trackers"]);
const KNOWN_GITHUB_TRACKER_KEYS = new Set(["kind", "name", "label", "repo"]);
const KNOWN_LINEAR_TRACKER_KEYS = new Set(["kind", "name", "label", "team"]);

/** Must be addressable as name#id. */
const TRACKER_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** Invalid or unknown trackers warn and skip; they must not prevent session startup. */
function parseIssuesConfig(raw: unknown, warnings: string[]): IssuesConfig {
  if (raw === undefined || raw === null) return { trackers: [] };

  if (typeof raw !== "object" || Array.isArray(raw)) {
    warnings.push("`issues` must be a mapping (object); ignoring it.");
    return { trackers: [] };
  }

  const obj = raw as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!KNOWN_ISSUES_KEYS.has(key)) {
      warnings.push(`Unknown key \`issues.${key}\` in shipit.yaml.`);
    }
  }

  const rawTrackers = obj.trackers;
  if (rawTrackers === undefined || rawTrackers === null) return { trackers: [] };
  if (!Array.isArray(rawTrackers)) {
    warnings.push("`issues.trackers` must be a list; ignoring it.");
    return { trackers: [] };
  }

  const trackers: DeclaredTracker[] = [];
  const seenNames = new Set<string>();
  const seenDestinations = new Map<string, string>();
  for (let i = 0; i < rawTrackers.length; i++) {
    const entry = parseDeclaredTracker(rawTrackers[i], i, warnings);
    if (!entry) continue;
    const nameKey = entry.name.toLowerCase();
    if (seenNames.has(nameKey)) {
      warnings.push(
        `Ignoring \`issues.trackers[${i}]\`: duplicate tracker name \`${entry.name}\` — names must be unique within a repository.`,
      );
      continue;
    }
    const destinationKey = declaredTrackerKey(entry).toLowerCase();
    const claimedBy = seenDestinations.get(destinationKey);
    if (claimedBy) {
      warnings.push(
        `Ignoring \`issues.trackers[${i}]\`: \`${declaredTrackerKey(entry)}\` is already declared as \`${claimedBy}\` — a destination may only be declared once.`,
      );
      continue;
    }
    seenNames.add(nameKey);
    seenDestinations.set(destinationKey, entry.name);
    trackers.push(entry);
  }
  return { trackers };
}

function parseDeclaredTracker(entry: unknown, index: number, warnings: string[]): DeclaredTracker | null {
  const drop = (reason: string): null => {
    warnings.push(`Ignoring \`issues.trackers[${index}]\`: ${reason}.`);
    return null;
  };

  if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
    return drop("each entry must be a mapping with a `kind`");
  }
  const obj = entry as Record<string, unknown>;
  const rawKind = obj.kind;
  if (typeof rawKind !== "string" || !rawKind.trim()) {
    return drop("each entry must state its tracker `kind` (e.g. `kind: github`)");
  }
  const kind = rawKind.trim().toLowerCase();
  if (kind !== "github" && kind !== "linear") {
    return drop(
      `unrecognized tracker \`kind: ${rawKind}\` — this version of ShipIt supports \`github\` and \`linear\``,
    );
  }

  const knownKeys = kind === "github" ? KNOWN_GITHUB_TRACKER_KEYS : KNOWN_LINEAR_TRACKER_KEYS;
  for (const key of Object.keys(obj)) {
    if (!knownKeys.has(key)) {
      warnings.push(`Unknown key \`issues.trackers[${index}].${key}\` in shipit.yaml.`);
    }
  }

  const rawName = obj.name;
  if (typeof rawName !== "string" || !rawName.trim()) {
    return drop("each entry needs a `name:` — it is how references and operations address this tracker");
  }
  const name = rawName.trim();
  if (!TRACKER_NAME_RE.test(name)) {
    return drop(
      `\`name: ${name}\` must be letters, digits, \`.\`, \`_\` or \`-\` (it has to be writable as \`${name}#42\`)`,
    );
  }

  const label = parseTrackerLabel(obj.label, index, warnings);
  const labelField = label ? { label } : {};

  if (kind === "github") {
    const repoSlug = obj.repo;
    if (typeof repoSlug !== "string" || !repoSlug.trim()) {
      return drop("a `github` tracker needs `repo: owner/name`");
    }
    const ref = parseOwnerRepo(repoSlug);
    if (!ref) {
      return drop(`\`repo: ${repoSlug}\` must be an \`owner/name\` slug`);
    }
    return { kind: "github", name, ...labelField, owner: ref.owner, repo: ref.repo };
  }

  const rawTeam = obj.team;
  if (typeof rawTeam !== "string" || !rawTeam.trim()) {
    return drop("a `linear` tracker needs `team: KEY` (the team key its issue keys are prefixed with)");
  }
  const team = normalizeLinearTeamKey(rawTeam);
  if (!team) {
    return drop(`\`team: ${rawTeam}\` must be a Linear team key like \`SHI\``);
  }
  return { kind: "linear", name, ...labelField, team };
}

function parseTrackerLabel(raw: unknown, index: number, warnings: string[]): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "string" || !raw.trim()) {
    warnings.push(
      `Ignoring \`issues.trackers[${index}].label\`: it must be a non-empty string; using the tracker \`name\` instead.`,
    );
    return undefined;
  }
  return raw.trim();
}

function parseHostMounts(raw: unknown): HostMount[] {
  if (raw === undefined || raw === null) return [];

  if (!Array.isArray(raw)) {
    throw new ShipitConfigError("`x-shipit-host-mounts` must be a list of host paths");
  }

  const seen = new Set<string>();
  const mounts: HostMount[] = [];
  for (let i = 0; i < raw.length; i++) {
    const entry: unknown = raw[i];
    if (typeof entry !== "string") {
      throw new ShipitConfigError(`\`x-shipit-host-mounts[${i}]\` must be a string host path`);
    }
    const source = entry.trim();
    const target = ALLOWED_HOST_MOUNT_SOURCES[source];
    if (!target) {
      const allowed = Object.keys(ALLOWED_HOST_MOUNT_SOURCES).join(", ");
      throw new ShipitConfigError(
        `\`x-shipit-host-mounts[${i}]\`: host mount \`${source}\` is not allowed. Allowed: ${allowed}`,
      );
    }
    if (seen.has(source)) continue;
    seen.add(source);
    mounts.push({ source, target, readOnly: true });
  }
  return mounts;
}

function parseAgentConfig(raw: unknown, warnings: string[]): AgentConfig {
  if (raw === undefined || raw === null) {
    return { ...AGENT_DEFAULTS, install: [] };
  }

  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new ShipitConfigError("`agent` must be a mapping (object)");
  }

  const obj = raw as Record<string, unknown>;

  for (const key of Object.keys(obj)) {
    if (key in DEPRECATED_AGENT_KEYS) {
      warnings.push(DEPRECATED_AGENT_KEYS[key]);
    } else if (!KNOWN_AGENT_KEYS.has(key)) {
      warnings.push(`Unknown key \`agent.${key}\` in shipit.yaml.`);
    }
  }

  const install = parseInstallList(obj.install);
  const depDirs = parseDepDirs(obj["dep-dirs"], warnings);
  const installInputs = parseInstallInputs(obj["install-inputs"], warnings);

  return { install, depDirs, installInputs };
}

const DEP_DIR_GLOB_CHARS = /[*?[\]{}]/;

function parseDepDirs(val: unknown, warnings: string[]): string[] {
  if (val === undefined || val === null) return [...DEFAULT_DEP_DIRS];
  const paths = parseLiteralPaths(val, "agent.dep-dirs", warnings);
  if (paths) return paths;
  warnings.push("`agent.dep-dirs` must be a string or a list of strings; using the default [node_modules].");
  return [...DEFAULT_DEP_DIRS];
}

/** The unique paths of one string or a list, or null for any other value. */
function parseLiteralPaths(val: unknown, label: string, warnings: string[]): string[] | null {
  if (typeof val !== "string" && !Array.isArray(val)) return null;
  const entries: unknown[] = Array.isArray(val) ? val : [val];
  const paths = entries
    .map((entry, i) => normalizeLiteralRelPath(entry, label, i, warnings))
    .filter((entry) => entry !== null);
  return [...new Set(paths)];
}

function parseInstallInputs(val: unknown, warnings: string[]): string[] | null {
  if (val === undefined || val === null) return null;
  const paths = parseLiteralPaths(val, "agent.install-inputs", warnings);
  if (!paths) warnings.push("`agent.install-inputs` must be a string or a list of strings; ignoring it.");
  return paths;
}

function normalizeLiteralRelPath(
  entry: unknown,
  label: string,
  index: number,
  warnings: string[],
): string | null {
  const drop = (reason: string): null => {
    warnings.push(`Ignoring \`${label}[${index}]\`: ${reason}.`);
    return null;
  };

  if (typeof entry !== "string") return drop("must be a string");
  const trimmed = entry.trim();
  if (!trimmed) return drop("must not be empty");
  if (trimmed.startsWith("/")) return drop(`must be a relative path, not absolute (\`${trimmed}\`)`);
  if (DEP_DIR_GLOB_CHARS.test(trimmed)) {
    return drop(`must be a literal path — globs are not supported (\`${trimmed}\`)`);
  }

  const segments = trimmed.split("/").filter((s) => s.length > 0 && s !== ".");
  if (segments.some((s) => s === "..")) {
    return drop(`must stay inside the workspace — \`..\` is not allowed (\`${trimmed}\`)`);
  }
  if (segments.length === 0) return drop("must not be the workspace root");

  return segments.join("/");
}

function parseInstallList(val: unknown): string[] {
  if (val === undefined || val === null) return [];

  if (typeof val === "string") {
    const trimmed = val.trim();
    return trimmed ? [trimmed] : [];
  }

  if (Array.isArray(val)) {
    const result: string[] = [];
    for (let i = 0; i < val.length; i++) {
      if (typeof val[i] !== "string") {
        throw new ShipitConfigError(`\`agent.install[${i}]\` must be a string`);
      }
      const trimmed = (val[i] as string).trim();
      if (trimmed) result.push(trimmed);
    }
    return result;
  }

  throw new ShipitConfigError("`agent.install` must be a string or array of strings");
}

const KNOWN_RELEASE_KEYS = new Set([
  "version-source",
  "version-source-path",
  "branch",
  "mechanism",
]);
const RELEASE_VERSION_SOURCES: ReadonlySet<string> = new Set([
  "package.json",
  "Cargo.toml",
  "pyproject.toml",
  "VERSION",
  "tag",
]);
const RELEASE_MECHANISMS: ReadonlySet<string> = new Set(["tag-triggered", "brokered", "release-branch"]);

function parseReleaseConfig(raw: unknown, warnings: string[]): ReleaseConfig | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new ShipitConfigError("`release` must be a mapping (object)");
  }

  const obj = raw as Record<string, unknown>;

  for (const key of Object.keys(obj)) {
    if (!KNOWN_RELEASE_KEYS.has(key)) {
      warnings.push(`Unknown key \`release.${key}\` in shipit.yaml.`);
    }
  }

  const result: ReleaseConfig = {};

  if ("version-source" in obj) {
    const vs = obj["version-source"];
    if (typeof vs !== "string" || !RELEASE_VERSION_SOURCES.has(vs)) {
      const allowed = [...RELEASE_VERSION_SOURCES].join(", ");
      throw new ShipitConfigError(`\`release.version-source\` must be one of: ${allowed}`);
    }
    result.versionSource = vs as ReleaseVersionSource;
  }

  if ("version-source-path" in obj) {
    const vsp = obj["version-source-path"];
    if (typeof vsp !== "string" || !vsp.trim()) {
      throw new ShipitConfigError("`release.version-source-path` must be a non-empty string");
    }
    result.versionSourcePath = vsp.trim();
  }

  if ("branch" in obj) {
    const b = obj.branch;
    if (typeof b !== "string" || !b.trim()) {
      throw new ShipitConfigError("`release.branch` must be a non-empty string");
    }
    result.branch = b.trim();
  }

  if ("mechanism" in obj) {
    const m = obj.mechanism;
    if (typeof m !== "string" || !RELEASE_MECHANISMS.has(m)) {
      const allowed = [...RELEASE_MECHANISMS].join(", ");
      throw new ShipitConfigError(`\`release.mechanism\` must be one of: ${allowed}`);
    }
    result.mechanism = m as ReleaseMechanism;
  }

  if (result.mechanism === "release-branch" && result.versionSource === "tag") {
    throw new ShipitConfigError(
      "`release.mechanism: release-branch` requires a file-backed `version-source` (package.json, Cargo.toml, pyproject.toml, or VERSION) — not `tag`.",
    );
  }

  return result;
}

function parseComposeConfig(raw: unknown): ComposeConfig | undefined {
  if (raw === undefined || raw === null) return undefined;

  if (typeof raw === "string") {
    const file = raw.trim();
    if (!file) throw new ShipitConfigError("`compose` path must not be empty");
    return { file, dockerSocket: false };
  }

  if (typeof raw === "object" && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>;

    if (!("file" in obj) || typeof obj.file !== "string" || !obj.file.trim()) {
      throw new ShipitConfigError("`compose.file` is required and must be a non-empty string");
    }

    const dockerSocket = obj["docker-socket"] === true;

    return { file: obj.file.trim(), dockerSocket };
  }

  throw new ShipitConfigError("`compose` must be a string or object with a `file` field");
}

export type MergeCheckConfig =
  | { kind: "none" }
  | { kind: "command"; command: string; install: string[] }
  | { kind: "invalid"; reason: string };

/**
 * Reads only what the merge check uses, so an error elsewhere in the file does not stop merges.
 * Text that is not YAML is invalid, not "none": the file may name a command that cannot be read.
 */
export function readMergeCheckConfig(content: string): MergeCheckConfig {
  try {
    const doc: unknown = parseYaml(content);
    if (doc === undefined || doc === null) return { kind: "none" };
    if (typeof doc !== "object" || Array.isArray(doc)) {
      return { kind: "invalid", reason: "it is not a mapping" };
    }
    const { merge, agent } = doc as { merge?: unknown; agent?: unknown };
    const section = parseMergeSection(merge);
    if (section.kind !== "command") return section;
    const install = parseInstallList(typeof agent === "object" && agent !== null ? (agent as { install?: unknown }).install : undefined);
    return { ...section, install };
  } catch (err) {
    return { kind: "invalid", reason: getErrorMessage(err).split("\n")[0] };
  }
}

export function parseShipitConfigText(content: string): ShipitConfig {
  try {
    return parseShipitConfig(parseYaml(content));
  } catch (err) {
    if (err instanceof ShipitConfigError) throw err;
    const message = err instanceof Error ? err.message : String(err);
    throw new ShipitConfigError(`Failed to parse shipit.yaml: ${message}`);
  }
}

export function resolveShipitConfig(dir: string): ShipitConfig {
  let content: string;
  try {
    content = readTreeFile(dir, "shipit.yaml").toString("utf-8");
  } catch {
    return parseShipitConfig(null);
  }
  return parseShipitConfigText(content);
}
