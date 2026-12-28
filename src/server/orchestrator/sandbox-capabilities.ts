import type { SessionCapabilities, SessionSettingsChangeEntry } from "../shared/types.js";
import { SANDBOX_GRANT_LABELS } from "../shared/schedule-describe.js";

export function capabilitiesPendingRestart(
  started: SessionCapabilities | null | undefined,
  current: SessionCapabilities,
): boolean {
  if (!started) return false;
  if (started.docker !== current.docker) return true;
  if (started.network !== current.network) return true;
  // With Network off, the git grant changes the container's lifeline allowlist.
  if (!current.network && started.git !== current.git) return true;
  return false;
}

// Snapshot labels into cards so later renames cannot alter recorded decisions.
export function describeCapabilityChanges(
  previous: SessionCapabilities,
  next: SessionCapabilities,
): SessionSettingsChangeEntry[] {
  return (Object.keys(SANDBOX_GRANT_LABELS) as (keyof SessionCapabilities)[])
    .filter((key) => previous[key] !== next[key])
    .map((key) => ({
      label: SANDBOX_GRANT_LABELS[key],
      from: previous[key] ? "on" : "off",
      to: next[key] ? "on" : "off",
      granted: next[key],
    }));
}
