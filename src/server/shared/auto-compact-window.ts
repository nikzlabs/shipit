import type { AgentId } from "./types.js";

// Only harnesses whose auto-compact window ShipIt can set.
const AUTO_COMPACT_WINDOW_SETTINGS = {
  claude: "advanced.claudeAutoCompactWindow",
} as const;

type AutoCompactWindowSetting =
  (typeof AUTO_COMPACT_WINDOW_SETTINGS)[keyof typeof AUTO_COMPACT_WINDOW_SETTINGS];

/** The setting that holds a harness's auto-compact window (docs/345-compaction-settings req 2). */
export function autoCompactWindowSettingFor(agentId: AgentId): AutoCompactWindowSetting | undefined {
  return Object.hasOwn(AUTO_COMPACT_WINDOW_SETTINGS, agentId)
    ? AUTO_COMPACT_WINDOW_SETTINGS[agentId as keyof typeof AUTO_COMPACT_WINDOW_SETTINGS]
    : undefined;
}
