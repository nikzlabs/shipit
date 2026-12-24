/** Written before the merge call: a failed response does not prove GitHub rejected it. */
import { randomUUID } from "node:crypto";
import type { DatabaseManager } from "../shared/database.js";
import type { SessionInbox } from "./services/session-inbox.js";

/** Only pending requests can be replaced; later states may represent a completed merge. */
export type AgentMergeClaimState = "pending" | "merging" | "settling";

export type AgentMergeMethod = "merge" | "squash" | "rebase";

export function mergeMethodFor(method: string | undefined): AgentMergeMethod {
  return method === "squash" ? "squash" : method === "rebase" ? "rebase" : "merge";
}

export interface AgentMergeClaim {
  sessionId: string;
  repoId: string;
  prNumber: number;
  expectedSha: string;
  state: AgentMergeClaimState;
  method: AgentMergeMethod;
  origin: "direct" | "auto";
  createdAt: string;
  /** Names this one request: a later one can have the same PR, commit and method. */
  armId: string;
}

type NewClaim = Omit<AgentMergeClaim, "state" | "origin" | "createdAt" | "armId">;

interface ClaimRow {
  session_id: string;
  repo_id: string;
  pr_number: number;
  expected_sha: string;
  state: string;
  method: string;
  origin: string;
  created_at: string;
  arm_id: string;
}

export function mergeRecordId(claim: Pick<AgentMergeClaim, "repoId" | "prNumber" | "expectedSha">): string {
  return `agent-merge:${claim.repoId}#${claim.prNumber}@${claim.expectedSha}`;
}

function fromRow(row: ClaimRow): AgentMergeClaim {
  return {
    sessionId: row.session_id,
    repoId: row.repo_id,
    prNumber: row.pr_number,
    expectedSha: row.expected_sha,
    state: row.state === "settling" ? "settling" : row.state === "pending" ? "pending" : "merging",
    method: row.method === "squash" ? "squash" : row.method === "rebase" ? "rebase" : "merge",
    origin: row.origin === "auto" ? "auto" : "direct",
    createdAt: row.created_at,
    armId: row.arm_id,
  };
}

export class AgentMergeClaimStore {
  private db;
  // Block reconciliation during live calls; after restart, reconcile the surviving rows.
  private readonly mergeInFlight = new Set<string>();

  constructor(dbManager: DatabaseManager) {
    this.db = dbManager.db;
  }

  /** docs/343-agent-merge-cancel-notice — held here because every path that ends a request has the store. */
  agentInbox: Pick<SessionInbox, "add" | "tell"> | undefined;

  setAgentInbox(inbox: Pick<SessionInbox, "add" | "tell">): void {
    this.agentInbox = inbox;
  }

  // Revoke unsent calls without deleting rows that may be evidence of a merge.
  private readonly mergeCancelled = new Set<string>();

  markMergeInFlight(sessionId: string): void {
    this.mergeInFlight.add(sessionId);
  }

  clearMergeInFlight(sessionId: string): void {
    this.mergeInFlight.delete(sessionId);
    this.mergeCancelled.delete(sessionId);
  }

  isMergeInFlight(sessionId: string): boolean {
    return this.mergeInFlight.has(sessionId);
  }

  isMergeCancelled(sessionId: string): boolean {
    return this.mergeCancelled.has(sessionId);
  }

  // One settler per session: two would each force the PR's merge effects, and a
  // reconciliation during a direct merge's request would read that merge as open.
  private readonly settling = new Set<string>();

  beginSettlement(sessionId: string): boolean {
    if (this.settling.has(sessionId)) return false;
    this.settling.add(sessionId);
    return true;
  }

  endSettlement(sessionId: string): void {
    this.settling.delete(sessionId);
  }

  private changeListener: (sessionId: string) => void = () => {};

  /** docs/354-session-timers — runs on every write that can add an armed merge or end one. */
  setChangeListener(listener: (sessionId: string) => void): void {
    this.changeListener = listener;
  }

  claim(claim: NewClaim): boolean {
    return this.write(claim, "merging", "direct");
  }

  arm(claim: NewClaim): boolean {
    return this.write(claim, "pending", "auto");
  }

  private write(
    claim: NewClaim,
    state: AgentMergeClaimState,
    origin: "direct" | "auto",
  ): boolean {
    try {
      let written = false;
      this.db.transaction(() => {
        const row = this.db
          .prepare("SELECT state FROM agent_merge_claims WHERE session_id = ?")
          .get(claim.sessionId) as { state: string } | undefined;
        if (row && row.state !== "pending") return;
        this.db.prepare(
          `INSERT OR REPLACE INTO agent_merge_claims
             (session_id, repo_id, pr_number, expected_sha, state, method, origin, created_at, arm_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          claim.sessionId, claim.repoId, claim.prNumber, claim.expectedSha,
          state, claim.method, origin, new Date().toISOString(), randomUUID(),
        );
        written = true;
      })();
      if (written) this.changeListener(claim.sessionId);
      return written;
    } catch (err) {
      console.warn(`[agent-merge] claim refused for ${claim.sessionId}:`, err);
      return false;
    }
  }

  get(sessionId: string): AgentMergeClaim | null {
    const row = this.db
      .prepare("SELECT * FROM agent_merge_claims WHERE session_id = ?")
      .get(sessionId) as ClaimRow | undefined;
    return row ? fromRow(row) : null;
  }

  list(): AgentMergeClaim[] {
    const rows = this.db
      .prepare("SELECT * FROM agent_merge_claims WHERE state != 'pending' ORDER BY created_at")
      .all() as ClaimRow[];
    return rows.map(fromRow);
  }

  getAttempt(sessionId: string): AgentMergeClaim | null {
    const claim = this.get(sessionId);
    return claim && claim.state !== "pending" ? claim : null;
  }

  listPending(): AgentMergeClaim[] {
    const rows = this.db
      .prepare("SELECT * FROM agent_merge_claims WHERE state = 'pending' ORDER BY created_at")
      .all() as ClaimRow[];
    return rows.map(fromRow);
  }

  // Match the full identity: another PR can be armed at the same SHA during an await.
  beginMerging(claim: Pick<AgentMergeClaim, "sessionId" | "expectedSha" | "prNumber" | "repoId" | "method">): boolean {
    const res = this.db.prepare(
      `UPDATE agent_merge_claims SET state = 'merging'
       WHERE session_id = ? AND expected_sha = ? AND pr_number = ? AND repo_id = ? AND method = ?
         AND state = 'pending'`,
    ).run(claim.sessionId, claim.expectedSha, claim.prNumber, claim.repoId, claim.method);
    if (res.changes > 0) this.changeListener(claim.sessionId);
    return res.changes > 0;
  }

  /** Only after GitHub definitively refused; an attempt revoked while in flight stays cancelled. */
  returnToPending(claim: Pick<AgentMergeClaim, "sessionId" | "expectedSha" | "prNumber" | "repoId" | "method">): boolean {
    if (this.mergeCancelled.has(claim.sessionId)) return false;
    const res = this.db.prepare(
      `UPDATE agent_merge_claims SET state = 'pending'
       WHERE session_id = ? AND expected_sha = ? AND pr_number = ? AND repo_id = ? AND method = ?
         AND state = 'merging' AND origin = 'auto'`,
    ).run(claim.sessionId, claim.expectedSha, claim.prNumber, claim.repoId, claim.method);
    if (res.changes > 0) this.changeListener(claim.sessionId);
    return res.changes > 0;
  }

  /** docs/343-agent-merge-cancel-notice req 3 — only for a commit ShipIt itself pushed over `fromSha`. */
  retarget(sessionId: string, fromSha: string, toSha: string): AgentMergeClaim | null {
    let moved: AgentMergeClaim | null = null;
    this.db.transaction(() => {
      const res = this.db.prepare(
        `UPDATE agent_merge_claims SET expected_sha = ?
         WHERE session_id = ? AND expected_sha = ? AND state = 'pending' AND origin = 'auto'`,
      ).run(toSha, sessionId, fromSha);
      if (res.changes > 0) moved = this.get(sessionId);
    })();
    return moved;
  }

  cancelPendingForRepo(repoId: string, record?: (claim: AgentMergeClaim) => void): AgentMergeClaim[] {
    let cancelled: AgentMergeClaim[] = [];
    this.db.transaction(() => {
      const rows = this.db
        .prepare("SELECT * FROM agent_merge_claims WHERE state = 'pending' AND repo_id = ?")
        .all(repoId) as ClaimRow[];
      this.db
        .prepare("DELETE FROM agent_merge_claims WHERE state = 'pending' AND repo_id = ?")
        .run(repoId);
      cancelled = rows.map(fromRow);
      for (const claim of cancelled) record?.(claim);

      const inFlight = this.db
        .prepare("SELECT session_id FROM agent_merge_claims WHERE state = 'merging' AND repo_id = ?")
        .all(repoId) as { session_id: string }[];
      for (const row of inFlight) {
        if (this.mergeInFlight.has(row.session_id)) this.mergeCancelled.add(row.session_id);
      }
    })();
    for (const claim of cancelled) this.changeListener(claim.sessionId);
    return cancelled;
  }

  /** Delete and record atomically; record must be synchronous and do no external I/O. */
  releasePending(
    claim: Pick<AgentMergeClaim, "sessionId" | "expectedSha" | "prNumber" | "repoId" | "method">,
    record?: () => void,
  ): boolean {
    let released = false;
    this.db.transaction(() => {
      const res = this.db.prepare(
        `DELETE FROM agent_merge_claims
         WHERE session_id = ? AND expected_sha = ? AND pr_number = ? AND repo_id = ? AND method = ?
           AND state = 'pending'`,
      ).run(claim.sessionId, claim.expectedSha, claim.prNumber, claim.repoId, claim.method);
      if (res.changes === 0) return;
      record?.();
      released = true;
    })();
    if (released) this.changeListener(claim.sessionId);
    return released;
  }

  /** docs/354-session-timers req 7 — the user disarms this one request; `record` as in `releasePending`. */
  disarm(sessionId: string, armId: string, record: (claim: AgentMergeClaim) => void): AgentMergeClaim | null {
    let disarmed: AgentMergeClaim | null = null;
    this.db.transaction(() => {
      const claim = this.get(sessionId);
      if (claim?.armId !== armId || claim.state !== "pending" || claim.origin !== "auto") return;
      this.db.prepare("DELETE FROM agent_merge_claims WHERE session_id = ?").run(sessionId);
      record(claim);
      disarmed = claim;
    })();
    if (disarmed) this.changeListener(sessionId);
    return disarmed;
  }

  markSettling(sessionId: string, expectedSha: string): boolean {
    const res = this.db.prepare(
      "UPDATE agent_merge_claims SET state = 'settling' WHERE session_id = ? AND expected_sha = ? AND state = 'merging'",
    ).run(sessionId, expectedSha);
    return res.changes > 0;
  }

  release(sessionId: string, expectedSha: string): boolean {
    const res = this.db.prepare(
      "DELETE FROM agent_merge_claims WHERE session_id = ? AND expected_sha = ?",
    ).run(sessionId, expectedSha);
    if (res.changes > 0) this.changeListener(sessionId);
    return res.changes > 0;
  }

  /** With `record`, deletes and records atomically; record must be synchronous and do no external I/O. */
  releaseUnmerged(sessionId: string, expectedSha: string, record?: () => void): boolean {
    let released = false;
    this.db.transaction(() => {
      const res = this.db.prepare(
        "DELETE FROM agent_merge_claims WHERE session_id = ? AND expected_sha = ? AND state = 'merging'",
      ).run(sessionId, expectedSha);
      if (res.changes === 0) return;
      record?.();
      released = true;
    })();
    return released;
  }

  /** Record and delete atomically; record must be synchronous and do no external I/O. */
  releaseAfterRecording(sessionId: string, expectedSha: string, record: () => void): boolean {
    let released = false;
    this.db.transaction(() => {
      const row = this.db
        .prepare("SELECT session_id FROM agent_merge_claims WHERE session_id = ? AND expected_sha = ?")
        .get(sessionId, expectedSha);
      if (!row) return;
      record();
      released = this.release(sessionId, expectedSha);
    })();
    return released;
  }
}
