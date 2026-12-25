import crypto from "node:crypto";

/**
 * Protects a base generation for the whole select-to-mount operation
 * (docs/276-shared-package-cache-integrity section 5).
 *
 * Released by its holder, never by time: a slow selection must not lose its lowerdir.
 * Keyed per operation, not per session, because two creation attempts for one session can overlap.
 * Claim under `withScopeLock`, and read the claims under it before a deletion, so that a sweep cannot
 * run between the pointer read and the claim.
 */

const claims = new Map<string, Set<string>>();

export function overlayBaseGenKey(scopeHash: string, generation: number): string {
  return `${scopeHash}/g${generation}`;
}

/** Mint one per select→mount operation, and release it in that operation's `finally`. */
export function newOverlayClaimToken(): string {
  return crypto.randomUUID();
}

export function claimOverlayBaseGeneration(
  scopeHash: string,
  generation: number,
  token: string,
): void {
  const key = overlayBaseGenKey(scopeHash, generation);
  const holders = claims.get(key) ?? new Set<string>();
  holders.add(token);
  claims.set(key, holders);
}

/**
 * Call once the operation's container exists, or the attempt failed — in a `finally`, so a throw
 * between selection and mount cannot leave a generation pinned for the life of the process.
 */
export function releaseOverlayBaseClaims(token: string): void {
  for (const [key, holders] of claims) {
    if (!holders.delete(token)) continue;
    if (holders.size === 0) claims.delete(key);
  }
}

export function liveOverlayBaseClaims(): string[] {
  return [...claims.keys()];
}

export function clearOverlayBaseClaims(): void {
  claims.clear();
}
