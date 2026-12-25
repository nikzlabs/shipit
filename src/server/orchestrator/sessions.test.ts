import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { DatabaseManager } from "../shared/database.js";
import {
  SessionManager,
  billingModeForRoute,
  filterVisibleInSidebar,
  holdsActiveReservation,
  MAX_MERGED_SESSIONS_PER_REPO,
  toListRow,
} from "./sessions.js";
import { doneSessionTest, isTerminalPrResolved, isWorkResolved } from "../shared/session-resolution.js";
import type { SessionInfo } from "../shared/types.js";
import { ChatHistoryManager } from "./chat-history.js";
import { UsageManager } from "./usage.js";
import { deleteSession } from "./services/session.js";
import { selectionExists } from "../shared/catalogue/index.js";

function seedProviderRoute(
  dbManager: DatabaseManager,
  id: string,
  route: { kind: string; routeId: string; serviceId: string; billingMode: string },
): void {
  dbManager.db.prepare(
    `UPDATE sessions
     SET provider_route_kind = ?, provider_route_id = ?,
         provider_route_service_id = ?, provider_route_billing_mode = ?
     WHERE id = ?`,
  ).run(route.kind, route.routeId, route.serviceId, route.billingMode, id);
}

describe("SessionManager", () => {
  let dbManager: DatabaseManager;

  beforeEach(() => {
    dbManager = new DatabaseManager(":memory:");
  });

  afterEach(() => {
    dbManager.close();
  });

  describe("docs/316-done-sessions-return-memory req 5: touchUnlessResolved", () => {
    function mergedEarlier(mgr: SessionManager): void {
      mgr.track("sess-1");
      dbManager.db.prepare(
        "UPDATE sessions SET last_used_at = '2020-01-01T00:00:00.000Z', merged_at = '2020-01-01 00:00:05' WHERE id = ?",
      ).run("sess-1");
    }

    it("does not reopen a session whose PR merged during the turn", () => {
      const mgr = new SessionManager(dbManager);
      mergedEarlier(mgr);
      mgr.touchUnlessResolved("sess-1");
      expect(isTerminalPrResolved(mgr.get("sess-1")!)).toBe(true);
    });

    it("does not reopen it either when a question waits, so the answer lets it rest (req 12)", () => {
      const mgr = new SessionManager(dbManager);
      mergedEarlier(mgr);
      mgr.setAwaitingAnswer("sess-1", true);
      mgr.touchUnlessResolved("sess-1");
      expect(isWorkResolved(mgr.get("sess-1")!)).toBe(false);
      mgr.setAwaitingAnswer("sess-1", false);
      expect(isWorkResolved(mgr.get("sess-1")!)).toBe(true);
    });

    it("still records use of a session that is not resolved", () => {
      const mgr = new SessionManager(dbManager);
      mgr.track("sess-1");
      dbManager.db.prepare("UPDATE sessions SET last_used_at = '2020-01-01T00:00:00.000Z' WHERE id = ?").run("sess-1");
      mgr.touchUnlessResolved("sess-1");
      expect(mgr.get("sess-1")!.lastUsedAt > "2020-01-02").toBe(true);
    });

    it("records the merge to the millisecond, so a turn in the same second is ordered right", () => {
      const mgr = new SessionManager(dbManager);
      mgr.track("sess-1");
      mgr.markMerged("sess-1");
      expect(mgr.get("sess-1")!.mergedAt).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
      expect(isTerminalPrResolved(mgr.get("sess-1")!)).toBe(true);
    });

    it("a new turn after the merge still reopens it", () => {
      const mgr = new SessionManager(dbManager);
      mergedEarlier(mgr);
      mgr.track("sess-1");
      expect(isTerminalPrResolved(mgr.get("sess-1")!)).toBe(false);
    });
  });

  describe("originRoleName (docs/264-agent-roles req 14)", () => {
    it("records the role a session was created from, and reads it back", () => {
      const mgr = new SessionManager(dbManager);
      mgr.track("sess-1");
      mgr.setOriginRoleName("sess-1", "deep dive");
      expect(mgr.get("sess-1")?.originRoleName).toBe("deep dive");
    });

    it("is absent for a session no role started", () => {
      const mgr = new SessionManager(dbManager);
      mgr.track("sess-1");
      expect(mgr.get("sess-1")?.originRoleName).toBeUndefined();
    });

    it("cannot be rewritten by a second write", () => {
      const mgr = new SessionManager(dbManager);
      mgr.track("sess-1");
      mgr.setOriginRoleName("sess-1", "deep dive");
      mgr.setOriginRoleName("sess-1", "something else");
      expect(mgr.get("sess-1")?.originRoleName).toBe("deep dive");
    });
  });

  it("starts with an empty list when no sessions exist", () => {
    const mgr = new SessionManager(dbManager);
    expect(mgr.list()).toEqual([]);
  });

  it("tracks a new session", () => {
    const mgr = new SessionManager(dbManager);
    const session = mgr.track("sess-1", "My first session");

    expect(session.id).toBe("sess-1");
    expect(session.title).toBe("My first session");
    expect(session.createdAt).toBeTruthy();
    expect(session.lastUsedAt).toBeTruthy();
  });

  it("updates lastUsedAt and title when tracking an existing session", () => {
    const mgr = new SessionManager(dbManager);
    const original = mgr.track("sess-1", "Original title");

    const updated = mgr.track("sess-1", "Updated title");
    expect(updated.id).toBe("sess-1");
    expect(updated.title).toBe("Updated title");
    expect(updated.createdAt).toBe(original.createdAt);
    expect(updated.lastUsedAt).toBeTruthy();
  });

  it("uses default title when none provided", () => {
    const mgr = new SessionManager(dbManager);
    const session = mgr.track("sess-1");
    expect(session.title).toBe("New session");
  });

  it("does not overwrite title with undefined on re-track", () => {
    const mgr = new SessionManager(dbManager);
    mgr.track("sess-1", "Keep this title");
    const updated = mgr.track("sess-1");
    expect(updated.title).toBe("Keep this title");
  });

  it("lists sessions sorted by lastUsedAt (most recent first)", () => {
    const mgr = new SessionManager(dbManager);
    mgr.track("old", "Old session");
    mgr.track("new", "New session");

    const list = mgr.list();
    expect(list).toHaveLength(2);
    expect(list[0].id).toBe("new");
    expect(list[1].id).toBe("old");
  });

  it("deletes a session by id", () => {
    const mgr = new SessionManager(dbManager);
    mgr.track("sess-1", "To delete");
    mgr.track("sess-2", "To keep");

    const deleted = mgr.delete("sess-1");
    expect(deleted).toBe(true);
    expect(mgr.list()).toHaveLength(1);
    expect(mgr.list()[0].id).toBe("sess-2");
  });

  it("returns false when deleting a non-existent session", () => {
    const mgr = new SessionManager(dbManager);
    expect(mgr.delete("nonexistent")).toBe(false);
  });

  it("docs/138: agentPinned defaults to false and is set by setAgentPinned", () => {
    const mgr = new SessionManager(dbManager);
    mgr.track("sess-1", "Pin me");
    expect(mgr.get("sess-1")!.agentPinned).toBeUndefined();

    mgr.setAgentId("sess-1", "claude");
    mgr.setAgentPinned("sess-1");

    const reloaded = new SessionManager(dbManager).get("sess-1")!;
    expect(reloaded.agentId).toBe("claude");
    expect(reloaded.agentPinned).toBe(true);
  });

  it("docs/182: lastTurnErrored defaults to false and round-trips via setLastTurnErrored", () => {
    const mgr = new SessionManager(dbManager);
    mgr.track("sess-1", "Maybe errors");
    expect(mgr.get("sess-1")!.lastTurnErrored).toBeUndefined();

    mgr.setLastTurnErrored("sess-1", true);
    expect(new SessionManager(dbManager).get("sess-1")!.lastTurnErrored).toBe(true);

    mgr.setLastTurnErrored("sess-1", false);
    expect(new SessionManager(dbManager).get("sess-1")!.lastTurnErrored).toBeUndefined();
  });

  it("docs/186: autoFixCiPaused defaults to false and round-trips via setAutoFixCiPaused", () => {
    const mgr = new SessionManager(dbManager);
    mgr.track("sess-1", "Pausable");
    expect(mgr.get("sess-1")!.autoFixCiPaused).toBeUndefined();

    mgr.setAutoFixCiPaused("sess-1", true);
    expect(new SessionManager(dbManager).get("sess-1")!.autoFixCiPaused).toBe(true);

    mgr.setAutoFixCiPaused("sess-1", false);
    expect(new SessionManager(dbManager).get("sess-1")!.autoFixCiPaused).toBeUndefined();
  });

  it("docs/338 req 3: autoResolveConflictsPaused defaults to false and survives a new manager", () => {
    const mgr = new SessionManager(dbManager);
    mgr.track("sess-1", "Pausable");
    expect(mgr.get("sess-1")!.autoResolveConflictsPaused).toBeUndefined();

    mgr.setAutoResolveConflictsPaused("sess-1", true);
    expect(new SessionManager(dbManager).get("sess-1")!.autoResolveConflictsPaused).toBe(true);
    expect(mgr.get("sess-1")!.autoFixCiPaused).toBeUndefined();

    mgr.setAutoResolveConflictsPaused("sess-1", false);
    expect(new SessionManager(dbManager).get("sess-1")!.autoResolveConflictsPaused).toBeUndefined();
  });

  it("docs/322: the answer hold defaults to off and survives a new manager (req 5)", () => {
    const mgr = new SessionManager(dbManager);
    mgr.track("sess-1", "Asks");
    expect(mgr.isAwaitingAnswer("sess-1")).toBe(false);

    mgr.setAwaitingAnswer("sess-1", true);
    expect(new SessionManager(dbManager).isAwaitingAnswer("sess-1")).toBe(true);

    mgr.setAwaitingAnswer("sess-1", false);
    expect(new SessionManager(dbManager).isAwaitingAnswer("sess-1")).toBe(false);
    expect(mgr.isAwaitingAnswer("no-such-session")).toBe(false);
  });

  it("docs/322-question-holds-automatic-turns req 8: held turns are saved in order, survive a new manager, and keep one row per delivery", () => {
    const mgr = new SessionManager(dbManager);
    mgr.track("sess-1", "Asks");
    const settled: string[] = [];
    mgr.holdTurn("sess-1", {
      text: "[ci-fix] CI failed",
      execution: "dispatched",
      automatic: true,
      onTurnComplete: (o) => settled.push(o.status),
    });
    mgr.holdTurn("sess-1", { text: "Child PR #42 merged", execution: "dispatched", automatic: true, deliveryId: "watch-1:1" });
    // A retried delivery is the same held turn.
    mgr.holdTurn("sess-1", { text: "Child PR #42 merged", execution: "dispatched", automatic: true, deliveryId: "watch-1:1" });

    const held = mgr.heldTurns("sess-1");
    expect(held.map((m) => m.text)).toEqual(["[ci-fix] CI failed", "Child PR #42 merged"]);
    expect(held[0]).toMatchObject({ execution: "dispatched", automatic: true });
    held[0]!.onTurnComplete?.({ status: "completed" } as never);
    expect(settled).toEqual(["completed"]);
    expect(mgr.hasHeldDelivery("sess-1", "watch-1:1")).toBe(true);

    // A restart keeps the turns, though not the process-bound callbacks.
    const restarted = new SessionManager(dbManager).heldTurns("sess-1");
    expect(restarted.map((m) => m.text)).toEqual(["[ci-fix] CI failed", "Child PR #42 merged"]);
    expect(restarted[0]!.onTurnComplete).toBeUndefined();

    mgr.forgetHeldTurn(held[0]!.heldId!);
    expect(mgr.heldTurns("sess-1").map((m) => m.text)).toEqual(["Child PR #42 merged"]);
  });

  it("docs/150: reads a stored provider route", () => {
    const mgr = new SessionManager(dbManager);
    mgr.track("sess-1", "Route me");

    seedProviderRoute(dbManager, "sess-1", {
      kind: "account", routeId: "claude-default", serviceId: "anthropic", billingMode: "sub",
    });

    const reloaded = new SessionManager(dbManager).get("sess-1")!;
    expect(reloaded.providerRouteKind).toBe("account");
    expect(reloaded.providerRouteId).toBe("claude-default");
    expect(reloaded.providerRouteServiceId).toBe("anthropic");
    expect(reloaded.providerRouteBillingMode).toBe("sub");
  });

  it("persists sessions across manager instances", () => {
    const mgr1 = new SessionManager(dbManager);
    mgr1.track("sess-1", "Persisted");

    const mgr2 = new SessionManager(dbManager);
    const list = mgr2.list();
    expect(list).toHaveLength(1);
    expect(list[0].id).toBe("sess-1");
    expect(list[0].title).toBe("Persisted");
  });

  it("renames a session by id", () => {
    const mgr = new SessionManager(dbManager);
    mgr.track("sess-1", "Original");
    const renamed = mgr.rename("sess-1", "Renamed");
    expect(renamed).not.toBeNull();
    expect(renamed!.id).toBe("sess-1");
    expect(renamed!.title).toBe("Renamed");

    const mgr2 = new SessionManager(dbManager);
    expect(mgr2.list()[0].title).toBe("Renamed");
  });

  it("returns null when renaming a non-existent session", () => {
    const mgr = new SessionManager(dbManager);
    expect(mgr.rename("nonexistent", "New name")).toBeNull();
  });

  it("list() returns independent copies", () => {
    const mgr = new SessionManager(dbManager);
    mgr.track("sess-1");
    const list = mgr.list();
    list.push({ id: "fake", title: "fake", createdAt: "", lastUsedAt: "", remoteUrl: "" });
    expect(mgr.list()).toHaveLength(1);
  });

  describe("markStarted", () => {
    it("resets createdAt to the current time", async () => {
      const mgr = new SessionManager(dbManager);
      const original = mgr.track("sess-1", "Warm session");
      await new Promise((r) => setTimeout(r, 5));
      mgr.markStarted("sess-1");
      const updated = mgr.get("sess-1")!;
      expect(updated.createdAt > original.createdAt).toBe(true);
      expect(updated.lastUsedAt > original.lastUsedAt).toBe(true);
    });

    it("is a no-op for unknown ids", () => {
      const mgr = new SessionManager(dbManager);
      mgr.markStarted("nonexistent");
      expect(mgr.list()).toEqual([]);
    });
  });

  describe("setRemoteUrl", () => {
    it("stores a remote URL without the credential someone embedded in it", () => {
      const mgr = new SessionManager(dbManager);
      mgr.track("sess-1", "S");
      mgr.setRemoteUrl("sess-1", "https://x-access-token:pw@github.com/user/repo.git");

      expect(mgr.get("sess-1")?.remoteUrl).toBe("https://github.com/user/repo.git");
      expect(
        dbManager.db.prepare("SELECT remote_url FROM sessions WHERE id = ?").get("sess-1"),
      ).toEqual({ remote_url: "https://github.com/user/repo.git" });
    });
  });

  describe("PR status snapshot", () => {
    function makeStatus(overrides: Partial<{
      sessionId: string;
      prNumber: number;
      prState: "open" | "merged" | "closed";
    }> = {}) {
      return {
        sessionId: overrides.sessionId ?? "sess-1",
        prNumber: overrides.prNumber ?? 42,
        prUrl: "https://github.com/o/r/pull/42",
        prTitle: "Add thing",
        prBody: "",
        prState: overrides.prState ?? "open",
        baseBranch: "main",
        headBranch: "shipit/feature",
        insertions: 10,
        deletions: 2,
        checks: { state: "success" as const, total: 1, passed: 1, failed: 0, pending: 0 },
        mergeable: "mergeable" as const,
        reviewDecision: "none" as const,
        autoMergeEnabled: false,
      };
    }

    it("persists and retrieves a PR status snapshot", () => {
      const mgr = new SessionManager(dbManager);
      mgr.track("sess-1", "Test");
      mgr.setPrStatus("sess-1", makeStatus());

      const all = mgr.getAllPrStatuses();
      expect(all).toHaveLength(1);
      expect(all[0]).toMatchObject({ sessionId: "sess-1", prNumber: 42, prState: "open" });
    });

    it("retains the snapshot after archiving", () => {
      const mgr = new SessionManager(dbManager);
      mgr.track("sess-1", "Test");
      mgr.setPrStatus("sess-1", makeStatus({ prState: "merged" }));

      mgr.archive("sess-1");

      expect(mgr.list()).toHaveLength(0);
      const all = mgr.getAllPrStatuses();
      expect(all).toHaveLength(1);
      expect(all[0]).toMatchObject({ sessionId: "sess-1", prState: "merged" });
    });

    it("clears the snapshot when set to null", () => {
      const mgr = new SessionManager(dbManager);
      mgr.track("sess-1", "Test");
      mgr.setPrStatus("sess-1", makeStatus());
      mgr.setPrStatus("sess-1", null);

      expect(mgr.getAllPrStatuses()).toEqual([]);
    });

    it("survives a manager restart (DB round-trip)", () => {
      const mgr = new SessionManager(dbManager);
      mgr.track("sess-1", "Test");
      mgr.setPrStatus("sess-1", makeStatus({ prState: "merged" }));

      const mgr2 = new SessionManager(dbManager);
      const all = mgr2.getAllPrStatuses();
      expect(all).toHaveLength(1);
      expect(all[0]).toMatchObject({ sessionId: "sess-1", prState: "merged" });
    });

    it("ignores corrupt JSON without crashing", () => {
      const mgr = new SessionManager(dbManager);
      mgr.track("sess-1", "Test");
      dbManager.db.prepare("UPDATE sessions SET pr_status = ? WHERE id = ?").run("{not-json", "sess-1");
      expect(() => mgr.getAllPrStatuses()).not.toThrow();
      expect(mgr.getAllPrStatuses()).toEqual([]);
    });
  });

  describe("docs/194: merge→issue-lifecycle fire-once guard", () => {
    it("reports a key as applied only after it is marked", () => {
      const mgr = new SessionManager(dbManager);
      mgr.track("sess-1", "Test");

      expect(mgr.hasAppliedMergeIssueEffect("sess-1", "7:42:completed")).toBe(false);
      mgr.markAppliedMergeIssueEffect("sess-1", "7:42:completed");
      expect(mgr.hasAppliedMergeIssueEffect("sess-1", "7:42:completed")).toBe(true);
    });

    it("scopes keys per session and per effect", () => {
      const mgr = new SessionManager(dbManager);
      mgr.track("sess-1", "Test");
      mgr.track("sess-2", "Test");
      mgr.markAppliedMergeIssueEffect("sess-1", "7:42:completed");

      expect(mgr.hasAppliedMergeIssueEffect("sess-1", "7:42:resolved-comment")).toBe(false);
      expect(mgr.hasAppliedMergeIssueEffect("sess-2", "7:42:completed")).toBe(false);
    });

    it("accumulates multiple keys and is idempotent on re-mark", () => {
      const mgr = new SessionManager(dbManager);
      mgr.track("sess-1", "Test");
      mgr.markAppliedMergeIssueEffect("sess-1", "7:1:completed");
      mgr.markAppliedMergeIssueEffect("sess-1", "7:2:completed");
      mgr.markAppliedMergeIssueEffect("sess-1", "7:1:completed");

      expect(mgr.hasAppliedMergeIssueEffect("sess-1", "7:1:completed")).toBe(true);
      expect(mgr.hasAppliedMergeIssueEffect("sess-1", "7:2:completed")).toBe(true);
      const raw = dbManager.db
        .prepare("SELECT merge_issue_effects FROM sessions WHERE id = ?")
        .get("sess-1") as { merge_issue_effects: string };
      expect(JSON.parse(raw.merge_issue_effects)).toEqual(["7:1:completed", "7:2:completed"]);
    });

    it("survives a manager restart (DB round-trip)", () => {
      const mgr = new SessionManager(dbManager);
      mgr.track("sess-1", "Test");
      mgr.markAppliedMergeIssueEffect("sess-1", "7:42:completed");

      const mgr2 = new SessionManager(dbManager);
      expect(mgr2.hasAppliedMergeIssueEffect("sess-1", "7:42:completed")).toBe(true);
    });

    it("treats corrupt JSON as not-applied without crashing", () => {
      const mgr = new SessionManager(dbManager);
      mgr.track("sess-1", "Test");
      dbManager.db.prepare("UPDATE sessions SET merge_issue_effects = ? WHERE id = ?").run("{not-json", "sess-1");
      expect(mgr.hasAppliedMergeIssueEffect("sess-1", "7:42:completed")).toBe(false);
      expect(() => mgr.markAppliedMergeIssueEffect("sess-1", "7:42:completed")).not.toThrow();
      expect(mgr.hasAppliedMergeIssueEffect("sess-1", "7:42:completed")).toBe(true);
    });
  });

  describe("markClosed / reopen", () => {
    it("stamps closed_at and demotes the session to Recently resolved", () => {
      const mgr = new SessionManager(dbManager);
      mgr.track("sess-1", "Test");
      mgr.setRemoteUrl("sess-1", "https://github.com/o/r.git");

      expect(mgr.markClosed("sess-1")).toBe(true);
      expect(mgr.get("sess-1")?.closedAt).toBeTruthy();
    });

    it("does not downgrade an already-merged session to closed", () => {
      const mgr = new SessionManager(dbManager);
      mgr.track("sess-1", "Test");
      mgr.markMerged("sess-1");

      expect(mgr.markClosed("sess-1")).toBe(false);
      const s = mgr.get("sess-1");
      expect(s?.mergedAt).toBeTruthy();
      expect(s?.closedAt).toBeFalsy();
    });

    it("clears closed_at when the PR is observed open again (reopened)", () => {
      const mgr = new SessionManager(dbManager);
      mgr.track("sess-1", "Test");
      mgr.markClosed("sess-1");
      expect(mgr.get("sess-1")?.closedAt).toBeTruthy();

      mgr.setPrStatus("sess-1", {
        sessionId: "sess-1", prNumber: 7, prUrl: "u", prTitle: "t", prBody: "",
        prState: "open", baseBranch: "main", headBranch: "shipit/x",
        insertions: 1, deletions: 0,
        checks: { state: "none", total: 0, passed: 0, failed: 0, pending: 0 },
        mergeable: "unknown", reviewDecision: "none", autoMergeEnabled: false,
      });
      expect(mgr.get("sess-1")?.closedAt).toBeFalsy();
    });
  });

  describe("docs/202: clearMerged (re-arm after rebase)", () => {
    const breadcrumb = { number: 42, url: "https://github.com/o/r/pull/42", title: "Old PR", baseBranch: "main" };

    it("clears merged_at and stashes the previousMergedPr breadcrumb", () => {
      const mgr = new SessionManager(dbManager);
      mgr.track("sess-1", "Test");
      mgr.setRemoteUrl("sess-1", "https://github.com/o/r.git");
      mgr.markMerged("sess-1");
      expect(mgr.get("sess-1")?.mergedAt).toBeTruthy();

      expect(mgr.clearMerged("sess-1", breadcrumb)).toBe(true);
      const s = mgr.get("sess-1");
      expect(s?.mergedAt).toBeFalsy();
      expect(s?.previousMergedPr).toEqual(breadcrumb);
    });

    it("returns a session to the Active sidebar group after clearMerged", () => {
      const mgr = new SessionManager(dbManager);
      mgr.track("sess-1", "Test");
      mgr.setRemoteUrl("sess-1", "https://github.com/o/r.git");
      mgr.markMerged("sess-1");
      expect(mgr.get("sess-1")?.mergedAt).toBeTruthy();

      mgr.clearMerged("sess-1", breadcrumb);
      const s = mgr.get("sess-1")!;
      expect(s.mergedAt).toBeUndefined();
      expect(s.closedAt).toBeUndefined();
      expect(filterVisibleInSidebar([s]).map((x) => x.id)).toEqual(["sess-1"]);
    });

    it("is a no-op (returns false) for a session that was not merged", () => {
      const mgr = new SessionManager(dbManager);
      mgr.track("sess-1", "Test");
      expect(mgr.clearMerged("sess-1", breadcrumb)).toBe(false);
      expect(mgr.get("sess-1")?.previousMergedPr).toBeUndefined();
    });

    it("accepts a null breadcrumb (clears merged without one)", () => {
      const mgr = new SessionManager(dbManager);
      mgr.track("sess-1", "Test");
      mgr.markMerged("sess-1");
      expect(mgr.clearMerged("sess-1", null)).toBe(true);
      const s = mgr.get("sess-1");
      expect(s?.mergedAt).toBeFalsy();
      expect(s?.previousMergedPr).toBeUndefined();
    });

    // docs/218 req 6 — a decline answers ONE merge. Retiring that merge has to
    // drop it, or the next merge inherits a refusal the user never gave.
    it("drops a recorded merge-continuation decline", () => {
      const mgr = new SessionManager(dbManager);
      mgr.track("sess-1", "Test");
      mgr.markMerged("sess-1");
      mgr.setMergeContinueDeclined("sess-1", "anchor-of-the-first-merge");

      expect(mgr.clearMerged("sess-1", breadcrumb)).toBe(true);
      expect(mgr.get("sess-1")?.mergeContinueDeclinedAnchor).toBeUndefined();
    });

    it("drops the compacted anchor too, so the next merge can compact (docs/218 req 6)", () => {
      const mgr = new SessionManager(dbManager);
      mgr.track("sess-1", "Test");
      mgr.markMerged("sess-1");
      mgr.setMergeContinueCompacted("sess-1", "anchor-of-the-first-merge");
      expect(mgr.get("sess-1")?.mergeContinueCompactedAnchor).toBe("anchor-of-the-first-merge");

      expect(mgr.clearMerged("sess-1", breadcrumb)).toBe(true);
      expect(mgr.get("sess-1")?.mergeContinueCompactedAnchor).toBeUndefined();
    });
  });

  describe("clearPriorPrRecord (unarchive drops the previous PR entirely)", () => {
    const breadcrumb = { number: 42, url: "https://github.com/o/r/pull/42", title: "Old PR", baseBranch: "main" };

    it("nulls merged_at, merged_head_sha and the breadcrumb together", () => {
      const mgr = new SessionManager(dbManager);
      mgr.track("sess-1", "Test");
      mgr.markMerged("sess-1");
      mgr.setMergedHeadSha("sess-1", "abc123def456");

      mgr.setMergeContinueDeclined("sess-1", "anchor-of-the-first-merge");
      mgr.setMergeContinueCompacted("sess-1", "anchor-of-the-first-merge");

      mgr.clearPriorPrRecord("sess-1");
      const s = mgr.get("sess-1");
      expect(s?.mergedAt).toBeUndefined();
      expect(s?.mergedHeadSha).toBeUndefined();
      expect(s?.previousMergedPr).toBeUndefined();
      // docs/218 req 6 — as with clearMerged: the decline dies with its merge.
      expect(s?.mergeContinueDeclinedAnchor).toBeUndefined();
      expect(s?.mergeContinueCompactedAnchor).toBeUndefined();
    });

    it("clears a breadcrumb left by an earlier re-arm, which clearMerged cannot", () => {
      const mgr = new SessionManager(dbManager);
      mgr.track("sess-1", "Test");
      mgr.markMerged("sess-1");
      mgr.clearMerged("sess-1", breadcrumb);
      expect(mgr.get("sess-1")?.previousMergedPr).toEqual(breadcrumb);

      expect(mgr.clearMerged("sess-1", null)).toBe(false);
      expect(mgr.get("sess-1")?.previousMergedPr).toEqual(breadcrumb);

      mgr.clearPriorPrRecord("sess-1");
      expect(mgr.get("sess-1")?.previousMergedPr).toBeUndefined();
    });

    it("never writes a breadcrumb of its own", () => {
      const mgr = new SessionManager(dbManager);
      mgr.track("sess-1", "Test");
      mgr.markMerged("sess-1");
      mgr.clearPriorPrRecord("sess-1");
      expect(mgr.get("sess-1")?.previousMergedPr).toBeUndefined();
    });
  });

  describe("docs/218: setMergedHeadSha (auto-reset safety anchor)", () => {
    it("round-trips the merged head SHA through persistence", () => {
      const mgr = new SessionManager(dbManager);
      mgr.track("sess-1", "Test");
      expect(mgr.get("sess-1")?.mergedHeadSha).toBeUndefined();

      mgr.setMergedHeadSha("sess-1", "abc123def456");
      expect(mgr.get("sess-1")?.mergedHeadSha).toBe("abc123def456");
    });

    it("clearMerged drops the merged head SHA along with merged_at", () => {
      const mgr = new SessionManager(dbManager);
      mgr.track("sess-1", "Test");
      mgr.markMerged("sess-1");
      mgr.setMergedHeadSha("sess-1", "abc123def456");
      expect(mgr.get("sess-1")?.mergedHeadSha).toBe("abc123def456");

      expect(mgr.clearMerged("sess-1", null)).toBe(true);
      const s = mgr.get("sess-1");
      expect(s?.mergedAt).toBeFalsy();
      expect(s?.mergedHeadSha).toBeUndefined();
    });
  });

  describe("docs/298: workspace block", () => {
    it("round-trips, and reports only real changes so a stuck session stays quiet", () => {
      const mgr = new SessionManager(dbManager);
      mgr.track("sess-1", "Test");
      expect(mgr.get("sess-1")?.workspaceBlock).toBeUndefined();
      expect(mgr.setWorkspaceBlock("sess-1", null)).toBe(false);

      expect(mgr.setWorkspaceBlock("sess-1", "conflict")).toBe(true);
      expect(mgr.get("sess-1")?.workspaceBlock).toBe("conflict");

      // Re-observing the same block every janitor pass must stay silent.
      expect(mgr.setWorkspaceBlock("sess-1", "conflict")).toBe(false);

      expect(mgr.setWorkspaceBlock("sess-1", "secret")).toBe(true);
      expect(mgr.get("sess-1")?.workspaceBlock).toBe("secret");

      expect(mgr.setWorkspaceBlock("sess-1", null)).toBe(true);
      expect(mgr.get("sess-1")?.workspaceBlock).toBeUndefined();
    });

    it("reports no change for an unknown session", () => {
      const mgr = new SessionManager(dbManager);
      expect(mgr.setWorkspaceBlock("missing", "conflict")).toBe(false);
    });
  });

  describe("docs/324-agent-requested-compaction: pending compaction request", () => {
    it("round-trips, a later request replaces it, and null clears it", () => {
      const mgr = new SessionManager(dbManager);
      mgr.track("sess-1", "Test");
      expect(mgr.getPendingCompaction("sess-1")).toBeUndefined();

      mgr.setPendingCompaction("sess-1", { instructions: "keep the API", note: "start B" });
      expect(mgr.getPendingCompaction("sess-1")).toEqual({ instructions: "keep the API", note: "start B" });
      mgr.setPendingCompaction("sess-1", { userAsked: true });
      expect(mgr.getPendingCompaction("sess-1")).toEqual({ userAsked: true });
      mgr.setPendingCompaction("sess-1", {});
      expect(mgr.getPendingCompaction("sess-1")).toEqual({});
      mgr.setPendingCompaction("sess-1", null);
      expect(mgr.getPendingCompaction("sess-1")).toBeUndefined();
    });

    it("a compaction notice survives a branch notice's overwrite and is delivered with it once (req 9)", () => {
      const mgr = new SessionManager(dbManager);
      mgr.track("sess-1", "Test");
      mgr.appendPendingCompactionNotice("sess-1", "[System] keep the API");
      mgr.setPendingAgentNotice("sess-1", "[System] your branch moved");
      const delivered = mgr.consumePendingAgentNotice("sess-1");
      expect(delivered).toBe("[System] your branch moved\n\n[System] keep the API");
      expect(mgr.consumePendingAgentNotice("sess-1")).toBeUndefined();

      mgr.appendPendingCompactionNotice("sess-1", "only");
      expect(mgr.consumePendingAgentNotice("sess-1")).toBe("only");
    });

    it("Stop drops only the note (req 10)", () => {
      const mgr = new SessionManager(dbManager);
      mgr.track("sess-1", "Test");
      mgr.setPendingCompaction("sess-1", { instructions: "keep the API", note: "start B", userAsked: true });
      mgr.dropPendingCompactionNote("sess-1");
      expect(mgr.getPendingCompaction("sess-1")).toEqual({ instructions: "keep the API", userAsked: true });
      mgr.dropPendingCompactionNote("sess-2");
      expect(mgr.getPendingCompaction("sess-2")).toBeUndefined();
    });
  });

  describe("docs/306-quota-continuation: quota resume", () => {
    it("round-trips, is listed only while set, and survives a new manager over the same database", () => {
      const mgr = new SessionManager(dbManager);
      mgr.track("sess-1", "Test");
      mgr.track("sess-2", "Other");
      const resume = {
        agentId: "claude" as const,
        cause: "wake" as const,
        lastUsedAt: "2026-10-11T16:00:00.000Z",
        wakeAttempts: 0,
        notBefore: "2026-10-11T17:01:00.000Z",
        quotaRefusals: 1,
      };

      mgr.setQuotaResume("sess-1", resume);

      const restarted = new SessionManager(dbManager);
      expect(restarted.getQuotaResume("sess-1")).toEqual(resume);
      expect(restarted.listQuotaResumes()).toEqual([{ sessionId: "sess-1", resume }]);
      restarted.setQuotaResume("sess-1", null);
      expect(restarted.getQuotaResume("sess-1")).toBeUndefined();
      expect(restarted.listQuotaResumes()).toEqual([]);
    });
  });

  describe("docs/221: pending agent notice (out-of-band branch move)", () => {
    it("round-trips through persistence and is consumed exactly once", () => {
      const mgr = new SessionManager(dbManager);
      mgr.track("sess-1", "Test");
      expect(mgr.get("sess-1")?.pendingAgentNotice).toBeUndefined();
      expect(mgr.consumePendingAgentNotice("sess-1")).toBeUndefined();

      mgr.setPendingAgentNotice("sess-1", "[System] your branch moved");
      expect(mgr.get("sess-1")?.pendingAgentNotice).toBe("[System] your branch moved");

      expect(mgr.consumePendingAgentNotice("sess-1")).toBe("[System] your branch moved");
      expect(mgr.consumePendingAgentNotice("sess-1")).toBeUndefined();
      expect(mgr.get("sess-1")?.pendingAgentNotice).toBeUndefined();
    });

    it("last write wins — a second sync supersedes an undelivered first", () => {
      const mgr = new SessionManager(dbManager);
      mgr.track("sess-1", "Test");
      mgr.setPendingAgentNotice("sess-1", "first");
      mgr.setPendingAgentNotice("sess-1", "second");
      expect(mgr.consumePendingAgentNotice("sess-1")).toBe("second");
    });

    it("append preserves a notice describing a different fact", () => {
      const mgr = new SessionManager(dbManager);
      mgr.track("sess-1", "Test");
      mgr.setPendingAgentNotice("sess-1", "[System] your branch moved");
      mgr.appendPendingAgentNotice("sess-1", "[System] LFS content is unresolved");
      const delivered = mgr.consumePendingAgentNotice("sess-1");
      expect(delivered).toContain("your branch moved");
      expect(delivered).toContain("LFS content is unresolved");
    });

    it("append is the plain set when nothing is pending", () => {
      const mgr = new SessionManager(dbManager);
      mgr.track("sess-1", "Test");
      mgr.appendPendingAgentNotice("sess-1", "only");
      expect(mgr.consumePendingAgentNotice("sess-1")).toBe("only");
    });

    it("append does not stack an identical notice twice", () => {
      const mgr = new SessionManager(dbManager);
      mgr.track("sess-1", "Test");
      mgr.appendPendingAgentNotice("sess-1", "[System] LFS unresolved");
      mgr.appendPendingAgentNotice("sess-1", "[System] LFS unresolved");
      expect(mgr.consumePendingAgentNotice("sess-1")).toBe("[System] LFS unresolved");
    });

    it("append still delivers exactly once, then clears", () => {
      const mgr = new SessionManager(dbManager);
      mgr.track("sess-1", "Test");
      mgr.appendPendingAgentNotice("sess-1", "once");
      expect(mgr.consumePendingAgentNotice("sess-1")).toBe("once");
      expect(mgr.consumePendingAgentNotice("sess-1")).toBeUndefined();
    });
  });

  describe("docs/110: setPinned / archive clears pin", () => {
    it("sets and clears pinnedAt", () => {
      const mgr = new SessionManager(dbManager);
      mgr.track("sess-1", "Test");
      expect(mgr.get("sess-1")?.pinnedAt).toBeUndefined();

      const pinned = mgr.setPinned("sess-1", "2024-06-01T00:00:00.000Z");
      expect(pinned?.pinnedAt).toBe("2024-06-01T00:00:00.000Z");
      expect(mgr.get("sess-1")?.pinnedAt).toBe("2024-06-01T00:00:00.000Z");

      const unpinned = mgr.setPinned("sess-1", null);
      expect(unpinned?.pinnedAt).toBeUndefined();
    });

    it("returns null for an unknown session", () => {
      const mgr = new SessionManager(dbManager);
      expect(mgr.setPinned("nope", "2024-06-01T00:00:00.000Z")).toBeNull();
    });

    it("does NOT touch disk_tier when pinning (forward-looking guarantee)", () => {
      const mgr = new SessionManager(dbManager);
      mgr.track("sess-1", "Test");
      mgr.setDiskTier("sess-1", "light");
      mgr.setPinned("sess-1", "2024-06-01T00:00:00.000Z");
      expect(mgr.get("sess-1")?.diskTier).toBe("light");
    });

    it("clears the pin when the session is archived (can't be hidden AND persistent)", () => {
      const mgr = new SessionManager(dbManager);
      mgr.track("sess-1", "Test");
      mgr.setPinned("sess-1", "2024-06-01T00:00:00.000Z");

      expect(mgr.archive("sess-1")).toBe(true);
      const s = mgr.get("sess-1");
      expect(s?.pinnedAt).toBeUndefined();
      expect(s?.userArchived).toBe(true);
      expect(s?.diskTier).toBe("evicted");
    });

    it("docs/241: releases the always-on preview reservation on archive", () => {
      const mgr = new SessionManager(dbManager);
      mgr.track("sess-1", "Test");
      mgr.setKeepPreviewRunning("sess-1", true);
      expect(mgr.get("sess-1")?.keepPreviewRunning).toBe(true);

      expect(mgr.archive("sess-1")).toBe(true);
      expect(mgr.get("sess-1")?.keepPreviewRunning).toBeUndefined();
      expect(mgr.unarchive("sess-1")).toBe(true);
      expect(mgr.get("sess-1")?.keepPreviewRunning).toBeUndefined();
    });

    it("docs/241: restoring a legacy archived row does not resurrect its reservation", () => {
      const mgr = new SessionManager(dbManager);
      mgr.track("legacy", "Legacy");
      mgr.archive("legacy");
      mgr.setKeepPreviewRunning("legacy", true);
      expect(mgr.get("legacy")?.keepPreviewRunning).toBe(true);

      expect(mgr.unarchive("legacy")).toBe(true);
      const restored = mgr.get("legacy");
      expect(restored?.keepPreviewRunning).toBeUndefined();
      expect(restored?.userArchived).toBeUndefined();
    });
  });

  describe("docs/241: holdsActiveReservation", () => {
    it("is true only for a live reserved session", () => {
      const base = { id: "s", title: "s", createdAt: "", lastUsedAt: "", remoteUrl: "" };
      expect(holdsActiveReservation({ ...base, keepPreviewRunning: true })).toBe(true);
      expect(holdsActiveReservation({ ...base })).toBe(false);
      expect(holdsActiveReservation(undefined)).toBe(false);
      expect(holdsActiveReservation({ ...base, keepPreviewRunning: true, userArchived: true })).toBe(false);
      expect(holdsActiveReservation({ ...base, keepPreviewRunning: true, archived: true })).toBe(false);
      expect(holdsActiveReservation({ ...base, keepPreviewRunning: true, warm: true })).toBe(false);
    });
  });

  describe("docs/110 Phase 2: reorderPins", () => {
    const repo = "https://github.com/o/r.git";
    function pinnedOrder(mgr: SessionManager): string[] {
      return mgr.list()
        .filter((s) => s.pinnedAt)
        .sort((a, b) => (b.pinnedAt ?? "").localeCompare(a.pinnedAt ?? ""))
        .map((s) => s.id);
    }

    it("rewrites pinned_at so the list matches the requested order", () => {
      const mgr = new SessionManager(dbManager);
      for (const id of ["a", "b", "c"]) {
        mgr.track(id, id);
        mgr.setRemoteUrl(id, repo);
        mgr.setPinned(id, "2024-01-01T00:00:00.000Z");
      }
      mgr.reorderPins(repo, ["c", "a", "b"]);
      expect(pinnedOrder(mgr)).toEqual(["c", "a", "b"]);
      mgr.reorderPins(repo, ["b", "c", "a"]);
      expect(pinnedOrder(mgr)).toEqual(["b", "c", "a"]);
    });

    it("only touches pinned rows in the named repo (ignores stale/cross-repo ids)", () => {
      const mgr = new SessionManager(dbManager);
      mgr.track("pinned", "pinned"); mgr.setRemoteUrl("pinned", repo); mgr.setPinned("pinned", "2024-01-01T00:00:00.000Z");
      mgr.track("unpinned", "unpinned"); mgr.setRemoteUrl("unpinned", repo);
      mgr.track("otherRepo", "otherRepo"); mgr.setRemoteUrl("otherRepo", "https://github.com/o/x.git"); mgr.setPinned("otherRepo", "2024-01-01T00:00:00.000Z");

      mgr.reorderPins(repo, ["unpinned", "otherRepo", "pinned", "ghost"]);

      expect(mgr.get("unpinned")?.pinnedAt).toBeUndefined();
      expect(mgr.get("otherRepo")?.pinnedAt).toBe("2024-01-01T00:00:00.000Z");
      expect(mgr.get("pinned")?.pinnedAt).toBeTruthy();
    });
  });

  describe("session deletion cascade", () => {
    it("deleteSession cascades to chat history and usage", () => {
      const sessions = new SessionManager(dbManager);
      const chat = new ChatHistoryManager(dbManager);
      const usage = new UsageManager(dbManager);

      sessions.track("sess-1", "Test");
      chat.append("sess-1", { role: "user", text: "Hello" });
      usage.record("sess-1", 0.05, 3000);

      const deleted = deleteSession(sessions, "sess-1", chat, usage);

      expect(deleted).toBe(true);
      expect(sessions.get("sess-1")).toBeUndefined();
      expect(chat.load("sess-1")).toEqual([]);
      expect(usage.getSessionUsage("sess-1")).toBeUndefined();
    });

    it("deleteSession returns false for nonexistent session without touching stores", () => {
      const sessions = new SessionManager(dbManager);
      const chat = new ChatHistoryManager(dbManager);
      const usage = new UsageManager(dbManager);

      sessions.track("sess-2", "Keep");
      chat.append("sess-2", { role: "user", text: "Kept" });
      usage.record("sess-2", 0.10, 5000);

      const deleted = deleteSession(sessions, "nonexistent", chat, usage);

      expect(deleted).toBe(false);
      expect(chat.load("sess-2")).toHaveLength(1);
      expect(usage.getSessionUsage("sess-2")).toBeDefined();
    });
  });

  describe("docs/161: disk tier + archival columns", () => {
    it("defaults a fresh session to hot tier and not user-archived", () => {
      const mgr = new SessionManager(dbManager);
      mgr.track("sess-1", "Fresh");
      const s = mgr.get("sess-1")!;
      expect(s.diskTier).toBe("hot");
      expect(s.userArchived).toBeUndefined();
      expect(s.archived).toBeUndefined();
    });

    it("archive() sets user_archived and evicts the disk tier", () => {
      const mgr = new SessionManager(dbManager);
      mgr.track("sess-1", "Hide me");
      mgr.archive("sess-1");
      const s = mgr.get("sess-1")!;
      expect(s.userArchived).toBe(true);
      expect(s.archived).toBe(true);
      expect(s.diskTier).toBe("evicted");
      expect(mgr.list()).toHaveLength(0);
    });

    it("unarchive() clears user_archived and restores the disk tier to hot", () => {
      const mgr = new SessionManager(dbManager);
      mgr.track("sess-1", "Restore me");
      mgr.archive("sess-1");
      const restored = mgr.unarchive("sess-1");
      expect(restored).toBe(true);
      const s = mgr.get("sess-1")!;
      expect(s.userArchived).toBeUndefined();
      expect(s.diskTier).toBe("hot");
      expect(mgr.list()).toHaveLength(1);
    });

    it("listArchived() returns evicted sessions; listAll() includes them", () => {
      const mgr = new SessionManager(dbManager);
      mgr.track("active", "Active");
      mgr.track("hidden", "Hidden");
      mgr.archive("hidden");

      expect(mgr.listArchived().map((s) => s.id)).toEqual(["hidden"]);
      expect(mgr.listAll().map((s) => s.id).sort()).toEqual(["active", "hidden"]);
      expect(mgr.list().map((s) => s.id)).toEqual(["active"]);
    });

    it("listWarm() returns exactly the warm rows that listAll() leaves out", () => {
      const mgr = new SessionManager(dbManager);
      mgr.track("graduated", "Graduated");
      mgr.track("draft", "Warm session");
      mgr.setWarm("draft", true);

      expect(mgr.listWarm().map((s) => s.id)).toEqual(["draft"]);
      expect(mgr.listAll().map((s) => s.id)).toEqual(["graduated"]);
    });

    // The boot sweep passes this set: an archived session in it is a container spared and
    // re-adopted at every deploy, since nothing else ever reclaims one.
    it("unarchivedIds() drops archived sessions that allIds() still reports", () => {
      const mgr = new SessionManager(dbManager);
      mgr.track("active", "Active");
      mgr.track("hidden", "Hidden");
      mgr.archive("hidden");

      expect(mgr.allIds().sort()).toEqual(["active", "hidden"]);
      expect(mgr.unarchivedIds()).toEqual(["active"]);
      mgr.unarchive("hidden");
      expect(mgr.unarchivedIds().sort()).toEqual(["active", "hidden"]);
    });
  });

  describe("docs/161: terminal PR resolution predicate", () => {
    function make(overrides: Partial<SessionInfo>): SessionInfo {
      return {
        id: "x",
        title: "t",
        createdAt: "2024-01-01T00:00:00.000Z",
        lastUsedAt: "2024-01-01T00:00:00.000Z",
        remoteUrl: "https://github.com/o/r.git",
        ...overrides,
      };
    }

    it("is false for a never-resolved session", () => {
      expect(isTerminalPrResolved(make({}))).toBe(false);
    });

    it("is true when last activity predates the merge", () => {
      expect(isTerminalPrResolved(make({
        mergedAt: "2024-06-01 12:00:00",
        lastUsedAt: "2024-05-01T00:00:00.000Z",
      }))).toBe(true);
    });

    it("is false when worked in after the merge despite mixed timestamp formats", () => {
      expect(isTerminalPrResolved(make({
        mergedAt: "2024-06-01 12:00:00",
        lastUsedAt: "2024-06-02T00:00:00.000Z",
      }))).toBe(false);
    });

    it("is true when the merge follows the last turn by seconds (the typical merge flow)", () => {
      // Both formats represent UTC, even when the host timezone differs.
      expect(isTerminalPrResolved(make({
        lastUsedAt: "2024-06-01T11:59:55.000Z",
        mergedAt: "2024-06-01 12:00:00",
      }))).toBe(true);
    });

    it("treats a closed-without-merge session the same as a merged one", () => {
      expect(isTerminalPrResolved(make({
        closedAt: "2024-06-01 12:00:00",
        lastUsedAt: "2024-05-01T00:00:00.000Z",
      }))).toBe(true);
      expect(isTerminalPrResolved(make({
        closedAt: "2024-06-01 12:00:00",
        lastUsedAt: "2024-06-02T00:00:00.000Z",
      }))).toBe(false);
    });
  });

  describe("docs/161: filterVisibleInSidebar predicate", () => {
    function merged(id: string, mergedAt: string, lastUsedAt = mergedAt, remoteUrl = "https://github.com/o/r.git"): SessionInfo {
      return {
        id,
        title: id,
        createdAt: "2024-01-01T00:00:00.000Z",
        lastUsedAt,
        remoteUrl,
        mergedAt,
      };
    }
    function closed(id: string, closedAt: string, lastUsedAt = closedAt, remoteUrl = "https://github.com/o/r.git"): SessionInfo {
      return {
        id,
        title: id,
        createdAt: "2024-01-01T00:00:00.000Z",
        lastUsedAt,
        remoteUrl,
        closedAt,
      };
    }
    function active(id: string, remoteUrl = "https://github.com/o/r.git"): SessionInfo {
      return {
        id,
        title: id,
        createdAt: "2024-01-01T00:00:00.000Z",
        lastUsedAt: "2024-01-01T00:00:00.000Z",
        remoteUrl,
      };
    }

    it("always keeps active (never-merged) sessions", () => {
      const sessions = [active("a"), active("b")];
      expect(filterVisibleInSidebar(sessions).map((s) => s.id)).toEqual(["a", "b"]);
    });

    it("docs/316-done-sessions-return-memory req 2: hides only done sessions", () => {
      const sessions: SessionInfo[] = [
        merged("new", "2024-01-05 09:00:00"),
        merged("plain", "2024-01-01 09:00:00"),
        { ...merged("pinned", "2024-01-01 08:00:00"), pinnedAt: "2024-01-02 00:00:00" },
        { ...merged("blocked", "2024-01-01 07:00:00"), workspaceBlock: "conflict" },
        { ...merged("reserved", "2024-01-01 06:00:00"), keepPreviewRunning: true },
        { ...merged("asking", "2024-01-06 09:00:00"), awaitingAnswer: true },
        closed("closed", "2024-01-01 05:00:00"),
        merged("reused", "2024-01-01 04:00:00", "2024-01-03 00:00:00"),
      ];
      const visible = new Set(filterVisibleInSidebar(sessions, 1).map((s) => s.id));
      const isDone = doneSessionTest(sessions, () => false);
      const hidden = sessions.filter((s) => !visible.has(s.id));
      expect(hidden.map((s) => s.id).sort()).toEqual(["closed", "plain"]);
      for (const s of hidden) expect(isDone(s)).toBe(true);
    });

    it("docs/316-done-sessions-return-memory req 11: never hides a session an agent works in", () => {
      const sessions = [
        merged("new", "2024-01-05 09:00:00"),
        merged("working", "2024-01-01 09:00:00"),
        { ...merged("kid", "2024-01-01 08:00:00"), parentSessionId: "root", rootSessionId: "root" },
        merged("root", "2024-01-01 07:00:00"),
      ];
      const working = new Set(["working", "kid"]);
      const visible = filterVisibleInSidebar(sessions, 1, (id) => working.has(id)).map((s) => s.id).sort();
      expect(visible).toEqual(["kid", "new", "root", "working"]);
      expect(filterVisibleInSidebar(sessions, 1).map((s) => s.id)).toEqual(["new"]);
    });

    it("docs/241: keeps a reserved session visible through the merged cap", () => {
      const sessions = [
        merged("m1", "2024-01-01 09:00:00"),
        merged("m2", "2024-01-02 09:00:00"),
        { ...merged("reserved", "2024-01-01 08:00:00"), keepPreviewRunning: true },
      ];
      const visible = filterVisibleInSidebar(sessions, 1).map((s) => s.id).sort();
      expect(visible).toEqual(["m2", "reserved"]);
    });

    it("keeps only the top-N most-recently-merged per repo", () => {
      const sessions = [
        merged("m1", "2024-01-01 09:00:00"),
        merged("m2", "2024-01-02 09:00:00"),
        merged("m3", "2024-01-03 09:00:00"),
        merged("m4", "2024-01-04 09:00:00"),
      ];
      const visible = filterVisibleInSidebar(sessions, 3).map((s) => s.id).sort();
      expect(visible).toEqual(["m2", "m3", "m4"]);
    });

    it("applies the cap per-repo independently", () => {
      const repoA = "https://github.com/o/a.git";
      const repoB = "https://github.com/o/b.git";
      const sessions = [
        merged("a1", "2024-01-01 09:00:00", "2024-01-01 09:00:00", repoA),
        merged("a2", "2024-01-02 09:00:00", "2024-01-02 09:00:00", repoA),
        merged("b1", "2024-01-01 09:00:00", "2024-01-01 09:00:00", repoB),
        merged("b2", "2024-01-02 09:00:00", "2024-01-02 09:00:00", repoB),
      ];
      expect(filterVisibleInSidebar(sessions, 1).map((s) => s.id).sort()).toEqual(["a2", "b2"]);
    });

    it("keeps a merged session that was reopened even when it is beyond the cap", () => {
      const sessions = [
        merged("reopened", "2024-01-01 09:00:00", "2024-12-01T00:00:00.000Z"),
        merged("m2", "2024-01-02 09:00:00"),
        merged("m3", "2024-01-03 09:00:00"),
        merged("m4", "2024-01-04 09:00:00"),
      ];
      const visible = filterVisibleInSidebar(sessions, 3).map((s) => s.id);
      expect(visible).toContain("reopened");
    });

    it("treats closed-without-merge sessions as resolved: capped and demoted like merges", () => {
      const sessions = [
        closed("c1", "2024-01-01 09:00:00"),
        merged("m2", "2024-01-02 09:00:00"),
        closed("c3", "2024-01-03 09:00:00"),
        merged("m4", "2024-01-04 09:00:00"),
      ];
      const visible = filterVisibleInSidebar(sessions, 3).map((s) => s.id).sort();
      expect(visible).toEqual(["c3", "m2", "m4"]);
    });

    it("keeps a closed session that was reopened (worked in since the close)", () => {
      const sessions = [
        closed("reopened", "2024-01-01 09:00:00", "2024-12-01T00:00:00.000Z"),
        merged("m2", "2024-01-02 09:00:00"),
        merged("m3", "2024-01-03 09:00:00"),
        merged("m4", "2024-01-04 09:00:00"),
      ];
      const visible = filterVisibleInSidebar(sessions, 3).map((s) => s.id);
      expect(visible).toContain("reopened");
    });

    it("defaults the cap to MAX_MERGED_SESSIONS_PER_REPO", () => {
      const sessions = Array.from({ length: MAX_MERGED_SESSIONS_PER_REPO + 2 }, (_, i) =>
        merged(`m${i}`, `2024-01-0${i + 1} 09:00:00`),
      );
      expect(filterVisibleInSidebar(sessions)).toHaveLength(MAX_MERGED_SESSIONS_PER_REPO);
    });

    it("excludes user-archived sessions from the result", () => {
      const sessions = [active("a"), { ...active("b"), userArchived: true }];
      expect(filterVisibleInSidebar(sessions).map((s) => s.id)).toEqual(["a"]);
    });

    it("docs/110: keeps a pinned session even when it is beyond the merged cap", () => {
      const sessions = [
        { ...merged("m1", "2024-01-01 09:00:00"), pinnedAt: "2024-06-01T00:00:00.000Z" },
        merged("m2", "2024-01-02 09:00:00"),
        merged("m3", "2024-01-03 09:00:00"),
        merged("m4", "2024-01-04 09:00:00"),
      ];
      const visible = filterVisibleInSidebar(sessions, 3).map((s) => s.id).sort();
      expect(visible).toEqual(["m1", "m2", "m3", "m4"]);
    });

    describe("docs/298: broken-workspace exemption", () => {
      it("keeps a session whose workspace is blocked, however far past the cap it is", () => {
        const sessions = [
          { ...merged("stuck", "2024-01-01 09:00:00"), workspaceBlock: "conflict" as const },
          merged("m2", "2024-01-02 09:00:00"),
          merged("m3", "2024-01-03 09:00:00"),
          merged("m4", "2024-01-04 09:00:00"),
        ];
        const visible = filterVisibleInSidebar(sessions, 1).map((s) => s.id).sort();
        expect(visible).toEqual(["m4", "stuck"]);
      });

      it("keeps it at the default cap too, with the cap otherwise full", () => {
        const sessions = [
          { ...merged("stuck", "2024-01-01 09:00:00"), workspaceBlock: "conflict" as const },
          ...Array.from({ length: MAX_MERGED_SESSIONS_PER_REPO }, (_, i) =>
            merged(`m${i}`, `2025-01-0${i + 1} 09:00:00`)),
        ];
        expect(filterVisibleInSidebar(sessions).map((s) => s.id)).toContain("stuck");
        expect(filterVisibleInSidebar(sessions)).toHaveLength(MAX_MERGED_SESSIONS_PER_REPO + 1);
      });

      it("still drops it once the user archives it", () => {
        const sessions = [
          { ...merged("stuck", "2024-01-01 09:00:00"), workspaceBlock: "conflict" as const, userArchived: true },
          merged("m2", "2024-01-02 09:00:00"),
        ];
        expect(filterVisibleInSidebar(sessions, 1).map((s) => s.id)).toEqual(["m2"]);
      });
    });

    it("archiving a visible merged session does not promote a demoted one", () => {
      const sessions = [
        merged("m1", "2024-01-01 09:00:00"),
        merged("m2", "2024-01-02 09:00:00"),
        merged("m3", "2024-01-03 09:00:00"),
        merged("m4", "2024-01-04 09:00:00"),
      ];
      const withArchive = sessions.map((s) => (s.id === "m3" ? { ...s, userArchived: true } : s));
      const visible = filterVisibleInSidebar(withArchive, 3).map((s) => s.id).sort();
      expect(visible).toEqual(["m2", "m4"]);
    });

    it("releases the slot once newer merges push the archived session past the cap", () => {
      const sessions = [
        { ...merged("m1", "2024-01-03 09:00:00"), userArchived: true },
        merged("m2", "2024-01-02 09:00:00"),
        merged("m3", "2024-01-04 09:00:00"),
        merged("m4", "2024-01-01 09:00:00"),
      ];
      expect(filterVisibleInSidebar(sessions, 2).map((s) => s.id)).toEqual(["m3"]);
    });

    describe("parent/child exemption from the merged cap", () => {
      it("never demotes a merged parent that still has a live child", () => {
        const sessions = [
          merged("parent", "2024-01-01 09:00:00"),
          merged("other", "2024-01-02 09:00:00"),
          { ...active("child"), parentSessionId: "parent", rootSessionId: "parent" },
        ];
        const visible = filterVisibleInSidebar(sessions, 1).map((s) => s.id).sort();
        expect(visible).toEqual(["child", "other", "parent"]);
      });

      it("never demotes a merged child while its parent is still live", () => {
        const sessions = [
          active("parent"),
          merged("other", "2024-01-02 09:00:00"),
          { ...merged("child", "2024-01-01 09:00:00"), parentSessionId: "parent", rootSessionId: "parent" },
        ];
        const visible = filterVisibleInSidebar(sessions, 1).map((s) => s.id).sort();
        expect(visible).toEqual(["child", "other", "parent"]);
      });

      it("does not pin a parent open via a user-archived child", () => {
        const sessions = [
          merged("parent", "2024-01-01 09:00:00"),
          merged("other", "2024-01-02 09:00:00"),
          { ...active("child"), parentSessionId: "parent", rootSessionId: "parent", userArchived: true },
        ];
        const visible = filterVisibleInSidebar(sessions, 1).map((s) => s.id).sort();
        expect(visible).toEqual(["other"]);
      });

      it("does not pin a child open once its parent is gone", () => {
        const sessions = [
          { ...merged("parent", "2024-01-03 09:00:00"), userArchived: true },
          merged("other", "2024-01-02 09:00:00"),
          { ...merged("child", "2024-01-01 09:00:00"), parentSessionId: "parent", rootSessionId: "parent" },
        ];
        const visible = filterVisibleInSidebar(sessions, 2).map((s) => s.id).sort();
        expect(visible).toEqual(["other"]);
      });

      it("keeps a merged grandchild visible while its root is live", () => {
        const sessions = [
          active("root"),
          merged("filler1", "2024-01-05 09:00:00"),
          { ...merged("child", "2024-01-02 09:00:00"), parentSessionId: "root", rootSessionId: "root" },
          { ...merged("grandchild", "2024-01-01 09:00:00"), parentSessionId: "child", rootSessionId: "root" },
        ];
        const visible = filterVisibleInSidebar(sessions, 1).map((s) => s.id).sort();
        expect(visible).toEqual(["child", "filler1", "grandchild", "root"]);
      });

      it("reclaims a grandchild once its root is user-archived", () => {
        const sessions = [
          { ...merged("root", "2024-01-05 09:00:00"), userArchived: true },
          merged("other", "2024-01-04 09:00:00"),
          { ...merged("child", "2024-01-02 09:00:00"), parentSessionId: "root", rootSessionId: "root", userArchived: true },
          { ...merged("grandchild", "2024-01-01 09:00:00"), parentSessionId: "child", rootSessionId: "root" },
        ];
        const visible = filterVisibleInSidebar(sessions, 2).map((s) => s.id).sort();
        expect(visible).toEqual(["other"]);
      });

      it("docs/316-done-sessions-return-memory: caps a spawn tree whose every session is merged", () => {
        const sessions = [
          merged("root", "2024-01-01 09:00:00"),
          merged("other", "2024-01-05 09:00:00"),
          { ...merged("child", "2024-01-02 09:00:00"), parentSessionId: "root", rootSessionId: "root" },
        ];
        expect(filterVisibleInSidebar(sessions, 1).map((s) => s.id)).toEqual(["other"]);
      });

      it("docs/316-done-sessions-return-memory: the browser's done test agrees with the server's for every row it gets", () => {
        const sessions = [
          merged("root", "2024-01-01 09:00:00"),
          merged("other", "2024-01-05 09:00:00"),
          { ...merged("mid", "2024-01-02 09:00:00"), parentSessionId: "root", rootSessionId: "root", userArchived: true },
          { ...active("low"), parentSessionId: "mid", rootSessionId: "root" },
        ];
        const visible = filterVisibleInSidebar(sessions, 1);
        const onServer = doneSessionTest(sessions, () => false);
        const inBrowser = doneSessionTest(visible, () => false);
        expect(visible.map((s) => s.id).sort()).toEqual(["low", "other", "root"]);
        expect(inBrowser(sessions[0])).toBe(false);
        for (const s of visible) expect(inBrowser(s)).toBe(onServer(s));
      });
    });
  });

  describe("docs/161: a reopened merged session reappears in list()", () => {
    const repo = "https://github.com/o/r.git";

    function seedMerged(mgr: SessionManager, id: string, mergedAt: string, lastUsedAt: string) {
      mgr.track(id, id);
      mgr.setRemoteUrl(id, repo);
      dbManager.db
        .prepare("UPDATE sessions SET merged_at = ?, last_used_at = ? WHERE id = ?")
        .run(mergedAt, lastUsedAt, id);
    }

    it("excludes an old merged session beyond the cap, then includes it once reopened", () => {
      const mgr = new SessionManager(dbManager);
      seedMerged(mgr, "target", "2024-01-01 09:00:00", "2024-01-01 09:00:00");
      for (let i = 0; i < MAX_MERGED_SESSIONS_PER_REPO; i++) {
        const day = String(i + 2).padStart(2, "0");
        seedMerged(mgr, `m${i + 2}`, `2024-01-${day} 09:00:00`, `2024-01-${day} 09:00:00`);
      }

      expect(mgr.list().map((s) => s.id)).not.toContain("target");

      dbManager.db
        .prepare("UPDATE sessions SET last_used_at = ? WHERE id = ?")
        .run("2024-06-01T00:00:00.000Z", "target");

      expect(mgr.list().map((s) => s.id)).toContain("target");
    });

    it("docs/316-done-sessions-return-memory req 11: keeps an old merged session in the list while an agent works in it", () => {
      const mgr = new SessionManager(dbManager);
      seedMerged(mgr, "target", "2024-01-01 09:00:00", "2024-01-01 09:00:00");
      for (let i = 0; i < MAX_MERGED_SESSIONS_PER_REPO; i++) {
        const day = String(i + 2).padStart(2, "0");
        seedMerged(mgr, `m${i + 2}`, `2024-01-${day} 09:00:00`, `2024-01-${day} 09:00:00`);
      }
      expect(mgr.list().map((s) => s.id)).not.toContain("target");

      let working = true;
      mgr.setAgentWorkingTest((id) => working && id === "target");
      expect(mgr.list().map((s) => s.id)).toContain("target");

      working = false;
      expect(mgr.list().map((s) => s.id)).not.toContain("target");
    });

    it("archiving a visible merged session lowers the count without surfacing a demoted one", () => {
      const mgr = new SessionManager(dbManager);
      const ids: string[] = [];
      for (let i = 0; i <= MAX_MERGED_SESSIONS_PER_REPO; i++) {
        const day = String(i + 1).padStart(2, "0");
        const id = `m${i + 1}`;
        ids.push(id);
        seedMerged(mgr, id, `2024-01-${day} 09:00:00`, `2024-01-${day} 09:00:00`);
      }
      const visible = ids.slice(1);
      expect(mgr.list().map((s) => s.id).sort()).toEqual([...visible].sort());

      const archived = visible[1];
      mgr.archive(archived);
      const remaining = visible.filter((id) => id !== archived);
      expect(mgr.list().map((s) => s.id).sort()).toEqual([...remaining].sort());
    });
  });
});

describe("SessionManager — model selection (docs/252)", () => {
  let dbManager: DatabaseManager;
  let mgr: SessionManager;

  beforeEach(() => {
    dbManager = new DatabaseManager(":memory:");
    mgr = new SessionManager(dbManager);
    mgr.track("s1");
  });

  afterEach(() => {
    dbManager.close();
  });

  it("resolves a bare model id into the full triple", () => {
    mgr.setModel("s1", "claude-opus-5");
    const session = mgr.get("s1");
    expect(session?.model).toBe("claude-opus-5");
    expect(session?.serviceId).toBe("anthropic");
    expect(session?.billingMode).toBe("sub");
  });

  it("honours a preferred service so a first-party id never lands on a gateway", () => {
    mgr.setModel("s1", "claude-opus-5", "anthropic");
    expect(mgr.get("s1")?.serviceId).toBe("anthropic");
  });

  it("persists a model the catalogue cannot place WITHOUT inventing a service", () => {
    mgr.setModel("s1", "claude-sonnet-4-20250514");
    const session = mgr.get("s1");
    expect(session?.model).toBe("claude-sonnet-4-20250514");
    expect(session?.serviceId).toBeUndefined();
    expect(session?.billingMode).toBeUndefined();
  });

  it("CLEARS a previous service/mode when the new model cannot be placed", () => {
    mgr.setModel("s1", "claude-opus-5");
    seedProviderRoute(dbManager, "s1", {
      kind: "account", routeId: "acct_1", serviceId: "anthropic", billingMode: "sub",
    });
    mgr.setModel("s1", "claude-sonnet-4-20250514");
    const session = mgr.get("s1");
    expect(session?.model).toBe("claude-sonnet-4-20250514");
    expect(session?.serviceId).toBeUndefined();
    expect(session?.billingMode).toBeUndefined();
    expect(session?.providerRouteId).toBeUndefined();
  });

  it("never stores a triple naming a row the catalogue does not contain", () => {
    for (const model of ["claude-opus-5", "sonnet", "opus", "claude-opus-4-8", "gpt-5.6-sol"]) {
      mgr.setModel("s1", model);
      const session = mgr.get("s1");
      if (session?.serviceId && session.billingMode) {
        expect(
          selectionExists({
            serviceId: session.serviceId,
            billingMode: session.billingMode,
            modelId: session.model ?? "",
          }),
          model,
        ).toBe(true);
      }
    }
  });

  it("bills by the route, and leaves an unclassified one to the selection", () => {
    expect(billingModeForRoute("account", "acct_1")).toBe("sub");
    expect(billingModeForRoute("reserved", "claude-env-oauth")).toBe("sub");
    expect(billingModeForRoute("reserved", "claude-api-key")).toBe("key");
    expect(billingModeForRoute("reserved", "deepseek-api-key")).toBeUndefined();
  });

  it("KEEPS the route across a plain model change inside one billing mode", () => {
    mgr.setModel("s1", "claude-opus-5");
    seedProviderRoute(dbManager, "s1", {
      kind: "account", routeId: "acct_1", serviceId: "anthropic", billingMode: "sub",
    });
    mgr.setModelSelection("s1", {
      serviceId: "anthropic",
      billingMode: "sub",
      modelId: "claude-sonnet-5",
    });
    const session = mgr.get("s1");
    expect(session?.model).toBe("claude-sonnet-5");
    expect(session?.providerRouteId).toBe("acct_1");
  });

  it("CLEARS the route when the billing mode changes", () => {
    mgr.setModel("s1", "claude-opus-5");
    seedProviderRoute(dbManager, "s1", {
      kind: "account", routeId: "acct_1", serviceId: "anthropic", billingMode: "sub",
    });
    mgr.setModelSelection("s1", {
      serviceId: "anthropic",
      billingMode: "key",
      modelId: "claude-opus-5",
    });
    const session = mgr.get("s1");
    expect(session?.billingMode).toBe("key");
    expect(session?.providerRouteId).toBeUndefined();
    expect(session?.providerRouteKind).toBeUndefined();
    expect(session?.providerRouteServiceId).toBeUndefined();
    expect(session?.providerRouteBillingMode).toBeUndefined();
  });

  it("CLEARS the route when the service changes, even at the same model id", () => {
    mgr.setModelSelection("s1", {
      serviceId: "deepseek",
      billingMode: "key",
      modelId: "deepseek-flash",
    });
    seedProviderRoute(dbManager, "s1", {
      kind: "reserved", routeId: "deepseek-api-key", serviceId: "deepseek", billingMode: "key",
    });
    mgr.setModelSelection("s1", {
      serviceId: "openrouter",
      billingMode: "key",
      modelId: "deepseek/deepseek-v4-flash",
    });
    const session = mgr.get("s1");
    expect(session?.serviceId).toBe("openrouter");
    expect(session?.providerRouteId).toBeUndefined();
  });

  it("leaves a session with no pinned route alone", () => {
    mgr.setModel("s1", "claude-opus-5");
    mgr.setModelSelection("s1", {
      serviceId: "anthropic",
      billingMode: "key",
      modelId: "claude-opus-5",
    });
    expect(mgr.get("s1")?.providerRouteId).toBeUndefined();
    expect(mgr.get("s1")?.billingMode).toBe("key");
  });
});

describe("setSessionStatus (docs/303 req 10)", () => {
  let dbManager: DatabaseManager;
  beforeEach(() => { dbManager = new DatabaseManager(":memory:"); });
  afterEach(() => { dbManager.close(); });

  const card = {
    status: "Routes done; PR ready to merge.",
    needsYou: ["Add the Stripe test key."],
    actions: [{
      id: "webhook",
      label: "Wire the webhook",
      payload: "Add the route.",
      offerId: "offer-1",
      offeredAt: "2026-09-15T00:00:00.000Z",
      takenAt: "2026-09-15T00:01:00.000Z",
    }],
    fresh: true,
    writeSeq: 2, turnSeq: 0,
  };

  it("round-trips the whole card through a second manager", () => {
    const mgr = new SessionManager(dbManager);
    mgr.track("c1");
    mgr.setSessionStatus("c1", card);
    // A fresh manager, because the card has to survive an orchestrator restart.
    expect(new SessionManager(dbManager).get("c1")?.sessionStatus).toEqual(card);
  });

  it("round-trips the last-turn line, and reads a card written before it existed", () => {
    const mgr = new SessionManager(dbManager);
    mgr.track("c1");
    mgr.setSessionStatus("c1", { ...card, lastTurn: "Wired the webhook route." });
    expect(new SessionManager(dbManager).get("c1")?.sessionStatus)
      .toEqual({ ...card, lastTurn: "Wired the webhook route." });

    // A card stored before req 31 has no line, and neither has one the agent
    // cleared: the field is absent rather than empty.
    mgr.setSessionStatus("c1", card);
    expect(new SessionManager(dbManager).get("c1")?.sessionStatus?.lastTurn).toBeUndefined();
  });

  it("has no card before the first write, and none after a clear", () => {
    const mgr = new SessionManager(dbManager);
    mgr.track("c1");
    expect(mgr.get("c1")?.sessionStatus).toBeUndefined();
    expect(mgr.sessionIdsWithStatus()).toEqual([]);
    mgr.setSessionStatus("c1", card);
    expect(mgr.sessionIdsWithStatus()).toEqual(["c1"]);
    mgr.setSessionStatus("c1", null);
    expect(mgr.get("c1")?.sessionStatus).toBeUndefined();
  });

  it("marks the card stale on a rewind and keeps the stored conversation", () => {
    const mgr = new SessionManager(dbManager);
    mgr.track("c1");
    mgr.setSessionStatus("c1", card);
    mgr.setAgentSessionId("c1", "thread-1");

    // The card is kept, not cleared: a rewind can remove the work it describes.
    mgr.markRewound("c1", { chat: false });
    expect(mgr.get("c1")?.sessionStatus).toEqual({ ...card, fresh: false });
    expect(mgr.get("c1")?.agentSessionId).toBe("thread-1");
  });

  it("reads a corrupt or shapeless card as no card", () => {
    const mgr = new SessionManager(dbManager);
    mgr.track("c1");
    for (const raw of ["not json", '{"needsYou":"x"}']) {
      dbManager.db.prepare("UPDATE sessions SET session_status = ? WHERE id = ?").run(raw, "c1");
      expect(mgr.get("c1")?.sessionStatus).toBeUndefined();
    }
  });
});

describe("setAgentGoal (docs/154 req 6)", () => {
  let dbManager: DatabaseManager;
  beforeEach(() => { dbManager = new DatabaseManager(":memory:"); });
  afterEach(() => { dbManager.close(); });

  const goal = { objective: "Ship it", status: "active", tokenBudget: null, tokensUsed: 0, timeUsedSeconds: 0, updatedAt: 1 };

  it("persists the goal and reports only changes the chip shows", () => {
    const mgr = new SessionManager(dbManager);
    mgr.track("g1");
    expect(mgr.setAgentGoal("g1", goal)).toBe(true);
    expect(new SessionManager(dbManager).get("g1")?.agentGoal).toEqual(goal);
    expect(mgr.setAgentGoal("g1", { ...goal, tokensUsed: 500, updatedAt: 2 })).toBe(false);
    expect(mgr.setAgentGoal("g1", { ...goal, status: "paused" })).toBe(true);
    expect(mgr.get("g1")?.agentGoal?.status).toBe("paused");
  });

  it("clears the goal", () => {
    const mgr = new SessionManager(dbManager);
    mgr.track("g1");
    mgr.setAgentGoal("g1", goal);
    expect(mgr.setAgentGoal("g1", null)).toBe(true);
    expect(mgr.get("g1")?.agentGoal).toBeUndefined();
    expect(mgr.setAgentGoal("g1", null)).toBe(false);
  });

  it("tells a never-read goal from a read absence of one", () => {
    const mgr = new SessionManager(dbManager);
    mgr.track("g1");
    expect(mgr.agentGoalChecked("g1")).toBe(false);
    // The first read is written even when it finds nothing, so it is not repeated.
    expect(mgr.setAgentGoal("g1", null)).toBe(true);
    expect(mgr.agentGoalChecked("g1")).toBe(true);
  });

  it("forgets the shown goal on a chat rewind, which forks the conversation", () => {
    const mgr = new SessionManager(dbManager);
    mgr.track("g1");
    mgr.setAgentSessionId("g1", "thread-1");
    mgr.setAgentGoal("g1", goal);
    mgr.markRewound("g1", { chat: false });
    expect(mgr.get("g1")?.agentGoal).toEqual(goal);

    mgr.markRewound("g1", { chat: true });
    expect(mgr.get("g1")?.agentGoal).toBeUndefined();
    expect(mgr.agentGoalChecked("g1")).toBe(false);
    expect(mgr.get("g1")?.agentSessionId).toBe("thread-1");
  });
});

// Every tab receives the list again on each change; only the open session's viewer reads these.
describe("session list rows", () => {
  let dbManager: DatabaseManager;
  beforeEach(() => { dbManager = new DatabaseManager(":memory:"); });
  afterEach(() => { dbManager.close(); });

  const goal = { objective: "Ship it", status: "active", tokenBudget: null, tokensUsed: 0, timeUsedSeconds: 0, updatedAt: 1 };
  const card = { status: "Routes done.", actions: [], fresh: true, writeSeq: 1, turnSeq: 0 };

  function heavySession(mgr: SessionManager): void {
    mgr.track("s1", "Heavy");
    mgr.setSessionStatus("s1", card);
    mgr.setAgentGoal("s1", goal);
    mgr.setConversationReplay("s1", "User: the whole transcript");
    mgr.setAgentResumeAt("s1", "msg-7");
    mgr.setAgentCodeMode("s1", true);
    mgr.setPendingAgentNotice("s1", "A notice for the agent.");
  }

  it("leave out the card, the goal, the replay, the rewind point and the notice", () => {
    const mgr = new SessionManager(dbManager);
    heavySession(mgr);

    for (const row of [mgr.list()[0], mgr.listAll()[0]]) {
      expect(row).not.toHaveProperty("sessionStatus");
      expect(row).not.toHaveProperty("agentGoal");
      expect(row).not.toHaveProperty("conversationReplay");
      expect(row).not.toHaveProperty("agentResumeAt");
      expect(row).not.toHaveProperty("agentCodeMode");
      expect(row).not.toHaveProperty("pendingAgentNotice");
    }
    expect(mgr.get("s1")).toMatchObject({ sessionStatus: card, agentGoal: goal });
  });

  it("are what toListRow makes of the full session", () => {
    const mgr = new SessionManager(dbManager);
    heavySession(mgr);
    expect(mgr.list()[0]).toEqual(toListRow(mgr.get("s1")!));
  });
});

describe("the conversation replay (docs/007)", () => {
  let dbManager: DatabaseManager;
  beforeEach(() => { dbManager = new DatabaseManager(":memory:"); });
  afterEach(() => { dbManager.close(); });

  it("stays stored until the CLI reports the conversation it started", () => {
    const mgr = new SessionManager(dbManager);
    mgr.track("fork");
    mgr.setConversationReplay("fork", "User: the parent's transcript");

    // Reading it for a spawn that then fails leaves it for the next spawn.
    expect(mgr.get("fork")?.conversationReplay).toBe("User: the parent's transcript");
    expect(mgr.get("fork")?.conversationReplay).toBe("User: the parent's transcript");

    mgr.setAgentSessionId("fork", "cli-reported-id");
    expect(mgr.get("fork")?.agentSessionId).toBe("cli-reported-id");
    expect(mgr.get("fork")?.conversationReplay).toBeUndefined();
  });
});

describe("a rewind point (docs/007 req 4)", () => {
  let dbManager: DatabaseManager;
  beforeEach(() => { dbManager = new DatabaseManager(":memory:"); });
  afterEach(() => { dbManager.close(); });

  it("survives the stored conversation resumed, and goes with the fork the CLI reports", () => {
    const mgr = new SessionManager(dbManager);
    mgr.track("s1");
    mgr.setAgentSessionId("s1", "thread-1");
    mgr.setAgentResumeAt("s1", "msg-7");

    // A resume reports the stored id again: the fork has not happened yet.
    mgr.setAgentSessionId("s1", "thread-1");
    expect(mgr.get("s1")?.agentResumeAt).toBe("msg-7");

    mgr.setAgentSessionId("s1", "thread-2");
    expect(mgr.get("s1")).toMatchObject({ agentSessionId: "thread-2" });
    expect(mgr.get("s1")?.agentResumeAt).toBeUndefined();
  });

  it("leaves the conversation's Code Mode as it started (docs/341-code-mode-setting req 7)", () => {
    const mgr = new SessionManager(dbManager);
    mgr.track("s1");
    expect(mgr.get("s1")?.agentCodeMode).toBeUndefined();
    mgr.setAgentCodeMode("s1", true);
    mgr.setAgentSessionId("s1", "thread-1");
    mgr.setAgentSessionId("s1", "thread-2");
    expect(mgr.get("s1")?.agentCodeMode).toBe(true);
    mgr.setAgentCodeMode("s1", false);
    expect(mgr.get("s1")?.agentCodeMode).toBeUndefined();
  });

  it("is cleared by an undo, and the stored id stays", () => {
    const mgr = new SessionManager(dbManager);
    mgr.track("s1");
    mgr.setAgentSessionId("s1", "thread-1");
    mgr.setAgentResumeAt("s1", "msg-7");
    mgr.setAgentResumeAt("s1", null);
    expect(mgr.get("s1")?.agentResumeAt).toBeUndefined();
    expect(mgr.get("s1")?.agentSessionId).toBe("thread-1");
  });
});

describe("removePendingAgentNotice (docs/007 req 3)", () => {
  let dbManager: DatabaseManager;
  beforeEach(() => { dbManager = new DatabaseManager(":memory:"); });
  afterEach(() => { dbManager.close(); });

  it("takes out exactly its own line and keeps the others", () => {
    const mgr = new SessionManager(dbManager);
    mgr.track("s1");
    mgr.appendPendingAgentNotice("s1", "Earlier notice.\n\nWith a paragraph.");
    mgr.appendPendingAgentNotice("s1", "Rolled back to abc1234.");
    mgr.appendPendingAgentNotice("s1", "Rolled back to def5678.");

    mgr.removePendingAgentNotice("s1", "Rolled back to def5678.");
    expect(mgr.get("s1")?.pendingAgentNotice).toBe("Earlier notice.\n\nWith a paragraph.\n\nRolled back to abc1234.");

    mgr.removePendingAgentNotice("s1", "Rolled back to abc1234.");
    expect(mgr.get("s1")?.pendingAgentNotice).toBe("Earlier notice.\n\nWith a paragraph.");
  });

  it("leaves no empty notice behind", () => {
    const mgr = new SessionManager(dbManager);
    mgr.track("s1");
    mgr.appendPendingAgentNotice("s1", "Rolled back to abc1234.");
    mgr.removePendingAgentNotice("s1", "Rolled back to abc1234.");
    expect(mgr.get("s1")?.pendingAgentNotice).toBeUndefined();
    expect(mgr.consumePendingAgentNotice("s1")).toBeUndefined();
  });
});

describe("onDetailsChanged", () => {
  let dbManager: DatabaseManager;
  beforeEach(() => { dbManager = new DatabaseManager(":memory:"); });
  afterEach(() => { dbManager.close(); });

  const goal = { objective: "Ship it", status: "active", tokenBudget: null, tokensUsed: 0, timeUsedSeconds: 0, updatedAt: 1 };
  const card = { status: "Routes done.", actions: [], fresh: true, writeSeq: 1, turnSeq: 0 };

  it("names the session on each card write, shown goal change and rewind", () => {
    const mgr = new SessionManager(dbManager);
    mgr.track("s1");
    const changed: string[] = [];
    mgr.onDetailsChanged((id) => changed.push(id));

    mgr.setSessionStatus("s1", card);
    mgr.setAgentGoal("s1", goal);
    // Only the token count moved, which the chip does not show.
    mgr.setAgentGoal("s1", { ...goal, tokensUsed: 50 });
    mgr.markRewound("s1", { chat: true });

    expect(changed).toEqual(["s1", "s1", "s1"]);
  });

  it("stops after the unsubscribe", () => {
    const mgr = new SessionManager(dbManager);
    mgr.track("s1");
    const changed: string[] = [];
    const off = mgr.onDetailsChanged((id) => changed.push(id));
    off();
    mgr.setSessionStatus("s1", card);
    expect(changed).toEqual([]);
  });

  it("keeps the write and the other listeners when one listener throws", () => {
    const mgr = new SessionManager(dbManager);
    mgr.track("s1");
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const changed: string[] = [];
    mgr.onDetailsChanged(() => { throw new Error("socket gone"); });
    mgr.onDetailsChanged((id) => changed.push(id));

    mgr.setSessionStatus("s1", card);

    expect(mgr.get("s1")?.sessionStatus).toEqual(card);
    expect(changed).toEqual(["s1"]);
    expect(logged).toHaveBeenCalled();
    logged.mockRestore();
  });
});

describe("docs/324-scheduled-sessions — a run's session fields", () => {
  let dbManager: DatabaseManager;
  beforeEach(() => { dbManager = new DatabaseManager(":memory:"); });
  afterEach(() => { dbManager.close(); });

  it("round-trip through get, list and listAll", () => {
    const mgr = new SessionManager(dbManager);
    mgr.track("run");
    mgr.setScheduleRun("run", "sched-1", "run-1", "Europe/Berlin");
    mgr.setRunFinishedAt("run", "2026-10-07T10:00:00.000Z");
    mgr.setRunStoppedAt("run", "2026-10-07T09:30:00.000Z");
    mgr.setLastTurnOutcome("run", "quota-refused");
    mgr.grantScheduleNotes("run", "sched-2");

    const expected = {
      scheduleId: "sched-1",
      scheduleRunId: "run-1",
      runTimeZone: "Europe/Berlin",
      runFinishedAt: "2026-10-07T10:00:00.000Z",
      runStoppedAt: "2026-10-07T09:30:00.000Z",
      lastTurnOutcome: "quota-refused",
      scheduleNotesGrants: ["sched-2"],
    };
    expect(mgr.get("run")).toMatchObject(expected);
    expect(mgr.list()[0]).toMatchObject(expected);
    expect(mgr.listAll()[0]).toMatchObject(expected);
  });

  it("are absent on a session that is not a run, and cleared by null", () => {
    const mgr = new SessionManager(dbManager);
    mgr.track("plain");
    const fields = ["scheduleId", "scheduleRunId", "runTimeZone", "runFinishedAt", "runStoppedAt", "lastTurnOutcome", "scheduleNotesGrants"];
    for (const field of fields) expect(mgr.get("plain")).not.toHaveProperty(field);

    mgr.setRunFinishedAt("plain", "2026-10-07T10:00:00.000Z");
    mgr.setRunStoppedAt("plain", "2026-10-07T10:00:00.000Z");
    mgr.setLastTurnOutcome("plain", "errored");
    mgr.setRunFinishedAt("plain", null);
    mgr.setRunStoppedAt("plain", null);
    mgr.setLastTurnOutcome("plain", null);
    for (const field of fields) expect(mgr.get("plain")).not.toHaveProperty(field);
  });

  it("keep why the last turn ended empty, and clear it with the next outcome (planning#222)", () => {
    const mgr = new SessionManager(dbManager);
    mgr.track("s1");
    const reason = () =>
      (dbManager.db.prepare("SELECT last_turn_empty_reason FROM sessions WHERE id = ?").get("s1") as
        { last_turn_empty_reason: string | null }).last_turn_empty_reason;
    expect(reason()).toBeNull();

    mgr.setLastTurnOutcome("s1", "ok", "prompt-not-echoed");
    expect(reason()).toBe("prompt-not-echoed");
    expect(mgr.get("s1")!.lastTurnOutcome).toBe("ok");

    mgr.setLastTurnOutcome("s1", "ok");
    expect(reason()).toBeNull();
  });

  it("keep one notes grant per schedule (req 30)", () => {
    const mgr = new SessionManager(dbManager);
    mgr.track("s1");
    mgr.grantScheduleNotes("s1", "sched-a");
    mgr.grantScheduleNotes("s1", "sched-b");
    mgr.grantScheduleNotes("s1", "sched-a");
    expect(mgr.get("s1")!.scheduleNotesGrants).toEqual(["sched-a", "sched-b"]);

    mgr.grantScheduleNotes("missing", "sched-a");
    expect(mgr.get("missing")).toBeUndefined();
  });

  it("drop a last-turn outcome it does not know", () => {
    const mgr = new SessionManager(dbManager);
    mgr.track("s1");
    dbManager.db.prepare("UPDATE sessions SET last_turn_outcome = 'exploded' WHERE id = 's1'").run();
    expect(mgr.get("s1")).not.toHaveProperty("lastTurnOutcome");
  });

  const card = (needsYou?: string[]) => ({
    status: "Sweeping PRs", actions: [], fresh: true, writeSeq: 1, turnSeq: 1, ...(needsYou ? { needsYou } : {}),
  });

  it("list a run's question and manual steps for its \"needs you\" (reqs 21, 31)", () => {
    const mgr = new SessionManager(dbManager);
    mgr.track("run");
    mgr.setScheduleRun("run", "sched-1", "run-1");
    expect(mgr.list()[0]).not.toHaveProperty("awaitingAnswer");
    expect(mgr.list()[0]).not.toHaveProperty("manualStepCount");

    mgr.setAwaitingAnswer("run", true);
    mgr.setSessionStatus("run", card(["Rotate the token", "Approve the deploy"]));
    expect(mgr.list()[0]).toMatchObject({ awaitingAnswer: true, manualStepCount: 2 });

    mgr.setSessionStatus("run", card());
    expect(mgr.list()[0]).not.toHaveProperty("manualStepCount");
  });

  it("list the question of a session that is not a run, but not its manual steps", () => {
    const mgr = new SessionManager(dbManager);
    mgr.track("plain");
    mgr.setSessionStatus("plain", card(["Rotate the token"]));
    expect(mgr.list()[0]).not.toHaveProperty("awaitingAnswer");

    mgr.setAwaitingAnswer("plain", true);
    expect(mgr.list()[0]).toMatchObject({ awaitingAnswer: true });
    expect(mgr.list()[0]).not.toHaveProperty("manualStepCount");

    mgr.setAwaitingAnswer("plain", false);
    expect(mgr.list()[0]).not.toHaveProperty("awaitingAnswer");
  });

  it("report whether the question mark changed, so a change can be published", () => {
    const mgr = new SessionManager(dbManager);
    mgr.track("run");
    expect(mgr.setAwaitingAnswer("run", true)).toBe(true);
    expect(mgr.setAwaitingAnswer("run", true)).toBe(false);
    expect(mgr.setAwaitingAnswer("run", false)).toBe(true);
    expect(mgr.setAwaitingAnswer("missing", true)).toBe(false);
  });

  it("do not touch a finished run, as for a merged session (docs/316 req 5)", () => {
    const mgr = new SessionManager(dbManager);
    mgr.track("run");
    mgr.setScheduleRun("run", "sched-1", "run-1");
    dbManager.db.prepare("UPDATE sessions SET last_used_at = '2020-01-01T00:00:00.000Z' WHERE id = 'run'").run();
    mgr.setRunFinishedAt("run", "2020-01-01T00:00:05.000Z");
    mgr.touchUnlessResolved("run");
    expect(mgr.get("run")!.lastUsedAt).toBe("2020-01-01T00:00:00.000Z");

    mgr.setRunFinishedAt("run", null);
    mgr.touchUnlessResolved("run");
    expect(mgr.get("run")!.lastUsedAt > "2020-01-02").toBe(true);
  });

  describe("the sidebar cap (req 20)", () => {
    const repo = "https://github.com/o/r.git";
    const run = (id: string, finishedAt: string, extra: Partial<SessionInfo> = {}): SessionInfo => ({
      id, title: id, createdAt: "2024-01-01T00:00:00.000Z", lastUsedAt: "2024-01-01T00:00:00.000Z",
      remoteUrl: repo, scheduleId: "sched-1", runFinishedAt: finishedAt, ...extra,
    });
    const merged = (id: string, mergedAt: string): SessionInfo => ({
      id, title: id, createdAt: "2024-01-01T00:00:00.000Z", lastUsedAt: mergedAt, remoteUrl: repo, mergedAt,
    });

    it("counts runs and regular sessions separately, so runs never push the user's own out", () => {
      const sessions = [
        merged("m1", "2024-01-01 09:00:00"),
        run("r1", "2024-01-02T09:00:00.000Z"),
        run("r2", "2024-01-03T09:00:00.000Z"),
        run("r3", "2024-01-04T09:00:00.000Z"),
      ];
      expect(filterVisibleInSidebar(sessions, 1).map((s) => s.id).sort()).toEqual(["m1", "r3"]);
    });

    it("ranks runs by when they finished, not by their PR", () => {
      const sessions = [
        run("old-finish", "2024-01-02T09:00:00.000Z", { mergedAt: "2024-01-09 09:00:00" }),
        run("new-finish", "2024-01-05T09:00:00.000Z"),
      ];
      expect(filterVisibleInSidebar(sessions, 1).map((s) => s.id)).toEqual(["new-finish"]);
    });

    it("keeps a run that is not finished, whatever its PR says", () => {
      const sessions = [
        run("waiting", "", { runFinishedAt: undefined, mergedAt: "2024-01-01 09:00:00" }),
        run("r2", "2024-01-03T09:00:00.000Z"),
      ];
      expect(filterVisibleInSidebar(sessions, 1).map((s) => s.id).sort()).toEqual(["r2", "waiting"]);
    });

    it("counts a run's spawned session in the Scheduled view's cap", () => {
      const child = { ...merged("kid", "2024-01-06 09:00:00"), parentSessionId: "r2", rootSessionId: "r2" };
      const sessions = [
        merged("m1", "2024-01-01 09:00:00"),
        merged("m2", "2024-01-02 09:00:00"),
        run("r2", "2024-01-03T09:00:00.000Z"),
        child,
      ];
      expect(filterVisibleInSidebar(sessions, 2).map((s) => s.id).sort()).toEqual(["kid", "m1", "m2", "r2"]);
    });

    // The browser tells a run's spawned session by its run, so it must never get one without the other.
    it("hides a run's done spawned session along with its run", () => {
      const child = { ...merged("kid", "2024-01-09 09:00:00"), parentSessionId: "r0", rootSessionId: "r0" };
      const sessions = [
        run("r0", "2024-01-01T09:00:00.000Z"),
        child,
        ...[2, 3, 4, 5].map((d) => run(`r${d}`, `2024-01-0${d}T09:00:00.000Z`)),
      ];
      const visible = filterVisibleInSidebar(sessions, 5).map((s) => s.id);
      expect(visible).not.toContain("r0");
      expect(visible).not.toContain("kid");
      expect(visible.sort()).toEqual(["r2", "r3", "r4", "r5"]);

      const working = { ...child, mergedAt: undefined };
      expect(filterVisibleInSidebar([...sessions.filter((s) => s.id !== "kid"), working], 5).map((s) => s.id))
        .toEqual(expect.arrayContaining(["r0", "kid"]));
    });
  });
});

describe("docs/239-self-merge-wake — a self-watch stored by older code moves to its own column", () => {
  let dbManager: DatabaseManager;

  beforeEach(() => {
    dbManager = new DatabaseManager(":memory:");
  });

  afterEach(() => {
    dbManager.close();
  });

  const SELF = {
    parentSessionId: "s", kind: "self" as const, watchId: "w-old", prNumber: 251,
    state: "merge-observed" as const, registeredAt: "t0", observedAt: "t1", deliveryAttempts: 1, deliveryId: "w-old:1",
  };
  const PARENT = { parentSessionId: "coordinator", state: "armed" as const, registeredAt: "t0" };

  // The older code wrote both kinds of watch into this one column.
  function storeAsOlderCode(id: string, mergeWatch: string): void {
    new SessionManager(dbManager).track(id, "S", `/ws/${id}`);
    dbManager.db.prepare("UPDATE sessions SET merge_watch = ? WHERE id = ?").run(mergeWatch, id);
  }

  it("moves a session's own watch on the next start and leaves a parent's watch in place", () => {
    storeAsOlderCode("s", JSON.stringify(SELF));
    storeAsOlderCode("child", JSON.stringify(PARENT));

    const mgr = new SessionManager(dbManager);

    expect(mgr.getSelfMergeWatch("s")).toEqual(SELF);
    expect(mgr.getMergeWatch("s")).toBeUndefined();
    expect(mgr.getMergeWatch("child")).toEqual(PARENT);
    expect(mgr.getSelfMergeWatch("child")).toBeUndefined();
    expect(mgr.listPendingMergeWatches().map((e) => `${e.childSessionId}:${e.watch.kind ?? "parent"}`).sort())
      .toEqual(["child:parent", "s:self"]);
  });

  it("does it on every start, so a rollback to the older code and back loses nothing", () => {
    const beforeRollback = new SessionManager(dbManager);
    beforeRollback.track("s", "S", "/ws/s");
    beforeRollback.setSelfMergeWatch("s", { ...SELF, watchId: "w-before-rollback", prNumber: 250 });
    // The older code runs for a while: it cannot see the new column, and the session arms again.
    dbManager.db.prepare("UPDATE sessions SET merge_watch = ? WHERE id = 's'").run(JSON.stringify(SELF));

    const afterRollForward = new SessionManager(dbManager);

    // The watch the older code stored is the newer arming, so it wins, as a re-arm does.
    expect(afterRollForward.getSelfMergeWatch("s")).toEqual(SELF);
    expect(afterRollForward.getMergeWatch("s")).toBeUndefined();
  });

  it("also moves a watch the older code already delivered, which it stored without `kind`", () => {
    const beforeRollback = new SessionManager(dbManager);
    beforeRollback.track("s", "S", "/ws/s");
    beforeRollback.setSelfMergeWatch("s", { ...SELF, state: "armed" });
    const delivered = { parentSessionId: "s", state: "delivered" as const, registeredAt: "t0", deliveredAt: "t2" };
    dbManager.db.prepare("UPDATE sessions SET merge_watch = ? WHERE id = 's'").run(JSON.stringify(delivered));

    const afterRollForward = new SessionManager(dbManager);

    // Without the move, the armed watch from before the rollback would wake the session again.
    expect(afterRollForward.getSelfMergeWatch("s")).toEqual(delivered);
    expect(afterRollForward.getMergeWatch("s")).toBeUndefined();
    expect(afterRollForward.listPendingMergeWatches()).toEqual([]);
  });

  it("reads JSON with any spacing, and leaves corrupt JSON where it is", () => {
    storeAsOlderCode("spaced", JSON.stringify(SELF, null, 2));
    storeAsOlderCode("corrupt", '{"kind":"self"');

    const mgr = new SessionManager(dbManager);

    expect(mgr.getSelfMergeWatch("spaced")).toEqual(SELF);
    expect(mgr.getSelfMergeWatch("corrupt")).toBeUndefined();
    expect(dbManager.db.prepare("SELECT merge_watch FROM sessions WHERE id = 'corrupt'").get())
      .toEqual({ merge_watch: '{"kind":"self"' });
  });

  describe("docs/342-transient-provider-retry req 9: transientRetryAt", () => {
    const AT = "2026-11-13T10:00:30.000Z";
    function waiting(mgr: SessionManager, cause: "transient" | "quota", lastUsedAt?: string): void {
      mgr.track("sess-1");
      mgr.setQuotaResume("sess-1", {
        agentId: "claude",
        cause,
        lastUsedAt: lastUsedAt ?? mgr.get("sess-1")!.lastUsedAt,
        wakeAttempts: 0,
        notBefore: AT,
        transientRetry: 1,
      });
    }

    it("is on the row and the list while a continuation waits", () => {
      const mgr = new SessionManager(dbManager);
      waiting(mgr, "transient");
      expect(mgr.get("sess-1")!.transientRetryAt).toBe(AT);
      expect(mgr.list().find((r) => r.id === "sess-1")!.transientRetryAt).toBe(AT);
    });

    it("is gone once a newer turn has started, before the manager drops the entry", () => {
      const mgr = new SessionManager(dbManager);
      waiting(mgr, "transient", "2020-01-01T00:00:00.000Z");
      expect(mgr.get("sess-1")!.transientRetryAt).toBeUndefined();
    });

    it("is not set for a quota continuation, or once cleared", () => {
      const mgr = new SessionManager(dbManager);
      waiting(mgr, "quota");
      expect(mgr.get("sess-1")!.transientRetryAt).toBeUndefined();
      waiting(mgr, "transient");
      mgr.setQuotaResume("sess-1", null);
      expect(mgr.get("sess-1")!.transientRetryAt).toBeUndefined();
    });
  });
});

