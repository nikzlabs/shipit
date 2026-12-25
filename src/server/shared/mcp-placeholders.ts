/**
 * A credential ShipIt manages is stored in the config as a reference, never as its value:
 * `$secret:<agentEnv key>` or `$platform:<MCP OAuth source>`
 * (docs/299-agent-settings-access req 3).
 */
export function substituteMcpPlaceholders(
  value: string,
  env: Record<string, string | undefined>,
  missing: string[],
): string {
  const lookup = (envKey: string): string => {
    const v = env[envKey];
    if (v === undefined || v === "") {
      missing.push(envKey);
      return "";
    }
    return v;
  };
  return value
    .replace(secretRefPattern(), (_m, key: string) => lookup(key))
    .replace(/\$platform:([a-z][a-z0-9_]*)/g, (_m, source: string) =>
      lookup(`MCP_PLATFORM_${source.toUpperCase()}`),
    );
}

/** A reference missed here is a stored secret that reconciliation deletes (planning#565). */
export function secretKeysReferencedIn(value: string): string[] {
  return [...value.matchAll(secretRefPattern())].map((m) => m[1]);
}

/** Whether a config value carries a credential, of either kind. */
export function refersToCredential(value: string): boolean {
  return secretRefPattern().test(value) || /\$platform:[a-z]/.test(value);
}

function secretRefPattern(): RegExp {
  return /\$secret:([A-Za-z_][A-Za-z0-9_]*)/g;
}
