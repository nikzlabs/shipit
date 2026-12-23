import { containerAddresses } from "./container-discovery.js";
import type { SessionContainer } from "./session-container.js";

/**
 * A container that has ended cannot complete a request, so one that still arrives waits only for
 * ShipIt's own event loop. This is much longer than that.
 */
export const RELEASED_ADDRESS_MS = 30_000;

type Networks = Parameters<typeof containerAddresses>[0];

interface Release {
  sessionId: string;
  endedAt: number;
}

/**
 * The one place that takes an address away from an agent container
 * (docs/201-container-api-trust-boundary, "An agent loses an address before Docker takes it").
 */
export class AgentAddressReleases {
  private readonly released = new Map<string, Release>();
  private readonly progress = new WeakMap<SessionContainer, { open: number; version: number }>();

  /**
   * Call before Docker can free the address, and the returned function after it: Docker can give it
   * to another session's container at once. With `networkName`, only the address on that network.
   */
  release(sc: SessionContainer, networkName?: string): () => void {
    const release: Release = { sessionId: sc.sessionId, endedAt: Infinity };
    for (const [address, network] of sc.otherAddresses ?? []) {
      if (networkName !== undefined && network !== networkName) continue;
      sc.otherAddresses?.delete(address);
      this.released.set(address, release);
    }
    if (networkName === undefined && sc.containerIp) {
      this.released.set(sc.containerIp, release);
      sc.containerIp = "";
    }
    const progress = this.progressOf(sc);
    progress.open++;
    let closed = false;
    return () => {
      if (closed) return;
      closed = true;
      progress.open--;
      progress.version++;
      release.endedAt = performance.now();
    };
  }

  /**
   * Call before asking Docker for the agent's addresses, and the returned function with the answer:
   * its networks, or null when it does not run. It returns false, and does nothing, when a release or
   * a newer answer since then can have made this one old.
   */
  observe(sc: SessionContainer): (networks: Networks | null) => boolean {
    const progress = this.progressOf(sc);
    const { version } = progress;
    const { containerIp } = sc;
    return (networks) => {
      if (progress.open > 0 || progress.version !== version) return false;
      if (networks === null) {
        // One that got its address since then had not started yet.
        if (!containerIp || sc.containerIp !== containerIp) return false;
        this.release(sc)();
        return true;
      }
      progress.version++;
      const current = containerAddresses(networks, sc.containerIp);
      const gone: Release = { sessionId: sc.sessionId, endedAt: performance.now() };
      for (const address of sc.otherAddresses?.keys() ?? []) {
        if (!current.has(address)) this.released.set(address, gone);
      }
      sc.otherAddresses = current;
      return true;
    };
  }

  /**
   * The session whose agent gave this address up, until `forgetBefore`. `leaving`: that agent can
   * still have it. `recent`: a request from that agent can still arrive.
   */
  formerHolder(address: string): { sessionId: string; leaving: boolean; recent: boolean } | undefined {
    const release = this.released.get(address);
    return release && {
      sessionId: release.sessionId,
      leaving: release.endedAt === Infinity,
      recent: performance.now() - release.endedAt < RELEASED_ADDRESS_MS,
    };
  }

  /** Only a listing that began long enough after a release settles who has the address now. */
  forgetBefore(listingBeganAt: number): void {
    for (const [address, release] of this.released) {
      if (listingBeganAt - release.endedAt >= RELEASED_ADDRESS_MS) this.released.delete(address);
    }
  }

  private progressOf(sc: SessionContainer): { open: number; version: number } {
    const known = this.progress.get(sc);
    if (known) return known;
    const fresh = { open: 0, version: 0 };
    this.progress.set(sc, fresh);
    return fresh;
  }
}
