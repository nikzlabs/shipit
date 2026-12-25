/**
 * docs/303-session-status-card req 21: the `advanced.sessionStatusCard` value each session's resident
 * agent was spawned with. The value is fixed at spawn, so `buildAgentRunParams` records it; for an
 * adopted process it is restored from what the worker kept. With no record,
 * `releaseResidentOnStatusCardChange` leaves the process alone.
 */
const spawnedWith = new Map<string, boolean>();

export function recordStatusCardSpawn(sessionId: string, sessionStatusCard: boolean): void {
  spawnedWith.set(sessionId, sessionStatusCard);
}

export function statusCardSpawnValue(sessionId: string): boolean | undefined {
  return spawnedWith.get(sessionId);
}

export function forgetStatusCardSpawn(sessionId: string): void {
  spawnedWith.delete(sessionId);
}
