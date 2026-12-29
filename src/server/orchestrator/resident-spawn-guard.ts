import type { ServiceMcpServer } from "../shared/types/mcp-types.js";
import type { SessionRunnerInterface } from "./session-runner.js";
import type { AgentCardMode } from "./agent-card-mode.js";
import { forgetStatusCardSpawn, statusCardSpawnValue } from "./session-status-spawn-record.js";
import { forgetMcpSignInSpawn, mcpSignInSpawnKey } from "./mcp-sign-in-spawn-record.js";
import { getAgentCapabilities } from "../shared/agent-registry.js";
import { differOnlyByRelayed, forgetServiceMcpSpawn, serviceMcpSetKey, serviceMcpSpawnKey } from "./service-mcp.js";

/** For a flow whose next turn needs a process of its own. False when there was none. */
export function retireResident(runner: SessionRunnerInterface): boolean {
  const resident = runner.getAgent();
  if (!resident) return false;
  // Clearing the slot bypasses displacement handling. Settle before removing its listeners.
  resident.emit("superseded");
  // Prevent kill's done event from repeating the previous turn's terminal flow.
  try {
    resident.removeAllListeners();
  } catch {
    // Best-effort listener cleanup.
  }
  try {
    resident.kill();
  } catch {
    // Already gone.
  }
  if (runner.getAgent() === resident) runner.setAgent(null);
  runner.isStreamingActive = false;
  runner.appliedSpawnIdentity = undefined;
  // The exiting CLI reaps its tasks; stale counts would prevent idle reclamation.
  runner.clearBackgroundTasks();
  return true;
}

/**
 * A process that ends with its turn stays in the slot until it has exited, seconds after the
 * result, and drops a prompt sent to it. The next turn starts a process of its own.
 */
export function releaseResidentThatEndsWithTurn(
  runner: SessionRunnerInterface | null | undefined,
): boolean {
  const resident = runner?.getAgent();
  if (!runner?.isStreamingActive || !resident) return false;
  if (!getAgentCapabilities(resident.agentId)?.processEndsWithTurn) return false;
  // `reused` never touches the finished turn's lease and push; `superseded` can, outside its sequence.
  resident.emit("reused");
  resident.removeAllListeners();
  return retireResident(runner);
}

/**
 * docs/007 req 7 — a resident holds the conversation from before a rewind, and only a spawn
 * forks it at the rewind point. The rewind retires an idle resident itself; this catches
 * one that was busy then, or adopted since.
 */
export function releaseResidentOnPendingRewind(
  runner: SessionRunnerInterface | null | undefined,
  agentResumeAt: string | undefined,
): boolean {
  if (!runner || agentResumeAt === undefined) return false;
  if (!retireResident(runner)) return false;
  console.log(
    `[spawn-switch] released resident agent for ${runner.sessionId}: `
    + "a rewind point is pending, so the turn spawns and forks the conversation there",
  );
  return true;
}

// Model, endpoint and credentials are fixed at spawn; changes require a new process.
export function releaseResidentOnSpawnChange(
  runner: SessionRunnerInterface | null | undefined,
  desiredIdentity: string | undefined,
): boolean {
  if (!runner) return false;
  const applied = runner.appliedSpawnIdentity;
  // Adopted processes can have an unknown identity; do not respawn them every turn.
  if (applied === undefined || applied === desiredIdentity) return false;
  if (!retireResident(runner)) return false;
  console.log(
    `[spawn-switch] released resident agent for ${runner.sessionId}: `
    + `spawned as ${applied}, session now selects ${desiredIdentity ?? "the agent default"}`,
  );
  return true;
}

/**
 * docs/303-session-status-card req 21, docs/359-agent-cards-per-session req 4: the tool list and the
 * prompt are fixed at spawn, so a changed card mode needs a new process.
 */
export function releaseResidentOnStatusCardChange(
  runner: SessionRunnerInterface | null | undefined,
  mode: AgentCardMode,
): boolean {
  if (!runner) return false;
  const applied = statusCardSpawnValue(runner.sessionId);
  // An adopted process, or one from before a restart, has no record; the next
  // spawn writes one rather than this retiring it every turn.
  if (applied === undefined || applied === mode) return false;
  if (!retireResident(runner)) return false;
  // The record is rewritten by the spawn this turn makes; forgetting it keeps a
  // failed spawn from retiring the next process on a value it never had.
  forgetStatusCardSpawn(runner.sessionId);
  console.log(
    `[spawn-switch] released resident agent for ${runner.sessionId}: `
    + `spawned with the agent card mode "${applied}", which is now "${mode}"`,
  );
  return true;
}

/**
 * docs/303-session-status-card req 21: retires the idle residents when the setting changes. That
 * includes an adopted one with no recorded spawn value, which `releaseResidentOnStatusCardChange`
 * skips. A resident that is mid-turn or has background work is left for that check at a later turn;
 * killing a process mid-turn would lose the turn.
 */
export function releaseResidentsOnStatusCardToggle(
  registry: {
    listActive(): string[];
    get(sessionId: string): SessionRunnerInterface | undefined;
  },
  enabled: boolean,
): number {
  return releaseIdleResidents(
    registry,
    registry.listActive(),
    `the session status card setting is now ${enabled ? "on" : "off"}`,
  );
}

export function releaseIdleResidents(
  registry: { get(sessionId: string): SessionRunnerInterface | undefined },
  sessionIds: readonly string[],
  reason: string,
): number {
  let released = 0;
  for (const sessionId of sessionIds) {
    const runner = registry.get(sessionId);
    if (runner && releaseResidentForToggle(runner)) released += 1;
  }
  if (released > 0) console.log(`[spawn-switch] released ${released} idle resident agent(s): ${reason}`);
  return released;
}

function releaseResidentForToggle(runner: SessionRunnerInterface): boolean {
  if (runner.running) return false;
  // A one-shot process commits its turn when it exits, after its result cleared `running`.
  // It serves no later turn, so it needs no release.
  if (!runner.isStreamingActive) return false;
  if (runner.backgroundWorkDescriptions.length > 0) return false;
  if (!retireResident(runner)) return false;
  forgetStatusCardSpawn(runner.sessionId);
  return true;
}

/**
 * docs/327-service-mcp-servers — a resident holds the MCP servers it has. An
 * added server normally reaches it while it runs (`syncServiceMcp`); this
 * catches a set it could not take that way: a changed or removed server, a name
 * outside its tool allowlist, or a worker that did not answer. Null (shipit.yaml
 * unreadable) retires nothing. A change of only the servers that ShipIt calls (docs/358) comes from
 * the account's settings and reaches every session, so it does not end background work.
 */
export function releaseResidentOnServiceMcpChange(
  runner: SessionRunnerInterface | null | undefined,
  servers: readonly ServiceMcpServer[] | null,
): boolean {
  if (!runner || servers === null) return false;
  const applied = serviceMcpSpawnKey(runner.sessionId);
  if (applied === undefined) {
    // An adopted process: ask the worker what it holds, for the next turn's comparison.
    void runner.syncServiceMcp?.();
    return false;
  }
  const desired = serviceMcpSetKey(servers);
  if (applied === desired) return false;
  if (runner.backgroundWorkDescriptions.length > 0 && differOnlyByRelayed(applied, desired)) return false;
  if (!retireResident(runner)) return false;
  forgetServiceMcpSpawn(runner.sessionId);
  console.log(
    `[spawn-switch] released resident agent for ${runner.sessionId}: `
    + `the MCP servers ShipIt gives it changed in a way a running process cannot take`,
  );
  return true;
}

/**
 * docs/344-mcp-server-sign-in — the user connected, reconnected or disconnected an MCP
 * server since this process started. Background work is not ended for it; the turn after
 * that work compares again.
 */
export function releaseResidentOnMcpSignInChange(
  runner: SessionRunnerInterface | null | undefined,
  key: string | undefined,
): boolean {
  if (!runner || key === undefined) return false;
  const applied = mcpSignInSpawnKey(runner.sessionId);
  if (applied === undefined || applied === key) return false;
  if (runner.backgroundWorkDescriptions.length > 0) return false;
  if (!retireResident(runner)) return false;
  forgetMcpSignInSpawn(runner.sessionId);
  console.log(
    `[spawn-switch] released resident agent for ${runner.sessionId}: `
    + `an MCP server sign-in changed since it started`,
  );
  return true;
}

// Key rotation does not change route identity. Defer retirement while work is active.
export function releaseResidentForCredentialChange(
  runner: SessionRunnerInterface | null | undefined,
): boolean {
  if (!runner || runner.running) return false;
  // As in `releaseResidentForToggle`: a one-shot process still commits its turn at its exit.
  if (!runner.isStreamingActive) return false;
  if (runner.backgroundWorkDescriptions.length > 0) return false;
  if (!retireResident(runner)) return false;
  console.log(
    `[credentials] released resident agent for ${runner.sessionId} — a credential changed, `
    + `so the next turn respawns with the credentials the store now holds`,
  );
  return true;
}
