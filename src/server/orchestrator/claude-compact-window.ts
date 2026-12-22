import type { AgentId } from "../shared/types.js";
import { autoCompactWindowSettingFor } from "../shared/auto-compact-window.js";
import type { CredentialStore } from "./credential-store.js";

/** docs/345-compaction-settings req 2 — undefined leaves the CLI's own window. */
export function autoCompactWindowFor(
  agentId: AgentId,
  store: Pick<CredentialStore, "getDeclaredSetting"> | undefined,
): number | undefined {
  const key = autoCompactWindowSettingFor(agentId);
  return key ? store?.getDeclaredSetting(key) ?? undefined : undefined;
}

// A resident process holds the window it was spawned with, so a change must retire it.
// Marked only when set, so a process spawned before this setting existed is kept.
export function withAutoCompactWindow(identity: string | undefined, window: number | undefined): string | undefined {
  return identity !== undefined && window !== undefined ? `${identity}|compactwindow=${window}` : identity;
}
