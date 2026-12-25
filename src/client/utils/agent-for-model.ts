import type { AgentId } from "../../server/shared/types.js";
import type { AgentOption } from "../agent-types.js";

/**
 * The first harness that runs `model`, an installed one if possible, or `undefined` when it is
 * unknown or the list has not loaded (docs/142-agent-auth-recovery-and-model-source-of-truth).
 */
export function agentIdForModel(
  model: string | undefined,
  agents: AgentOption[],
): AgentId | undefined {
  if (!model) return undefined;
  // Installed first: list order alone would name an opt-in harness this install lacks.
  const owner = agents.find((a) => a.installed && a.models.includes(model))
    ?? agents.find((a) => a.models.includes(model));
  return owner?.id as AgentId | undefined;
}
