import type { CredentialRoute } from "../../server/shared/types.js";

export interface CredentialStatusWord {
  text: string;
  tone: "warning" | "error";
}

export function credentialStatusWord(
  credential: Pick<CredentialRoute, "status" | "via">,
): CredentialStatusWord | undefined {
  if (credential.status === "ready") return undefined;
  if (credential.status === "authenticating") return { text: "signing in…", tone: "warning" };
  if (credential.via === "string") return { text: "credential rejected", tone: "error" };
  return { text: "reconnect needed", tone: "error" };
}

/**
 * True for a row that looks like a Sign in click that never connected; listing it would flash a
 * card. An account that did connect can look the same, so never delete on this check alone.
 * Both clauses are needed: a connected account can lack `externalId`, and `signOutAccount` puts
 * a connected row back to `unavailable`. A hidden row stays reachable, because the add flow
 * adopts it.
 */
export function isUnconnectedAttempt(account: CredentialRoute): boolean {
  return account.via === "account"
    && account.externalId === undefined
    && (account.status === "unavailable" || account.status === "authenticating");
}
