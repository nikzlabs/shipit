import type { ApplyOutcome } from "../../shared/settings-catalogue/apply-outcome.js";
import { ServiceError } from "./types.js";

/** For the outcome of `CredentialStore.transact`: a write that was rolled back must not answer as saved. */
export function requireSaved(outcome: ApplyOutcome): void {
  if (outcome.status === "partial") {
    // The detail speaks for the failed write alone, and says that nothing was saved.
    throw new ServiceError(500, "ShipIt saved only a part of the change, because it could not write its credential store. Check the current values, then try again.");
  }
  if (outcome.status !== "applied") {
    throw new ServiceError(500, outcome.detail ?? "ShipIt could not save the change");
  }
}
