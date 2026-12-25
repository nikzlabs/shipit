/**
 * Picking a role makes the browser's seeds the role's, so that the pickers and the new session
 * agree (docs/272-user-selectable-roles req 15). Uses the server's `resolved`, never the stored
 * params. Leaving a role does not restore the old seeds (req 3).
 */

import {
  getSavedAgentId,
  getSavedModelSelection,
  getSavedReasoning,
  saveAgentId,
  saveModelSelection,
  saveReasoning,
} from "./local-storage.js";
import type { RoleView } from "../../server/shared/types/agent-types.js";

export function applyRoleSeeds(role: RoleView | undefined): boolean {
  const resolved = role?.resolved;
  if (!resolved) return false;
  const selection = {
    serviceId: resolved.serviceId,
    billingMode: resolved.billingMode,
    modelId: resolved.modelId,
  };
  const current = getSavedModelSelection();
  const unchanged =
    getSavedAgentId() === resolved.harnessId
    && current?.serviceId === selection.serviceId
    && current?.billingMode === selection.billingMode
    && current?.modelId === selection.modelId
    && getSavedReasoning(resolved.harnessId) === (resolved.reasoningEffort ?? null);
  if (unchanged) return false;
  saveAgentId(resolved.harnessId);
  saveModelSelection(selection);

  saveReasoning(resolved.harnessId, resolved.reasoningEffort ?? null);
  return true;
}
