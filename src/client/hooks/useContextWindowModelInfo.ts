import { useMemo } from "react";
import type { AgentId } from "../../server/shared/types.js";
import { autoCompactWindowSettingFor } from "../../server/shared/auto-compact-window.js";
import { useSettingsStore } from "../stores/settings-store.js";
import { useUiStore } from "../stores/ui-store.js";
import type { ModelInfo } from "../utils/model-info.js";

/**
 * The session's model, with its context window cut to the harness's auto-compact window when the
 * user set one (docs/345-compaction-settings req 3).
 */
export function useContextWindowModelInfo(sessionAgentId: AgentId | undefined): ModelInfo | null {
  const modelInfo = useUiStore((s) => s.modelInfo);
  const activeAgentId = useUiStore((s) => s.activeAgentId);
  // The session's own harness first: Quick Capture moves `activeAgentId` under an open session.
  const agentId = sessionAgentId ?? activeAgentId;
  const compactWindow = useSettingsStore((s) => {
    const key = autoCompactWindowSettingFor(agentId);
    return key ? s.settingValues[key] : undefined;
  });
  return useMemo(() => {
    if (!modelInfo || typeof compactWindow !== "number") return modelInfo;
    if (modelInfo.contextWindowTokens <= compactWindow) return modelInfo;
    return { ...modelInfo, contextWindowTokens: compactWindow };
  }, [modelInfo, compactWindow]);
}
