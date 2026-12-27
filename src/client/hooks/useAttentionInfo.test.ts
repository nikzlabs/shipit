import { describe, it, expect } from "vitest";
import { computeAttentionReason, rowAttentionInputs, runAttentionReason, type AttentionInputs } from "./useAttentionInfo.js";
import type { SessionListRow } from "../../server/shared/types.js";
import type { PrCardState } from "../stores/pr-store.js";
import type { PrStatusSummary } from "../../server/shared/types/github-types.js";

function inputs(overrides: Partial<AttentionInputs> = {}): AttentionInputs {
  return {
    card: undefined,
    status: undefined,
    isAgentRunning: false,
    awaitingPermission: false,
    hasBackgroundTasks: false,
    autoFixEnabled: false,
    autoResolveEnabled: false,
    resolved: false,
    muted: false,
    workspaceBlockKind: undefined,
    runReason: null,
    awaitingAnswer: false,
    timerArmed: false,
    ...overrides,
  };
}

function card(overrides: Partial<PrCardState> = {}): PrCardState {
  return { cardId: "c1", phase: "open", ...overrides } as PrCardState;
}

function status(overrides: Partial<PrStatusSummary> = {}): PrStatusSummary {
  return { prState: "open", mergeable: "mergeable", ...overrides } as PrStatusSummary;
}

const FAILURE = { state: "failure" as const, total: 3, passed: 1, failed: 2, pending: 0 };

describe("computeAttentionReason", () => {
  it("reports a workflow that did not start, which neither auto-fix nor a wait resolves", () => {
    const startupFailures = [{ name: "Labeler", summary: "workflow did not start" }];
    const green = { state: "success" as const, total: 4, passed: 4, failed: 0, pending: 0, startupFailures };
    const reason = (over: Partial<AttentionInputs>) => computeAttentionReason(inputs({ status: status(), ...over }));
    expect(reason({ card: card({ checks: green }) })).toBe("A CI workflow did not start");
    expect(reason({ card: card({ checks: { ...green, state: "none", total: 0, passed: 0 } }) })).toBe("A CI workflow did not start");
    expect(reason({ card: card({ checks: { ...FAILURE, startupFailures } }), autoFixEnabled: true })).toBe("A CI workflow did not start");
    expect(reason({ card: card({ checks: { ...FAILURE, startupFailures } }) })).toBe("CI checks failed");
    expect(reason({ card: card({ checks: green }), status: status({ mergeable: "conflicting" }) })).toBe("PR has merge conflicts");
    expect(reason({ card: card({ checks: green }), status: status({ mergeable: "conflicting" }), autoResolveEnabled: true }))
      .toBe("A CI workflow did not start");
    expect(reason({ card: card({ checks: { ...green, state: "pending" }, autoMerge: { enabled: true, mergeMethod: "squash" } }) }))
      .toBe("A CI workflow did not start");
    expect(reason({ card: card({ checks: green }), isAgentRunning: true })).toBeNull();
    expect(reason({ card: card({ checks: green }), status: status({ prState: "merged" }) })).toBeNull();
  });

  it("leaves only \"Waiting for your input\" out while a timer is armed (docs/354-session-timers req 19)", () => {
    expect(computeAttentionReason(inputs())).toBe("Waiting for your input");
    expect(computeAttentionReason(inputs({ timerArmed: true }))).toBeNull();
    expect(computeAttentionReason(inputs({ timerArmed: true, awaitingAnswer: true }))).toBe("Waiting for your answer");
    expect(computeAttentionReason(inputs({ timerArmed: true, runReason: "A manual step needs you" }))).toBe("A manual step needs you");
    expect(computeAttentionReason(inputs({ timerArmed: true, card: card({ checks: FAILURE }) }))).toBe("CI checks failed");
    expect(computeAttentionReason(inputs({ timerArmed: true, status: status({ mergeable: "conflicting" }) }))).toBe("PR has merge conflicts");
  });

  it("returns null while the agent is running, masking everything else", () => {
    expect(
      computeAttentionReason(inputs({ isAgentRunning: true, card: card({ checks: FAILURE }) })),
    ).toBeNull();
  });

  describe("background tasks (docs/235)", () => {
    it("stays silent while background work is outstanding", () => {

      expect(computeAttentionReason(inputs({ hasBackgroundTasks: true }))).toBeNull();
    });

    it("reports 'Waiting for your input' once the tasks drain", () => {
      expect(computeAttentionReason(inputs({ hasBackgroundTasks: false }))).toBe(
        "Waiting for your input",
      );
    });

    it("does NOT mask a blocked permission prompt", () => {

      expect(
        computeAttentionReason(inputs({ hasBackgroundTasks: true, awaitingPermission: true })),
      ).toBe("Needs your approval to continue");
    });
  });

  describe("awaiting permission (Thread C)", () => {
    it("surfaces a blocked permission prompt as the highest-priority reason", () => {
      expect(computeAttentionReason(inputs({ awaitingPermission: true }))).toBe(
        "Needs your approval to continue",
      );
    });

    it("outranks the agent-running short-circuit (the agent is held inside the gated call)", () => {
      expect(
        computeAttentionReason(
          inputs({ awaitingPermission: true, isAgentRunning: true, card: card({ checks: FAILURE }) }),
        ),
      ).toBe("Needs your approval to continue");
    });
  });

  describe("CI failure", () => {
    it("notifies when auto-fix is off", () => {
      expect(computeAttentionReason(inputs({ card: card({ checks: FAILURE }) }))).toBe(
        "CI checks failed",
      );
    });

    it("stays silent when auto-fix is enabled and a retry is still coming (idle/deferred)", () => {
      for (const s of ["idle", "deferred"] as const) {
        expect(
          computeAttentionReason(
            inputs({
              autoFixEnabled: true,
              card: card({ checks: FAILURE, autoFix: { status: s, attemptCount: 1, maxAttempts: 3 } }),
            }),
          ),
        ).toBeNull();
      }
    });

    it("stays silent while a fix is actively running, even if the setting reads off", () => {
      expect(
        computeAttentionReason(
          inputs({
            card: card({ checks: FAILURE, autoFix: { status: "running", attemptCount: 1, maxAttempts: 3 } }),
          }),
        ),
      ).toBeNull();
    });

    it("notifies when the fix loop is exhausted — now the user must act", () => {
      expect(
        computeAttentionReason(
          inputs({
            autoFixEnabled: true,
            card: card({ checks: FAILURE, autoFix: { status: "exhausted", attemptCount: 3, maxAttempts: 3 } }),
          }),
        ),
      ).toBe("CI fix failed after 3 attempts");
    });

    it("docs/186 — notifies when auto-fix is on but paused for this session", () => {
      expect(
        computeAttentionReason(
          inputs({
            autoFixEnabled: true,
            autoFixPaused: true,
            card: card({ checks: FAILURE, autoFix: { status: "idle", attemptCount: 0, maxAttempts: 3 } }),
          }),
        ),
      ).toBe("CI checks failed");
    });
  });

  describe("merge conflict", () => {
    const conflicting = status({ mergeable: "conflicting" });

    it("notifies when auto-resolve is off", () => {
      expect(computeAttentionReason(inputs({ status: conflicting, card: card() }))).toBe(
        "PR has merge conflicts",
      );
    });

    it("stays silent when auto-resolve is enabled and a retry is still coming", () => {
      for (const s of ["idle", "deferred", "running"] as const) {
        expect(
          computeAttentionReason(
            inputs({
              autoResolveEnabled: true,
              status: conflicting,
              card: card({ autoResolve: { status: s, attemptCount: 1, maxAttempts: 3 } }),
            }),
          ),
        ).toBeNull();
      }
    });

    it("notifies when the resolve loop is exhausted", () => {
      expect(
        computeAttentionReason(
          inputs({
            autoResolveEnabled: true,
            status: conflicting,
            card: card({ autoResolve: { status: "exhausted", attemptCount: 3, maxAttempts: 3 } }),
          }),
        ),
      ).toBe("Conflict resolution failed after 3 attempts");
    });

    it("docs/338 — notifies when auto-resolve is on but paused for this session", () => {
      expect(
        computeAttentionReason(
          inputs({
            autoResolveEnabled: true,
            autoResolvePaused: true,
            status: conflicting,
            card: card({ autoResolve: { status: "deferred", attemptCount: 1, maxAttempts: 3 } }),
          }),
        ),
      ).toBe("PR has merge conflicts");
    });

    it("docs/338 — a CI failure auto-fix is handling does not hide a paused conflict", () => {
      const both = {
        autoFixEnabled: true,
        autoResolveEnabled: true,
        status: conflicting,
        card: card({ checks: FAILURE, autoFix: { status: "idle" as const, attemptCount: 0, maxAttempts: 3 } }),
      };
      expect(computeAttentionReason(inputs({ ...both, autoResolvePaused: true }))).toBe("PR has merge conflicts");
      expect(computeAttentionReason(inputs(both))).toBeNull();
    });

    it("still notifies on conflict when auto-merge is on but auto-resolve is off", () => {
      expect(
        computeAttentionReason(
          inputs({
            status: conflicting,
            card: card({ autoMerge: { enabled: true, mergeMethod: "squash" } }),
          }),
        ),
      ).toBe("PR has merge conflicts");
    });
  });

  describe("auto-merge", () => {
    it("notifies on a config blocker auto-merge cannot pass", () => {
      expect(
        computeAttentionReason(
          inputs({
            card: card({
              autoMerge: {
                enabled: true,
                mergeMethod: "squash",
                error: { code: "no_branch_protection", message: "x", settingsUrl: "y" },
              },
            }),
          }),
        ),
      ).toBe("Auto-merge needs repo configuration");
    });

    it("stays silent on an optimistically-merged card whose poller status is still open", () => {
      expect(
        computeAttentionReason(
          inputs({
            status: status({ prState: "open" }),
            card: card({
              phase: "merged",
              autoMerge: {
                enabled: true,
                mergeMethod: "squash",
                error: { code: "no_branch_protection", message: "x", settingsUrl: "y" },
              },
            }),
          }),
        ),
      ).toBeNull();
    });

    it.each(["merged", "closed"] as const)(
      "stays silent on a %s PR still carrying an auto-merge error",
      (prState) => {
        expect(
          computeAttentionReason(
            inputs({
              status: status({ prState }),
              card: card({
                phase: "merged",
                autoMerge: {
                  enabled: true,
                  mergeMethod: "squash",
                  error: { code: "no_branch_protection", message: "x", settingsUrl: "y" },
                },
              }),
            }),
          ),
        ).toBeNull();
      },
    );

    it("stays silent on an idle clean open PR when auto-merge owns the merge", () => {
      expect(
        computeAttentionReason(
          inputs({
            status: status({ checks: undefined }),
            card: card({ autoMerge: { enabled: true, mergeMethod: "squash" } }),
          }),
        ),
      ).toBeNull();
    });
  });

  describe("default idle", () => {
    it("notifies 'Waiting for your input' when nothing is automated", () => {
      expect(computeAttentionReason(inputs({ status: status() }))).toBe("Waiting for your input");
    });

    it("stays silent while checks are pending", () => {
      expect(
        computeAttentionReason(inputs({ card: card({ checks: { state: "pending", total: 1, passed: 0, failed: 0, pending: 1 } }) })),
      ).toBeNull();
    });

    it("stays silent once the PR is merged or closed", () => {
      expect(computeAttentionReason(inputs({ status: status({ prState: "merged" }) }))).toBeNull();
      expect(computeAttentionReason(inputs({ status: status({ prState: "closed" }) }))).toBeNull();
    });
  });

  describe("resolved session (matches the sidebar 'Recently resolved' grouping)", () => {
    it("stays silent for a resolved session even when its pr-store status still reads open", () => {

      expect(computeAttentionReason(inputs({ resolved: true, status: status({ prState: "open" }) }))).toBeNull();
    });

    it("stays silent for a resolved session carrying a stale CI failure", () => {

      expect(computeAttentionReason(inputs({ resolved: true, card: card({ checks: FAILURE }) }))).toBeNull();
    });

    it("still surfaces a blocked permission prompt — a live signal outranks resolved", () => {
      expect(computeAttentionReason(inputs({ resolved: true, awaitingPermission: true }))).toBe(
        "Needs your approval to continue",
      );
    });
  });

  describe("muted session (docs/277)", () => {
    it("silences the plain idle reason", () => {
      expect(computeAttentionReason(inputs({ muted: true }))).toBeNull();
    });

    it("silences a CI failure with auto-fix off", () => {

      expect(
        computeAttentionReason(inputs({ muted: true, card: card({ checks: FAILURE }) })),
      ).toBeNull();
    });

    it("silences a merge conflict", () => {
      expect(
        computeAttentionReason(inputs({ muted: true, status: status({ mergeable: "conflicting" }) })),
      ).toBeNull();
    });

    it("silences an auto-merge configuration blocker", () => {
      expect(
        computeAttentionReason(inputs({
          muted: true,
          card: card({
            autoMerge: {
              enabled: true,
              mergeMethod: "squash",
              error: { code: "no-permission", message: "Auto-merge is not enabled", settingsUrl: "https://example.test" },
            },
          }),
        })),
      ).toBeNull();
    });

    it("silences a blocked permission prompt too", () => {

      expect(computeAttentionReason(inputs({ muted: true, awaitingPermission: true }))).toBeNull();
    });

    it("restores the reason once the mute is gone", () => {
      expect(computeAttentionReason(inputs({ muted: false }))).toBe("Waiting for your input");
    });
  });

  describe("broken workspace (docs/298)", () => {
    it("names the block that is holding the workspace", () => {
      expect(computeAttentionReason(inputs({ workspaceBlockKind: "conflict" })))
        .toBe("Workspace has an unresolved merge or rebase");
      expect(computeAttentionReason(inputs({ workspaceBlockKind: "no-repository" })))
        .toBe("Workspace is no longer a git repository");
    });

    it("survives the running-agent and background-task short-circuits (req 4)", () => {
      expect(
        computeAttentionReason(inputs({ workspaceBlockKind: "conflict", isAgentRunning: true })),
      ).toBe("Workspace has an unresolved merge or rebase");
      expect(
        computeAttentionReason(inputs({ workspaceBlockKind: "conflict", hasBackgroundTasks: true })),
      ).toBe("Workspace has an unresolved merge or rebase");
    });

    it("survives a resolved PR — the incident session was merged weeks earlier", () => {
      expect(
        computeAttentionReason(inputs({ workspaceBlockKind: "conflict", resolved: true })),
      ).toBe("Workspace has an unresolved merge or rebase");
    });

    it("yields to a blocked permission prompt, which is the more immediate block", () => {
      expect(
        computeAttentionReason(inputs({ workspaceBlockKind: "conflict", awaitingPermission: true })),
      ).toBe("Needs your approval to continue");
    });

    it("stays silent while the session is muted (req 5)", () => {
      expect(
        computeAttentionReason(inputs({ workspaceBlockKind: "conflict", muted: true })),
      ).toBeNull();
    });

    it("outranks the ordinary CI-failure reason", () => {
      expect(
        computeAttentionReason(inputs({
          workspaceBlockKind: "unreadable",
          card: card({ checks: FAILURE }),
        })),
      ).toBe("Workspace has a file ShipIt can't read");
    });
  });

  const PENDING = { state: "pending" as const, total: 1, passed: 0, failed: 0, pending: 1 };

  describe("open question (docs/322)", () => {
    const question = "Waiting for your answer";

    it.each<[string, Partial<AttentionInputs>]>([
      ["checks are pending", { card: card({ checks: PENDING }) }],
      ["auto-merge is armed", { card: card({ autoMerge: { enabled: true, mergeMethod: "squash" } }) }],
      ["background tasks run", { hasBackgroundTasks: true }],
      ["CI failed with auto-fix on", {
        autoFixEnabled: true,
        card: card({ checks: FAILURE, autoFix: { status: "deferred", attemptCount: 0, maxAttempts: 3 } }),
      }],
      ["CI failed with auto-fix off", { card: card({ checks: FAILURE }) }],
      ["the PR conflicts with auto-resolve on", {
        autoResolveEnabled: true,
        status: status({ mergeable: "conflicting" }),
        card: card({ autoResolve: { status: "deferred", attemptCount: 0, maxAttempts: 3 } }),
      }],
      ["the PR is merged but the session is not resolved", { status: status({ prState: "merged" }) }],
      ["the PR is closed but the session is not resolved", { card: card({ phase: "closed" }) }],
      ["a run also has another reason", { runReason: "Run stopped on an error" }],
    ])("is reported while %s", (_state, over) => {
      expect(computeAttentionReason(inputs({ ...over, awaitingAnswer: true }))).toBe(question);
    });

    it("stays below mute, a permission prompt, a workspace block, a working agent and a resolved session", () => {
      const asking = { awaitingAnswer: true, hasBackgroundTasks: true };
      expect(computeAttentionReason(inputs({ ...asking, muted: true }))).toBeNull();
      expect(computeAttentionReason(inputs({ ...asking, awaitingPermission: true }))).toBe("Needs your approval to continue");
      expect(computeAttentionReason(inputs({ ...asking, workspaceBlockKind: "conflict" })))
        .toBe("Workspace has an unresolved merge or rebase");
      expect(computeAttentionReason(inputs({ ...asking, isAgentRunning: true }))).toBeNull();
      expect(computeAttentionReason(inputs({ ...asking, resolved: true }))).toBeNull();
    });
  });

  describe("scheduled run (docs/324-scheduled-sessions reqs 21, 31)", () => {
    const stopped = "Run stopped on an error";

    it("reports what a run left before the PR's silences", () => {
      expect(computeAttentionReason(inputs({ runReason: stopped, status: status({ prState: "merged" }) }))).toBe(stopped);
      expect(computeAttentionReason(inputs({ runReason: stopped, card: card({ phase: "closed" }) }))).toBe(stopped);
      expect(computeAttentionReason(inputs({ runReason: stopped, card: card({ checks: PENDING }) }))).toBe(stopped);
      expect(computeAttentionReason(inputs({
        runReason: stopped,
        card: card({ autoMerge: { enabled: true, mergeMethod: "squash" } }),
      }))).toBe(stopped);
    });

    it("stays silent while the run or its background work goes on, and once it is finished", () => {
      expect(computeAttentionReason(inputs({ runReason: stopped, isAgentRunning: true }))).toBeNull();
      expect(computeAttentionReason(inputs({ runReason: stopped, hasBackgroundTasks: true }))).toBeNull();
      expect(computeAttentionReason(inputs({ runReason: stopped, resolved: true }))).toBeNull();
      expect(computeAttentionReason(inputs({ runReason: stopped, muted: true }))).toBeNull();
    });
  });
});

describe("runAttentionReason", () => {
  const row = (overrides: Partial<SessionListRow> = {}): SessionListRow => ({
    id: "run", title: "Sweep · Oct 7", createdAt: "", lastUsedAt: "", remoteUrl: "", scheduleId: "sched-1", ...overrides,
  });

  it("is null for a session that is not a run", () => {
    expect(runAttentionReason(row({ scheduleId: undefined, manualStepCount: 1, lastTurnOutcome: "errored" }), true))
      .toBeNull();
  });

  it("names an error, an exhausted quota and a manual step", () => {
    expect(runAttentionReason(row({ lastTurnOutcome: "errored" }), true)).toBe("Run stopped on an error");
    expect(runAttentionReason(row({ lastTurnOutcome: "quota-refused" }), true)).toBe("Run stopped: out of quota");
    expect(runAttentionReason(row({ manualStepCount: 1 }), true)).toBe("A manual step needs you");
    expect(runAttentionReason(row({ manualStepCount: 3 }), true)).toBe("3 manual steps need you");
    expect(runAttentionReason(row({ lastTurnOutcome: "ok" }), true)).toBeNull();
  });

  it("ignores manual steps while the status card is off, as the card itself does", () => {
    expect(runAttentionReason(row({ manualStepCount: 2 }), false)).toBeNull();
  });

  it("carries an open question for a run and for any other session", () => {
    expect(rowAttentionInputs(row({ awaitingAnswer: true }), false).awaitingAnswer).toBe(true);
    expect(rowAttentionInputs(row({ scheduleId: undefined, awaitingAnswer: true }), false).awaitingAnswer).toBe(true);
    expect(rowAttentionInputs(row(), false).awaitingAnswer).toBe(false);
  });

  it("carries the session's own auto-fix and auto-resolve pauses", () => {
    expect(rowAttentionInputs(row({ autoResolveConflictsPaused: true }), false))
      .toMatchObject({ autoResolvePaused: true, autoFixPaused: false });
    expect(rowAttentionInputs(row({ autoFixCiPaused: true }), false))
      .toMatchObject({ autoResolvePaused: false, autoFixPaused: true });
  });
});
