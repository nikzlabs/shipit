import {
  clearParkedHarness,
  getSavedModelId,
  getSavedModelSelection,
  saveAgentId,
  saveModelId,
  saveModelSelection,
} from "./local-storage.js";
import { modelRowsFor } from "./model-rows.js";
import type { AgentId } from "../../server/shared/types.js";
import type { AgentOption, ModelChoice } from "../agent-types.js";

/**
 * A new session's harness is derived from the saved model (docs/142), so a harness pick must
 * move the model seed too, or the next reset undoes it. This moves the seed only; `set_agent`
 * moves a live session's model.
 */

export interface CurrentSeed {
  modelId?: string;
  serviceId?: string;
  billingMode?: "sub" | "key";
}

/**
 * Keeps the same model wherever the new harness offers it, else takes the first row. Prefers
 * the same service and billing mode, because another service bills the model differently
 * (docs/252-custom-models req 11).
 */
export function modelRowAfterHarnessPick(
  rows: ModelChoice[],
  current: CurrentSeed | undefined,
): ModelChoice | undefined {
  const modelId = current?.modelId;
  if (modelId) {
    const sameGroup = rows.find(
      (r) =>
        r.modelId === modelId
        && r.serviceId === current?.serviceId
        && r.billingMode === current?.billingMode,
    );
    if (sameGroup) return sameGroup;
    const sameModel = rows.find((r) => r.modelId === modelId);
    if (sameModel) return sameModel;
  }
  return rows[0];
}

/**
 * Saves the harness and a matching model seed, and clears the parked selection, because a
 * deliberate pick must not be undone. Returns the seeded model id, or `undefined` when the
 * harness offers none.
 */
export function persistHarnessPick(opts: {
  agentId: AgentId;
  agents: AgentOption[];

  current?: CurrentSeed;
}): string | undefined {
  const { agentId, agents } = opts;
  const saved = getSavedModelSelection();
  const modelId = opts.current?.modelId ?? getSavedModelId();

  // Attach the saved service only when the saved selection is for this same model.
  const group =
    opts.current?.serviceId !== undefined
      ? { serviceId: opts.current.serviceId, billingMode: opts.current.billingMode }
      : saved && saved.modelId === modelId
        ? { serviceId: saved.serviceId, billingMode: saved.billingMode }
        : {};
  const current: CurrentSeed = { ...(modelId ? { modelId } : {}), ...group };

  saveAgentId(agentId);
  clearParkedHarness();

  const next = modelRowAfterHarnessPick(
    modelRowsFor(agents.find((a) => a.id === agentId)),
    current,
  );
  if (!next) return undefined;
  if (next.serviceId) {
    saveModelSelection({
      serviceId: next.serviceId,
      billingMode: next.billingMode,
      modelId: next.modelId,
    });
  } else {
    saveModelId(next.modelId);
  }
  // `saveModelSelection` refuses a triple the catalogue cannot place; save by id alone then.
  if (getSavedModelId() !== next.modelId) saveModelId(next.modelId);
  return next.modelId;
}
