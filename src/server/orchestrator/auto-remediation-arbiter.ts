export const CLAIM_TTL_MS = 30 * 60 * 1000;

interface ArbiterEntry {
  owner?: string;
  claimedHeadSha?: string;
  claimedAt?: number;
  /** A poll reported another head during the claim, so the push does not have to be awaited. */
  headMoved?: boolean;
  /** Pre-push SHA; suppress retries until a different head is observed. */
  actedHeadSha?: string;
}

export class RemediationArbiter {
  private entries = new Map<string, ArbiterEntry>();
  private readonly now: () => number;

  constructor(now: () => number = () => Date.now()) {
    this.now = now;
  }

  private entry(sessionId: string): ArbiterEntry {
    let e = this.entries.get(sessionId);
    if (!e) { e = {}; this.entries.set(sessionId, e); }
    return e;
  }

  private reapExpired(sessionId: string): void {
    const e = this.entries.get(sessionId);
    if (!e) return;
    if (e.owner === undefined || e.claimedAt === undefined) return;
    if (this.now() - e.claimedAt < CLAIM_TTL_MS) return;
    console.warn(
      `[remediation-arbiter] claim by "${e.owner}" for ${sessionId} exceeded the ` +
        `${CLAIM_TTL_MS}ms TTL — treating as abandoned and releasing`,
    );
    delete e.owner;
    delete e.claimedAt;
    delete e.claimedHeadSha;
    this.gc(sessionId, e);
  }

  /** Call for every polled head: a resolved verdict never reaches `shouldSuppress`. */
  observeHead(sessionId: string, headSha: string): void {
    const e = this.entries.get(sessionId);
    if (!e || !headSha) return;
    if (e.owner !== undefined && headSha !== e.claimedHeadSha) e.headMoved = true;
    if (e.actedHeadSha !== undefined && headSha !== e.actedHeadSha) this.forgetActedHead(sessionId);
  }

  forgetActedHead(sessionId: string): void {
    const e = this.entries.get(sessionId);
    if (!e) return;
    delete e.actedHeadSha;
    this.gc(sessionId, e);
  }

  shouldSuppress(sessionId: string, headSha: string): boolean {
    this.reapExpired(sessionId);
    this.observeHead(sessionId, headSha);
    const e = this.entries.get(sessionId);
    if (!e) return false;

    if (e.owner !== undefined) return true;

    return e.actedHeadSha !== undefined;
  }

  claim(sessionId: string, headSha: string, owner: string): boolean {
    this.reapExpired(sessionId);
    const e = this.entry(sessionId);
    if (e.owner !== undefined && e.owner !== owner) return false;
    if (e.owner === owner) return true;
    if (e.actedHeadSha !== undefined && headSha === e.actedHeadSha) return false;
    e.owner = owner;
    e.claimedHeadSha = headSha;
    e.claimedAt = this.now();
    delete e.headMoved;
    return true;
  }

  release(sessionId: string, owner: string, opts: { pushed: boolean }): void {
    const e = this.entries.get(sessionId);
    if (e?.owner !== owner) return;
    const acted = e.headMoved ? undefined : e.claimedHeadSha;
    delete e.owner;
    delete e.claimedHeadSha;
    delete e.claimedAt;
    if (opts.pushed && acted) {
      e.actedHeadSha = acted;
    } else {
      this.gc(sessionId, e);
    }
  }

  delete(sessionId: string): void {
    this.entries.delete(sessionId);
  }

  isClaimed(sessionId: string): boolean {
    this.reapExpired(sessionId);
    return this.entries.get(sessionId)?.owner !== undefined;
  }

  private gc(sessionId: string, e: ArbiterEntry): void {
    if (e.owner === undefined && e.claimedHeadSha === undefined && e.actedHeadSha === undefined) {
      this.entries.delete(sessionId);
    }
  }
}
