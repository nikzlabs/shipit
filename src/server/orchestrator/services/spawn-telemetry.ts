import type { AgentId } from "../../shared/types.js";

export type SpawnOutcome =
  | "success"
  | "quota_per_turn"
  | "quota_per_parent"
  | "invalid_request"
  | "parent_missing"
  | "error";

export interface SpawnTelemetryRecord {
  parentSessionId: string;
  spawnedByTurn?: string;
  agentId: AgentId;
  outcome: SpawnOutcome;
  statusCode: number;
  childSessionId?: string;
  errorMessage?: string;
}

export function classifySpawnFailure(
  statusCode: number,
  errorMessage: string,
): Exclude<SpawnOutcome, "success"> {
  if (statusCode === 404) return "parent_missing";
  if (statusCode === 400) return "invalid_request";
  if (statusCode === 429) {
    return errorMessage.toLowerCase().includes("per-turn") ? "quota_per_turn" : "quota_per_parent";
  }
  return "error";
}

export function recordSpawnInvocation(record: SpawnTelemetryRecord): void {
  const parts = [
    `outcome=${record.outcome}`,
    `status=${record.statusCode}`,
    `parent=${record.parentSessionId}`,
    `agent=${record.agentId}`,
  ];
  if (record.spawnedByTurn) parts.push(`turn=${record.spawnedByTurn}`);
  if (record.childSessionId) parts.push(`child=${record.childSessionId}`);
  if (record.errorMessage) {
    const truncated = record.errorMessage.slice(0, 200).replace(/\s+/g, " ");
    parts.push(`error="${truncated}"`);
  }
  console.log(`[spawn-telemetry] ${parts.join(" ")}`);
}
