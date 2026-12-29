import type { AgentCardMode } from "./agent-card-mode.js";

/**
 * docs/303-session-status-card req 21, docs/359-agent-cards-per-session: the card mode each session's
 * resident agent was spawned with. The value is fixed at spawn, so `buildAgentRunParams` records it; for an
 * adopted process it is restored from what the worker kept. With no record,
 * `releaseResidentOnStatusCardChange` leaves the process alone.
 */
const spawnedWith = new Map<string, AgentCardMode>();

export function recordStatusCardSpawn(sessionId: string, mode: AgentCardMode): void {
  spawnedWith.set(sessionId, mode);
}

export function statusCardSpawnValue(sessionId: string): AgentCardMode | undefined {
  return spawnedWith.get(sessionId);
}

export function forgetStatusCardSpawn(sessionId: string): void {
  spawnedWith.delete(sessionId);
}
