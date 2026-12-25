import type { AppCtx, ConnectionCtx, RunnerCtx } from "./types.js";
import type { WsSettingsProposalDecision } from "../../shared/types/ws-client-messages.js";
import { resolveSettingsProposal } from "../services/settings-decision.js";
import { settingsProposalDeps } from "../services/settings-proposal-deps.js";
import { ServiceError } from "../services/types.js";
import { getErrorMessage } from "../validation.js";

/**
 * docs/299-agent-settings-access req 4 — the session comes from the connection, never the message,
 * so a card id can only mean this session's card. No runner is needed: a card is often clicked long
 * after its turn.
 */

type SettingsProposalCtx = ConnectionCtx & RunnerCtx & AppCtx;

export async function handleSettingsProposalDecision(
  ctx: SettingsProposalCtx,
  msg: WsSettingsProposalDecision,
): Promise<void> {
  const sessionId = ctx.getActiveAppSessionId();
  if (!sessionId) {
    ctx.send({ type: "error", message: "No active session for a settings decision" });
    return;
  }
  if (!msg.cardId || (msg.action !== "apply" && msg.action !== "dismiss")) {
    ctx.send({ type: "error", message: "A settings decision needs a cardId and an action" });
    return;
  }
  const deps = settingsProposalDeps(ctx);
  if (!deps) {
    ctx.send({ type: "error", message: "This install cannot resolve settings proposals." });
    return;
  }
  try {
    await resolveSettingsProposal(deps, sessionId, msg.cardId, msg.action);
  } catch (err) {
    // The decision can throw before or after the card has its outcome, so report the error here too.
    console.error(`[settings-proposal] ${msg.action} on ${msg.cardId} failed:`, err);
    ctx.send({
      type: "error",
      message: err instanceof ServiceError ? err.message : `Failed to resolve: ${getErrorMessage(err)}`,
    });
  }
}
