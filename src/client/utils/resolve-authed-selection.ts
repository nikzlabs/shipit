import type { AgentId } from "../../server/shared/types.js";
import type { AgentOption } from "../agent-types.js";
import type { ParkedHarness } from "./local-storage.js";

/**
 * The selection to save when the active harness cannot run a turn, or `null`. The model goes
 * with it, because the WebSocket derives its agent from the saved model (docs/142).
 */
export function resolveAuthedSelection(
  agents: AgentOption[],
  activeAgentId: AgentId,
  savedModelId: string | undefined,
): { agentId: AgentId; modelId: string | undefined } | null {
  const active = agents.find((a) => a.id === activeAgentId);
  if (active && active.installed && active.hasRunnableModels) return null;

  const firstAuthed = agents.find((a) => a.installed && a.hasRunnableModels);
  if (!firstAuthed || firstAuthed.id === activeAgentId) return null;

  const savedModelOwner = savedModelId
    ? agents.find((a) => a.installed && a.hasRunnableModels && a.models.includes(savedModelId))
      ?? agents.find((a) => a.models.includes(savedModelId))
    : undefined;
  const savedModelAuthed =
    !!savedModelOwner && savedModelOwner.installed && savedModelOwner.hasRunnableModels;

  return {
    agentId: firstAuthed.id as AgentId,
    modelId: savedModelAuthed ? savedModelId : firstAuthed.models[0],
  };
}

/**
 * The parked harness, once it can run a turn again. The model is not tested, because
 * `persistHarnessPick` resolves it.
 */
export function resolveParkedRestore(
  agents: AgentOption[],
  parked: ParkedHarness | undefined,
): AgentOption | undefined {
  if (!parked) return undefined;
  const agent = agents.find((a) => a.id === parked.agentId);
  if (!agent?.installed || !agent.hasRunnableModels) return undefined;
  return agent;
}
