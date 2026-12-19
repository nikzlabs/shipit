import type { AgentId } from "../shared/types.js";
import type { CredentialStore } from "./credential-store.js";

// Only harnesses whose auto-compact window ShipIt can set.
const AUTO_COMPACT_WINDOW_SETTINGS = {
  claude: "advanced.claudeAutoCompactWindow",
} as const;

/** docs/345-compaction-settings req 2 — undefined leaves the CLI's own window. */
export function autoCompactWindowFor(
  agentId: AgentId,
  store: Pick<CredentialStore, "getDeclaredSetting"> | undefined,
): number | undefined {
  if (!store || !Object.hasOwn(AUTO_COMPACT_WINDOW_SETTINGS, agentId)) return undefined;
  const key = AUTO_COMPACT_WINDOW_SETTINGS[agentId as keyof typeof AUTO_COMPACT_WINDOW_SETTINGS];
  return store.getDeclaredSetting(key) ?? undefined;
}

// A resident process holds the window it was spawned with, so a change must retire it.
// Marked only when set, so a process spawned before this setting existed is kept.
export function withAutoCompactWindow(identity: string | undefined, window: number | undefined): string | undefined {
  return identity !== undefined && window !== undefined ? `${identity}|compactwindow=${window}` : identity;
}
