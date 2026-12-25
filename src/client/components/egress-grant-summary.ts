import type { EgressHostGrantOutcome, EgressHostReach } from "../../server/shared/types.js";

/**
 * Report which surfaces are live only from `liveNow` / `staleUntilRestart`; never infer it
 * from the scope (planning#376). Backticks are markup for `RichErrorText`.
 */

export type EgressGrantKind =

  | "live-everywhere"

  | "next-start"

  | "partly-live"

  | "excluded";

/**
 * Shared by the buttonless row and the after-click report, so both give the same reason
 * (planning#383).
 */
export function egressBlockedReason(reach: EgressHostReach): { headline: string; detail: string } | null {
  if (reach === "blocked-by-deployment") {
    return {
      headline: "This ShipIt can't allow extra hosts.",
      detail:
        "Its network control is set to the built-in floor only, so an allowlist entry has nothing to act on — the same in every session. Whoever runs this ShipIt has to turn DNS-based egress control on.",
    };
  }
  if (reach === "blocked-by-session") {
    return {
      headline: "This session can't reach it whatever the allowlist says.",
      detail:
        "Its network access is off, so it is limited to ShipIt and the model API. Turn network access on for the session to use the host here.",
    };
  }
  return null;
}

export interface EgressGrantSummary {
  kind: EgressGrantKind;

  headline: string;

  detail: string;

  restartSessionId: string | null;
}

/** Plugin containers are created per invocation, so they read the live config. */
const FRESH_CONTAINERS =
  "Anything started from now on has it — including a plugin's own command or install, which runs in a container created per invocation.";

export function summarizeEgressGrant(outcome: EgressHostGrantOutcome): EgressGrantSummary {
  const host = `\`${outcome.host}\``;
  const stale = outcome.staleUntilRestart;
  const forScope =
    outcome.scope === "session"
      ? `${host} is allowed for this session.`
      : `${host} is allowed for every session on this ShipIt.`;

  const blocked = egressBlockedReason(outcome.reach);
  if (blocked) {
    return {
      kind: "excluded",
      headline:
        outcome.scope === "session"
          ? `${host} was added to this session's allowlist.`
          : `${host} was added for every session on this ShipIt.`,
      detail: `${blocked.headline} ${blocked.detail}`,
      restartSessionId: null,
    };
  }

  if (stale.length === 0 && outcome.liveNow.includes("agent")) {
    return {
      kind: "live-everywhere",
      headline: forScope,
      detail:
        outcome.scope === "session"
          ? "It is live now — the agent, any running service, and anything started from now on all have it. No restart needed."
          : "Egress containment is not in effect here, so nothing was blocking it.",
      restartSessionId: null,
    };
  }

  if (stale.length === 0) {
    return {
      kind: "next-start",
      headline: forScope,
      detail: `${FRESH_CONTAINERS} Nothing running here is holding an older allowlist.`,
      restartSessionId: null,
    };
  }

  return {
    kind: "partly-live",
    headline: forScope,
    detail: `${FRESH_CONTAINERS} ${
      outcome.restartSessionId
        ? "This session's agent and any running service keep the old allowlist until they restart."
        : "Sessions already running keep the old allowlist until their containers restart."
    }`,
    restartSessionId: outcome.restartSessionId,
  };
}
