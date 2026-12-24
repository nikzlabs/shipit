import { fileURLToPath } from "node:url";
import type { AgentId } from "./types.js";
import { CREDENTIAL_ROUTE_ENV_PREFIX } from "./types/domain-types/credential-route.js";

const SHELL_ENV_FILE = fileURLToPath(new URL("./agent-shell-env.sh", import.meta.url));

// Never in process.env: every command of the session inherits that, so `env` would print them.
let held: ReadonlyMap<string, string> = new Map();

export function replaceHeldCredentials(values: Record<string, string>): void {
  held = new Map(Object.entries(values));
}

/** Adds credentials for exactly the synchronous span that reads them. */
export function withHeldCredentials<T>(values: Record<string, string>, fn: () => T): T {
  const previous = held;
  held = new Map([...held, ...Object.entries(values)]);
  try {
    return fn();
  } finally {
    held = previous;
  }
}

export function readCredential(name: string | undefined): string | undefined {
  return name === undefined ? undefined : held.get(name) ?? process.env[name];
}

/** For placeholder resolution only; never spawn a process with it. */
export function credentialLookupEnv(): Record<string, string | undefined> {
  return { ...process.env, ...Object.fromEntries(held) };
}

function sessionEnvValue(name: string): string | undefined {
  return held.has(name) || name.startsWith(CREDENTIAL_ROUTE_ENV_PREFIX) ? undefined : process.env[name];
}

/** The session's environment plus only the held credentials in `credentialNames`. */
export function agentSpawnEnv(credentialNames: readonly string[]): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of Object.keys(process.env)) {
    const value = sessionEnvValue(name);
    if (value !== undefined) env[name] = value;
  }
  for (const name of credentialNames) {
    const value = held.get(name);
    if (value !== undefined) env[name] = value;
  }
  return env;
}

/**
 * The CLI needs its credential in its own environment, which its shell tool inherits.
 * A value that the project itself put in the session's environment stays visible.
 */
export function hideCredentialsFromShell(
  env: Record<string, string>,
  harnessId: AgentId,
  credentialNames: readonly string[],
  alwaysHidden: readonly string[] = [],
): void {
  const names = new Set([
    ...credentialNames.filter((name) => env[name] !== undefined && env[name] !== sessionEnvValue(name)),
    ...alwaysHidden,
  ]);
  if (names.size === 0) return;
  env.SHIPIT_SHELL_UNSET = [...names].join(" ");
  // Claude Code ignores BASH_ENV for its Bash tool; the other harnesses run a plain `bash -c`.
  env[harnessId === "claude" ? "CLAUDE_ENV_FILE" : "BASH_ENV"] = SHELL_ENV_FILE;
}
