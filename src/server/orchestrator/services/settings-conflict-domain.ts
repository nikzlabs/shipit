import { AsyncLocalStorage } from "node:async_hooks";

/**
 * One queue per domain name, which stands for the stored object an operation writes. Every
 * write through `settings-apply.ts` takes it, whole-object dialog saves included; a GitHub sign-in writes the git identity
 * outside it. It orders writes and does not detect conflicts
 * (docs/299-agent-settings-access/plan.md, The target, and the lock).
 *
 * The queues live for the process, never on a runner: a settings write outlives
 * the turn and the viewer that asked for it.
 */

export type ConflictDomain = string;

export const settingsPayloadDomain: ConflictDomain = "global-settings-payload";
export const gitIdentityDomain: ConflictDomain = "git-identity";
export const releaseChannelDomain: ConflictDomain = "release-channel";
export const reviewerSlotsDomain: ConflictDomain = "reviewer-slots";
export const providerAccountsDomain: ConflictDomain = "provider-accounts";

export function roleDomain(name: string): ConflictDomain {
  return `role:${name}`;
}

export function mcpServerDomain(name: string): ConflictDomain {
  return `mcp-server:${name}`;
}

/** One egress scope — the global allowlist, or one session's. */
export function egressScopeDomain(scope: string): ConflictDomain {
  return `egress:${scope}`;
}

export function repositoryDomain(url: string): ConflictDomain {
  return `repository:${url}`;
}

export function credentialRoutesDomain(serviceId: string, billingMode: string): ConflictDomain {
  return `credential-routes:${serviceId}:${billingMode}`;
}

/** One stored credential, addressed by route id — its label lives here. */
export function credentialRouteDomain(routeId: string): ConflictDomain {
  return `credential-route:${routeId}`;
}

const queues = new Map<ConflictDomain, Promise<unknown>>();

/**
 * Domains this async context holds, so a decision can keep them across its check
 * and the nested `settings-apply.ts` write without waiting on itself.
 */
const held = new AsyncLocalStorage<ReadonlySet<ConflictDomain>>();

/**
 * Run `work` with every named domain held, and release them when it settles.
 *
 * All predecessors are awaited together, so naming order cannot deadlock. A nested
 * call may name only domains its caller holds: taking a new one could deadlock, so
 * it throws.
 */
export async function withConflictDomains<T>(
  domains: readonly ConflictDomain[],
  work: () => Promise<T> | T,
): Promise<T> {
  const outer = held.getStore();
  if (outer) {
    const fresh = domains.filter((domain) => !outer.has(domain));
    if (fresh.length === 0) return work();
    throw new Error(
      `A nested settings write asked for ${fresh.join(", ")}, which its caller does not hold. `
        + "The outer call must name every conflict domain its work takes.",
    );
  }
  const wanted = [...new Set(domains)].sort();
  if (wanted.length === 0) return work();

  const predecessors = wanted.map((domain) => queues.get(domain)).filter((p): p is Promise<unknown> => !!p);
  const run = (async () => {
    await Promise.allSettled(predecessors);
    return held.run(new Set(wanted), work);
  })();
  // Two-arg form on purpose: the successor must wait for the predecessor to
  // SETTLE, and awaiting a rejecting `run` here would leave the rejection
  // unhandled on a promise nobody else owns.
  // eslint-disable-next-line no-restricted-syntax -- Promise two-arg form
  const released = run.then(() => undefined, () => undefined);
  for (const domain of wanted) queues.set(domain, released);
  try {
    return await run;
  } finally {
    // Drop a queue nobody is waiting on, so the map does not grow per role,
    // per MCP server and per repository for the life of the process.
    for (const domain of wanted) {
      if (queues.get(domain) === released) queues.delete(domain);
    }
  }
}

/** Tests only: whether any domain is still held. */
export function conflictDomainsIdle(): boolean {
  return queues.size === 0;
}
