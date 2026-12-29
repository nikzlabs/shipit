import type { CredentialStore } from "./credential-store.js";
import type { SessionManager } from "./sessions.js";

/**
 * docs/359-agent-cards-per-session — where a session's agent offers follow-ups: the status
 * card, the follow-up action card, or neither.
 */
export type AgentCardMode = "status" | "actions" | "none";

export interface AgentCardModeDeps {
  sessionManager: Pick<SessionManager, "agentCardsOffBy">;
  credentialStore: Pick<CredentialStore, "getSessionStatusCard">;
}

/** Read each time it is needed, never copied to a child: the parents decide (req 3). */
export function agentCardMode(deps: AgentCardModeDeps, sessionId: string): AgentCardMode {
  if (deps.sessionManager.agentCardsOffBy(sessionId)) return "none";
  return deps.credentialStore.getSessionStatusCard() ? "status" : "actions";
}

export const AGENT_CARDS_OFF =
  "The agent cards are off for this session: it has no status card and no follow-up action card, "
  + "so nothing was written. Put follow-ups and manual steps where the user's instructions say; "
  + "if they name no place, write them in your reply.";
