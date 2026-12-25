---
issue: planning#190
description: When the PR poller sees the branch has conflicts with its base and the session's agent is idle, auto-start a rebase + agent-driven conflict resolution turn.
---

# 146 — Auto-Resolve Conflicts on Idle

> **Changed 2026-10-12 by [docs/329-user-steers-every-turn](../329-user-steers-every-turn/plan.md) part 3.** `systemTurn` and `systemTurnInProgress` are deleted. The rebase flow holds the session with `runner.sessionHold` (`session-hold.ts`), which no turn writes; the conflict-resolution turn is an ordinary turn that the user can steer, and the flow ends its agent process before it continues the rebase.

## Summary

When a session's open PR transitions to `mergeable: CONFLICTING` (typically because `main` moved while the session was idle) and the session's agent is not currently running a turn, automatically kick off the rebase-onto-base + agent-driven conflict resolution flow built in doc 094. The user comes back to a session that has either resolved itself or, if it couldn't, surfaced a clear failure card — instead of a PR sitting on "conflicts must be resolved" until the user notices.

A new global user setting, `autoResolveConflicts`, gates the behavior. Default off.

## Motivation

Today, after doc 094 shipped, ShipIt can rebase + force-push when the user (or the auto-push) explicitly drives it. But the common silent-failure path is:

1. The agent finishes a turn, pushes, opens a PR.
2. The user closes the tab or switches sessions.
3. Someone else lands a PR to `main`, or the user lands a different ShipIt session's PR.
4. This session's PR now shows "conflicts must be resolved" on GitHub. Nothing in ShipIt is doing anything about it.
5. The user comes back hours later, sees the conflict banner, has to click "Update branch", wait for the agent to attach, and drive the resolution turn manually.

The poller already knows mergeable state (see `PrStatusSummary.mergeable` in `pr-status-poller.ts`). The rebase + agent resolution loop already exists (doc 094). The auto-fix-on-CI-failure pattern already exists (`auto-fix-manager.ts`). This feature is just wiring those together with an idle gate and a setting — no new primitives.

This satisfies CLAUDE.md §1 ("ShipIt is the surface — the user does not leave it"): today the user has to either drive the rebase themselves inside ShipIt or, worse, bounce to GitHub's web UI to understand what's wrong. The auto-resolve path keeps the cycle entirely inside the product.

### Relationship to doc 113

Doc 113 (`pr-mergeable-state`) explicitly placed "Auto-firing the rebase on poller detection" in its Out-of-scope section, with the reasoning: "this can fire while the user is mid-thought on something else, and the rebase grabs the agent for an indeterminate number of turns. Manual trigger preserves user control." This doc is the deliberate reversal of that decision. The new mitigations that make auto-fire acceptable:

- **Default-off global setting.** Users opt in; the doc 113 status quo is preserved for anyone who doesn't.
- **Idle gate.** The auto-resolve never fires while the agent is mid-turn. The "rebase grabs the agent while user is mid-thought" failure mode from 113 is structurally prevented — the user finishes their work, the agent goes idle, *then* the auto-resolve queues.
- **3-attempt cap + 5-minute cooldown.** "Indeterminate number of turns" is bounded at 3 outer attempts, each capped at 10 minutes wall-clock and 10 inner rebase iterations.
- **Failure banner only on exhausted.** A user who toggles the setting on and forgets won't see per-attempt UI noise; only the terminal "we gave up" state surfaces.

Update doc 113's Out-of-scope to cross-reference this doc when this lands, so the two stay consistent.

## Design

### Trigger: PR poller mergeable transition

Piggyback on the existing per-repo poll (`pr-status-poller.ts`, 15s cadence). After computing the new `PrStatusSummary`, the poller unconditionally calls `autoConflictResolveManager.handleTransition(sessionId, current, baseBranch, headSha)` for every tracked session — same call site / same cadence as the existing `autoFix.handleTransition`. The manager itself owns the edge / sticky / unknown filtering.

No new polling, no new API calls. The mergeable field is already in the existing GraphQL query and the rate-limit budget already absorbs it.

**Headless gating — the poll must stay alive with no viewer.** "Piggyback on the existing per-repo poll" carries a hidden dependency: the poll loop only runs while `PollingGlobalGate.isOpen()` is true (`polling-global-gate.ts`), and with no browser viewer attached the gate is open only if `anyAutonomousActionInFlight()` finds a reason. Auto-resolve must register as one of those reasons — exactly like auto-fix does (planning#64) — or a viewerless session with a conflict is never polled, the conflict is never observed, and the rebase never fires. The gate therefore checks `autoConflictResolve.isEnabledFor(sessionId)` (armed) and `status === "running"`, mirroring the auto-fix armed/running checks. Without this the feature silently only worked while a tab was open (the same chicken-and-egg the planning#64 auto-fix fix described, on a path that fix didn't touch). Covered by `polling-global-gate.test.ts` ("armed auto-resolve … keeps the gate open").

**`mergeable === "unknown"` handling.** GitHub returns `UNKNOWN` while it's computing mergeability — common right after a push (mapped to `"unknown"` in `pr-status-poller.ts`, near the REST fallback at line ~693). If we naively edge-detect, a single sticky conflict will oscillate `conflicting → unknown → conflicting` and re-fire on every flop-back. The manager carries forward the **last non-unknown value** of `mergeable` per session in `lastKnownMergeable` and runs the edge test against *that*, not the raw `prev` summary. An `unknown` poll is treated as "no change" and never triggers, never resets. (The filter has to live in the manager — not the poller — because UNKNOWN-flop-back protection needs the cached history, not just the raw `prev` summary.)

### Manager: `AutoConflictResolveManager`

Mirrors `AutoFixManager` in shape so future readers map between them on sight. Lives in `src/server/orchestrator/auto-conflict-resolve-manager.ts`.

```typescript
export const MAX_AUTO_RESOLVE_ATTEMPTS = 3;

export type RebaseAndResolveCb = (
  sessionId: string,
  baseBranch: string,
) => Promise<AutoResolveResult>;

export interface AutoConflictResolveState {
  attemptCount: number;
  lastHeadSha: string;
  status: "idle" | "running" | "exhausted" | "deferred";
  lastError?: string;
  nextEligibleAt?: number;
  pendingReset?: boolean;
}

export class AutoConflictResolveManager {
  private states = new Map<string, AutoConflictResolveState>();
  private lastKnownMergeable = new Map<string, "mergeable" | "conflicting">();

  constructor(
    private readonly onChange: (sessionId: string) => void,
    private readonly getRunner: (sessionId: string) => SessionRunnerInterface | undefined,
    private readonly isGlobalEnabled: () => boolean,
    private rebaseAndResolveCb?: RebaseAndResolveCb,
  ) {}

  handleTransition(
    sessionId: string,
    current: PrStatusSummary,
    baseBranch: string,
    headSha: string,
  ): Promise<void>;

  onRunnerIdle(sessionId: string): Promise<void>;

  resetForUserActivity(sessionId: string): void;

  get(sessionId: string): AutoConflictResolveState | undefined;

  delete(sessionId: string): void;

  setRebaseAndResolveCb(cb: RebaseAndResolveCb): void;
}
```

`handleTransition` logic:

The algorithm relies on the cap + cooldown to prevent runaway firing, NOT on edge detection. There is no "fire only on the mergeable→conflicting edge" rule — that turns out to be both unnecessary (cap+cooldown gate it) and incompatible with retry semantics (a sticky conflict after the cooldown expires would be unable to re-fire). The `lastKnownMergeable` cache exists only to filter UNKNOWN polls.

1. If `current.mergeable === "unknown"` → return. Do not touch the cache. Only the polled head counts: another head than the last one ends a deferral and the arbiter's suppression (see "Settle window after a successful force-push").
2. Read `prevKnown = lastKnownMergeable.get(sessionId)` into a local **before** writing the cache. The local is the pre-poll snapshot used by the rest of the logic; the cache write at step 3 must not clobber it.
3. Write `lastKnownMergeable.set(sessionId, current.mergeable)`. This happens unconditionally — *before* the enable check at step 4 — so the cache stays accurate even while the feature is disabled. When the user later toggles the setting on, the first post-enable poll has the correct `prevKnown` for first-enable correctness (test 16).
4. If `isGlobalEnabled()` returns false → return.
4a. Read `state = states.get(sessionId)`. If undefined (first-seen for this session — common on first-enable, on first conflict after `delete()`, or after step 8 dropped a resolved-conflict entry), initialize as `{ attemptCount: 0, lastHeadSha: headSha, status: "idle" }` and write to `states`. All later steps (5–12) assume `state` is defined; this read+initialize is the only place it materializes.
5. If `status === "running"` → return. An in-flight attempt is still writing back; nothing to do this poll.
6. If `status === "exhausted"` → return. Terminal until `resetForUserActivity` clears it or the conflict is resolved; a new head alone does not.
7. If head SHA changed since last attempt → reset `attemptCount = 0`, clear `nextEligibleAt`, clear `lastError`, set `status = "idle"`.
8. If `current.mergeable !== "conflicting"` → the conflict resolved itself. Drop the per-session state entirely: `states.delete(sessionId)` and `lastKnownMergeable.delete(sessionId)`. Return. (Step 3 just wrote `current.mergeable` ("mergeable") into the cache; step 8 then deletes the same entry. Net effect is "no cache entry for non-conflicting sessions" — the step-3 write is structured for the conflicting branch and harmlessly written-then-deleted on the non-conflicting branch. We don't keep an `idle` state around for sessions whose conflicts resolved — for a long-running orchestrator this lets the manager's maps shrink as conflicts come and go. If the conflict re-appears later, the session re-initializes from first-seen, which is correct.)
9. If `attemptCount >= MAX_AUTO_RESOLVE_ATTEMPTS` → `status = "exhausted"`, emit, return.
10. If `nextEligibleAt` is set and `now() < nextEligibleAt` → return. The cooldown gates retry; we'll re-check on a later poll.
11. Pre-attempt gate: if no runner for the session (`getRunner(sessionId) === undefined`) → set `status = "deferred"`, emit, return. Otherwise check `runner.running`: if false, fall through to step 12; if true, set `status = "deferred"` and emit first (so the state is correct in case of re-entrancy — see below), then call `await runner.verifyRunningState()`. If verify confirms `true`, return. If verify reset the runner from running→idle (the stranded-running safety net), do NOT fall through to step 12 from this method — return instead, and let the re-entrant `onRunnerIdle` that fires synchronously from inside `verifyRunningState` own the next fire.

   Four operational notes: (a) `verifyRunningState` on `ContainerSessionRunner` skips the HTTP roundtrip when `_isRunning === false` at entry (`container-session-runner.ts:1370`); the HTTP call only fires when `_isRunning === true`. Step 11 only calls verify when `runner.running === true`, so the HTTP call always fires on this path. On an unreachable worker, verify logs and returns the existing `_isRunning` (`true` in this branch — that's fine — we keep deferring), but a chronically-unreachable container means we eat the HTTP timeout per session per 15s poll. If this shows up under load, add a recent-failure short-circuit in `verifyRunningState` itself, not here. (b) `verifyRunningState` on `ContainerSessionRunner` can emit the runner's `"idle"` event when it detects a stranded `running=true` and resets it (`container-session-runner.ts:1392`), which re-enters `autoConflictResolveManager.onRunnerIdle(sessionId)` synchronously. By setting `status = "deferred"` BEFORE the verify call, the re-entrant `onRunnerIdle` sees the right status and re-runs the gate. The re-entrant call sets `status = "running"` and fires the callback before `await verifyRunningState()` returns — that's the *load-bearing contract* this design relies on: Node's EventEmitter runs listeners synchronously, so when `verifyRunningState` calls `this.emit("idle")` (line 1392) it returns to its caller only after the `onRunnerIdle` listener has fully run, status flip and callback dispatch included. The "false" branch above must `return` (not fall through) precisely because the re-entrant fire has already happened by the time `verifyRunningState`'s promise resolves. A unit test should pin this — a custom runner stub that emits `"idle"` synchronously inside `verifyRunningState` and asserts `rebaseAndResolveCb` was called exactly once across the whole `handleTransition`. (c) `SessionRunner` (the in-process variant used by integration tests) does not implement the stranded-running reset — `verifyRunningState()` just returns the local `_isRunning` flag (`session-runner.ts:585-587`) and never emits `"idle"`. The `return` instruction on a verify-false result is unreachable for in-process runners in practice (`runner.running` would have already been false at the prior local-flag check); the path is container-only. (d) Tests using in-process runners can't exercise the re-entrant recovery path; they exercise the simpler "verify confirms running → defer" branch only.
12. Set `status = "running"`, fire `rebaseAndResolveCb(sessionId, baseBranch)` async. **Do not increment `attemptCount` here** — the increment happens in `writeBack` after the wrapper reports whether real work was done. The wrapper's `auto_resolve_started` emit reads `state.attemptCount + 1` as the `attempt` field so the started/result envelopes pair correctly (started.attempt = N matches result.attempt = N for the same attempt; both are 1-indexed). The actual `attemptCount` only increments in writeBack after `didWork: true`.

The retry story: after `writeBack` on a failed attempt records the cooldown, the next polls within the cooldown short-circuit at step 10 and the next poll *after* the cooldown expires falls through to step 12 (assuming the runner is still idle). No edge transition needed — `handleTransition` itself handles retry.

The `onRunnerIdle` hook plays a smaller role with this design: it lets a `"deferred"` state re-evaluate the moment the runner becomes idle (don't wait up to 15s for the next poll). It is no longer load-bearing for cooldown-driven retry.

`onRunnerIdle(sessionId)`:

1. Read `state = states.get(sessionId)`. If status is not `deferred`, return. (Cooldown-driven retry runs through `handleTransition`, not here — see the retry story note.)
2. If `isGlobalEnabled()` is false, return.
3. Read `mergeable = lastKnownMergeable.get(sessionId)`. If not `"conflicting"`, the conflict resolved itself — set `status = "idle"`, return.
4. Otherwise re-run the cap gate (step 9 of `handleTransition`), the cooldown gate (step 10), and the runner gate (step 11). The `verifyRunningState` call is redundant here (the `"idle"` event implies `_isRunning === false` AND queue empty) but the two-stage check ensures the cheap path takes precedence. On pass, set `status = "running"` and fire the callback.

#### Completion handler

`handleTransition`/`onRunnerIdle` fire the callback as `rebaseAndResolveCb(sessionId, baseBranch).then(writeBack(sessionId)).catch(writeBackError(sessionId))`. `writeBack` is the terminal-transition writer; it is the **only** place a `status === "running"` becomes anything else for that attempt, and the **only** place `attemptCount` is incremented:

| Wrapper outcome (`AutoResolveResult`) | Manager writeBack |
|---|---|
| `{ outcome: "success", forcePushed: true, didWork: true }` | `attemptCount++`; `status = "idle"`; clear `lastError`; set `settleUntil` and `nextEligibleAt` and record the pushed head and base (see "Settle window after a successful force-push"); emit `auto_resolve_result { outcome: "success", forcePushed: true, attempt }` |
| `{ outcome: "success", forcePushed: false, didWork: true }` | `attemptCount++`; record `state.lastError = "force_push_failed"` (synthetic label — `tryForcePush` doesn't return a structured signal; see "Lease failure on force push"); if `attemptCount >= MAX_AUTO_RESOLVE_ATTEMPTS` → `status = "exhausted"`, emit `auto_resolve_result { outcome: "exhausted", lastError: "force_push_failed", forcePushed: false, attempt }`; otherwise `status = "idle"`, `nextEligibleAt = now() + AUTO_RESOLVE_COOLDOWN_MS` (same cooldown the error path gets — without this, a sticky lease conflict re-fires every 15s and burns the budget in <1min), emit `auto_resolve_result { outcome: "success", forcePushed: false, attempt }`. The exhausted envelope's `lastError: "force_push_failed"` is what the failure banner renders — without the synthetic label, the banner would render "Last error: undefined." |
| `{ outcome: "error", lastError, didWork: true }` | `attemptCount++`; **always record `state.lastError = lastError`**; if `attemptCount >= MAX_AUTO_RESOLVE_ATTEMPTS` → `status = "exhausted"`, emit `auto_resolve_result { outcome: "exhausted", lastError, attempt }`; otherwise `status = "idle"`, `nextEligibleAt = now() + AUTO_RESOLVE_COOLDOWN_MS`, emit `auto_resolve_result { outcome: "error", lastError, attempt }`. The "exhausted" outcome is *manager-emitted* — the wrapper never returns it. The exhausted envelope MUST carry `lastError` (the failure-banner copy depends on it). |
| `{ outcome: "deferred", lastError?, didWork: false }` | No increment; record `state.lastError = lastError` if present; `status = "deferred"`; emit `auto_resolve_result { outcome: "deferred", lastError?, attempt }`. Used for pre-flight failures (dirty tree, stale rebase, no-auth, 409 TOCTOU, `up_to_date` race). No budget burn. Pre-flight failures that are "couldn't even start" are deferred not errored — the user didn't get their work attempted, so it shouldn't count against them, and the banner won't flash up between retries. |
| Unhandled rejection (the `.catch` path) | Treat as `{ outcome: "error", lastError: getErrorMessage(err), didWork: true }` — defensive: an unexpected crash from the wrapper most likely happened mid-attempt, so we count it. Better to over-count occasionally than to spin forever on a wrapper bug. |

`writeBack` produces two outputs per attempt: (1) the SSE PR-status broadcast via `onChange(sessionId)` — same mechanism the auto-fix manager uses, which causes `attachAutomationState` to re-decorate the next snapshot with the updated `autoResolve` block; (2) the per-attempt WS `auto_resolve_result` envelope via `getRunner(sessionId)?.emitMessage(...)` — the same runner getter the gate uses. Per-attempt `success`/`error`/`deferred` envelopes are all emitted by `writeBack` (not by the wrapper) so that every `auto_resolve_result` emit goes through a single code path and pairs cleanly with the manager-emitted `exhausted` envelope.

If `getRunner(sessionId)` returns undefined at writeBack time (the runner was evicted while the attempt was in flight — rare but possible), drop the WS emit and just write the state. The state still reaches the next viewer because the per-session state rides on the SSE PR-status snapshot — see "SSE-snapshot threading" below.

### SSE-snapshot threading

The failure banner needs to survive viewer reconnects and page reloads (a user who hits exhausted, closes the tab, and comes back later should see the same banner). The WS `auto_resolve_result` emit is fire-and-forget; nothing replays it. So the per-session manager state has to ride on the SSE PR-status snapshot the same way `autoFix` and `autoMerge` state does today:

- **`PrStatusSummary` gains an `autoResolve` field** carrying `{ status, attemptCount, maxAttempts, lastError?, nextEligibleAt? }` (the subset of state the client cares about — internal cache fields like `lastKnownMergeable` don't ship). `maxAttempts` echoes the `MAX_AUTO_RESOLVE_ATTEMPTS` constant so the client renders "attempt 3/3" in the failure banner without hard-coding the constant client-side, matching the `autoFix` block's `maxAttempts: 3` pattern (`github-types.ts:274-279`). Unlike `autoFix` and `autoMerge` (which include an `enabled` flag because they're per-session toggles), `autoResolve` has no `enabled` flag — the setting is a single global boolean read from the client `settings-store.ts` (populated from `/api/bootstrap`'s `GlobalSettings`). The banner component reads the global from the client store and the per-session state from the snapshot; it only renders when both `settings.autoResolveConflicts === true` AND `autoResolve.status === "exhausted"`. The orchestrator-side `attachAutomationState` gate on `isGlobalEnabled()` (described above) belt-and-suspenders this — even if the client somehow rendered without checking the global, the snapshot wouldn't have the `autoResolve` block to render from.
- **`attachAutomationState` in `pr-status-poller.ts`** (the existing helper that decorates summaries with `autoFix` / `autoMerge` state at ~line 395) gets a third branch for `autoResolve`, pulling from `autoConflictResolveManager.get(sessionId)`.
- **Client banner reads from the snapshot first, then layers in any later `auto_resolve_result` envelope deltas.** Same model the auto-fix banner uses today.

This is what makes the dropped-WS-emit case above non-lossy: the runner may be evicted at writeBack time, but the state is still written, and the next snapshot poll attaches it for any future viewer.

#### Attempt accounting

The wrapper's `AutoResolveResult` carries an explicit `didWork: boolean` field so the manager knows whether real work was done (an agent turn was kicked off, or a force-push was attempted). The wrapper itself does NOT touch `attemptCount` — all increment/decrement logic lives in `writeBack`, which keeps the state-machine writes in one place and avoids the ordering race where `up_to_date` and 409 outcomes arrive *after* a wrapper-side increment but before `writeBack` could see them.

Detection rules inside the wrapper. The wrapper returns one of three shapes — `{ outcome: "success", forcePushed, didWork: true }`, `{ outcome: "error", lastError, didWork: true }`, or `{ outcome: "deferred", lastError?, didWork: false }`. There is intentionally no `{ outcome: "error", didWork: false }` shape: pre-flight failures (couldn't even start) are deferred, not errored, so the failure banner doesn't flash up on transient pre-flight conditions like a dirty tree the user is about to clean up. The one exception is a **deterministic git refusal** (see "A refusal git repeats every time" below), which returns `{ outcome: "error", didWork: true }` even though no agent ran.

**Cooldown after deferred outcomes.** Pre-flight failures (dirty tree, stale rebase, no-auth, `up_to_date` race) re-run on every 15s poll while the failing condition holds — each runs `verifyRunningState()` (HTTP roundtrip for container runners), constructs `RebaseDriverDeps`, invokes the wrapper, runs the pre-flight checks. To bound this cost, `writeBack` sets a shorter cooldown on deferred outcomes than on error outcomes: `nextEligibleAt = now() + AUTO_RESOLVE_DEFERRED_COOLDOWN_MS` (default 60s). Subsequent polls within that window short-circuit at step 10 *before* the verify HTTP call or the wrapper invocation — they pay only the cheap state-map lookup. After 60s the cooldown expires; if the deferred condition is still there, we re-check (and re-cooldown). The dirty-tree case stops costing per-15s polls and starts costing per-60s polls.

  Deferred outcomes do NOT count against the attempt cap (didWork: false), so a chronically-deferred session won't exhaust on its own.

  **Every announced attempt gets its terminator.** `fireAttempt` emits `auto_resolve_started` before the wrapper runs, and the client holds the rebase banner (and disables Sync) until an `auto_resolve_result`, `rebase_complete` or `rebase_aborted` arrives. So `writeBack` emits `auto_resolve_result` for every attempt — including a repeat of the same deferral, an attempt whose state was deleted while it ran, and one that finished after the setting was switched off. The only opt-out is `suppressEmit`, where the flow already ended the banner with `rebase_complete`. An earlier `lastEmittedDeferred` dedup suppressed repeats of an identical deferral; every retry after the first then opened the banner and never closed it, and the turn-event buffer replayed that open start on every reconnect (2026-09-30, PR #3040's session).

1. **Pre-flight stage** (before calling `runRebaseFlow`): dirty tree, stale rebase, no GitHub auth (see "No GitHub auth pre-flight" below), resident background work (see "The one deferral that is not transient" below) → `{ outcome: "deferred", lastError: "<reason>", didWork: false }`. Pre-flight is "we couldn't even start"; it's a defer (try again later, maybe the user fixes it), not an error against the per-session budget.
2. **Cheap entry checks** (before triggering an agent turn or a force-push): the wrapper inspects `runRebaseFlow`'s return for `{ status: "up_to_date" }` → `{ outcome: "deferred", didWork: false }`; catches `ServiceError(409)` from the running-guard → `{ outcome: "deferred", didWork: false }`.
3. **Anything after `runRebaseFlow` starts doing real work** (agent turn fires, or force-push happens) → `{ outcome: "success" | "error", didWork: true }`.

The boundary between (2) and (3) is "did `runRebaseResolutionTurn` start an agent turn, or did `tryForcePush` actually push?" Both happen inside `runRebaseFlow`, and we can't intercept them from the wrapper without modifying the driver. The wrapper approximates by treating the only two early-exit returns we know about (`up_to_date`, 409) as `didWork: false` and everything else as `didWork: true`. If `runRebaseFlow` ever gains a new early-exit path, the wrapper would need updating — call out the assumption when extending.

A specific case worth noting: `runRebaseFlow` throws `ServiceError(500, "Too many conflict iterations (>10) — rebase aborted")` after `MAX_REBASE_ITERATIONS` (`services/rebase-driver.ts:146-150`). The throw lands in the wrapper's `.catch` *after* multiple agent spawns — `didWork: true` is correct here, and this counts as one outer attempt against `MAX_AUTO_RESOLVE_ATTEMPTS`. Also: before throwing, `runRebaseFlow` already called `rebaseAbort()` and emitted `rebase_aborted` itself, so the wrapper must NOT call its timeout-teardown `rebase_aborted` emit again on this path. The timeout teardown (which DOES emit `rebase_aborted`) is for the wrapper-owned wall-clock timeout case only.

Another case worth being explicit about: `runRebaseFlow` calls `git.fetch("origin")` as its very first step (`rebase-driver.ts:106`), before any agent turn fires. A network failure here throws into the wrapper's `.catch` and would currently be classified `didWork: true`, burning a budget attempt for zero work. Special-case fetch failures (and any other throws *before* `runRebaseResolutionTurn` first spawns the agent) into `{ outcome: "deferred", lastError: "network", didWork: false }`.

#### A refusal git repeats every time

A free deferral is only safe for a condition that can clear by itself. A git refusal over untracked files — files a checkout would overwrite, or a directory that holds untracked files and must become a file or symlink — comes back identically on every retry, so deferring it retried every 60s for as long as the PR stayed CONFLICTING, fetching and attempting a rebase each time, and logged only once. `isUntrackedFilesRefusal` (`services/git.ts`) classifies those messages, and the wrapper returns `{ outcome: "error", lastError: <git's summary>, didWork: true }` for them. They then take the 5-minute error cooldown, exhaust after `MAX_AUTO_RESOLVE_ATTEMPTS`, and put git's summary on the PR card's failure banner. Everything else that throws before a spawn (a fetch failure, a lock file) stays deferred. `could not detach HEAD` is deliberately not a signal: git appends it to any failed checkout, including index-lock contention, which clears by itself.

#### Commits that only the remote branch has

Neither an automatic attempt nor a manual Sync replaces commits that this session never had. Before the rebase, `replaceableRemoteHead` reads the live remote head and checks that the local branch contains it, now or at an earlier tip in its reflog, or that the base does. The reflog makes the session's own pushed and later rewritten commits replaceable, and also somebody else's commits that the session once pulled. If the check fails, the attempt ends as an `error`, and a Sync ends with a notice and the banner, with a message that asks for a pull, before anything is rebased. The auto-push scheduler uses the same reflog check (`baseRebaseIsSafe`) before it offers the **Update branch** banner. The checked head is also the lease of the later force push, so commits that arrive while the agent resolves are kept too. A remote branch that was moved back to commits the session has replaced, while the local branch already contains the base, and a detached checkout end the attempt in the same way: each repeats until somebody acts.

When the base did not move and the session rewrote commits that it had already pushed (an amend, for example), a manual Sync or **Update branch** publishes the branch after the same check, with the checked head as the lease. It does not do so when the local branch only moved back, because that push would do nothing except delete commits on GitHub. An automatic attempt still reports this state as an error: it cannot tell it from a remote branch that somebody moved back on purpose, and a person must choose which version is right. The user's click is that choice. Each push by the flow also ends the auto-push scheduler's divergence episode (`branchPublished`), so the banner comes back when the session rewrites pushed commits again. An armed auto-push stays armed, because it can carry a newer commit.

ShipIt's own plugin-skill copies were one such refusal, and the flow now clears them itself — see docs/262-plugins, "Git steps across a skills root that changes shape".

#### Reconnect reconcile

The turn-event buffer that a reconnecting viewer is replayed is cleared only at turn end, so any start whose terminator was lost is replayed on every connect. As a safety net, `attachToRunner` (`route-registry.ts`) sends that viewer a `rebase_aborted` (no reason) when the replay contained `auto_resolve_started`, `rebase_started` or `rebase_conflicts` and the runner is neither `running` nor holding `systemTurnInProgress` — every rebase flow holds one or the other from its first step to its `finally`. It is sent to the one viewer and changes no server state.

#### The one deferral that is not transient (nikzlabs/shipit#2751)

Everything above assumes a deferral is short-lived, which is why every 409 shares the 60s cooldown. One is not. `dispatchOnRunner` refuses a **system** turn while the resident agent holds background work (`residentBackgroundWork`, `session-runner.ts`) because starting one would replace the process running it — and that work is an agent's own `npm test` or brokered consult, routinely tens of minutes. Session `81d84b61` retried the resolution 55 times in 68 minutes against a `until … sleep 30` poll loop, each cycle fetching, rebasing and aborting under the live agent and writing the same warning into the chat.

Three pieces, none of which relaxes the boundary for the transient 409s (`runner.running`, `systemTurnInProgress`):

- **A pre-flight, not a discovered refusal.** `runAutoResolveAttempt` reads `residentBackgroundWork(runner)` alongside the dirty-tree and no-auth checks, so a blocked cycle touches no git at all. The `.catch` re-reads the same predicate, so work that starts inside the pre-flight window is classified identically rather than falling back to the transient 409.
- **`AUTO_RESOLVE_BACKGROUND_WORK_COOLDOWN_MS` (15 min) instead of the 60s deferred cooldown**, selected in `writeBack` on `lastError === AUTO_RESOLVE_DEFER_BACKGROUND_WORK`. It stays a *defer*: spending an attempt would exhaust the budget and raise the "Auto-resolve couldn't finish" banner for a session where nothing failed, which is exactly what "couldn't even start ⇒ no budget burn" exists to prevent.
- **The cooldown is a rate bound, not the recovery path.** `AutoConflictResolveManager.onRunnerIdle` clears `nextEligibleAt` when the runner is idle *and* the background work is gone, so the real recovery — the agent's turn ending — still fires the retry immediately. Work that clears mid-turn emits no idle event (the `background_work` subscriber in `runner-registry-factory.ts` does not reach this manager) and waits out the cooldown; auto-resolve is opportunistic, so that delay is acceptable.

  **The release is keyed on the cooldown, not on the reason.** `state.lastError` is *sticky* — `writeBack` overwrites it only when the new outcome carries one — so a later reasonless deferral (the `up_to_date` race) keeps `agent_background_work` while writing a fresh 60s cooldown, and a reason-keyed release then dropped a cooldown that deferral had just set. `backgroundWorkCooldown` therefore stores the `nextEligibleAt` value the background-work deferral wrote, and `onRunnerIdle` releases only while `state.nextEligibleAt` is still that same value. `writeBack` drops the entry on entry and re-writes it only on the persistent branch, so set and release share one predicate and one write site.

The notice at the abort path is de-duplicated per runner on the automatic path only (`persistAbortNotice`): repeats of an identical warning are noise, while a manual "Update branch" click is one deliberate request and always gets its own answer. Any flow ending some other way re-arms it, so a later recurrence is still reported.

The "agent was spawned" boundary is not directly observable from inside `runAutoResolveAttempt` — `runRebaseFlow` only signals via its return/throw, and the spawn happens deep inside `runRebaseResolutionTurn`. To make the boundary observable, extend `RebaseDriverDeps` with an optional `onAgentSpawned?: () => void` callback that `runRebaseResolutionTurn` fires immediately after `runner.setAgent(agent)` (`rebase-driver.ts:252`). The wrapper captures a local `didSpawn` flag, sets it in the callback, and in `.catch` checks `didSpawn` to decide between `didWork: false` (no spawn yet — fetch/ancestry/early-throw path) and `didWork: true` (spawn happened — real work was done). The cooldown-after-deferred behavior will dampen the network-failure loop in the same way it dampens the dirty-tree loop.

### No GitHub auth pre-flight

Doc 094's user-driven path treats "no GitHub auth" as a non-error: `tryForcePush` returns `false`, the local branch stays rebased, and the next manual push uses `--force-with-lease`. We deliberately diverge from that on the auto-path. If the auto-resolver runs without auth, the agent does real work, the rebase succeeds locally, the force-push silently no-ops — but the PR on GitHub still shows CONFLICTING. The next 15s poll sees the same CONFLICTING state, fires another auto-resolve, agent spends more tokens, still no remote effect. The MAX cap eventually stops the loop, but by then we've burned three back-to-back agent turns with no observable progress.

The auto-path is opportunistic, not intent-driven (unlike the user-clicked rebase), so the right response is to gate the *attempt* on auth being present. Wrapper pre-flight: if `!githubAuthManager.authenticated`, return `{ outcome: "deferred", lastError: "no_github_auth", didWork: false }`. The PR card already prompts for auth elsewhere; the auto-resolve quietly waits.

The `deferred` state is the key idle-gate primitive. We don't queue, schedule, or set timers — we record "we wanted to fire but the agent was busy" and rely on two re-evaluation triggers: the next poll *that sees an edge transition* (rare — usually the conflict is sticky) and the `onRunnerIdle` hook (the normal case). Attempts count only when we actually attempt; a long-running turn doesn't burn the budget.

### Wiring the idle hook

The runner already emits an `"idle"` event from `onAgentFinished()` (see `session-runner.ts`, where `_isRunning === false` AND the message queue is empty is the emit predicate — exactly what this feature wants). `SessionRunnerRegistry` already exposes an `onRunnerIdle` injection hook that subscribes the supplied callback to every new runner's `"idle"` event; `runner-registry-factory.ts` already wires `enforceIdleContainerLimit` through it. Add a second subscriber (auto-conflict-resolve) at the same site rather than threading the call through every post-turn site.

Why this beats hooking `post-turn.ts` or `agent-execution.ts`'s `agent.on("done")`:

- The turn-completion code paths are plural: `agent-execution.ts` (WS user turn), `dispatched-turn.ts` (system-dispatched turn, e.g. CI auto-fix), and `rebase-driver.ts`'s own `agent.on("done")` (the auto-resolve's own resolution turn). Hooking at the runner level reaches all three with one subscription.
- `post-turn.ts` doesn't actually contain the turn-completion site — it only exports `postTurnCommit`, which is *called from* `agent-execution.ts` inside the `agent_result` handler. Wiring there would miss the rebase-driver and dispatched-turn paths.
- The runner's `"idle"` predicate (`!_isRunning && _messageQueue.length === 0`) is the correct one. Hooking on `"done"` alone would fire while another queued message is still about to drain, triggering an auto-resolve in front of a queued user turn.

### Runner availability

`PrStatusPoller` tracks any session with an open PR. There is no requirement that the session has a live container or runner — sessions get evicted by the idle enforcer, archived, or simply never activated since the last orchestrator restart. The poller talking to a session it can't drive is normal.

For auto-resolve, "no runner" is treated as identical to "agent running": go to `deferred`. We do **not** wake the container just to run an auto-resolve. Rationale:

- Spinning up a container costs Docker resources and counts against the idle cap. Auto-resolve is a background nicety, not worth burning a container slot for.
- The user's normal interaction path activates the runner. The auto-resolve fires from one of two triggers afterward: (a) the user sends a message and finishes a turn, which triggers `runner.onAgentFinished()` → `"idle"` event → `onRunnerIdle` → re-evaluates and fires (the common case); or (b) GitHub's mergeable state genuinely flips off and back on (e.g., the user pushed a fix that made things mergeable, then a base-branch advance reintroduced conflicts), which `handleTransition` catches as a new edge.
- A freshly-activated runner that hasn't taken a turn yet won't emit `"idle"` on its own (the event only fires from `onAgentFinished`), so a session the user just re-opened *without* sending a message will not auto-resolve until the next genuine mergeable edge. This is acceptable: the user is already in front of the PR card and can click the Retry button, send a message, or initiate a manual rebase. Auto-resolve is an opportunistic background path, not a guaranteed eventual-consistency guarantee.
- Restricting to "runner already up" means auto-resolve only ever fires for sessions the user (or another foreground action) recently touched — exactly the population most likely to be looking at the PR.

This is documented in the `getRunner` injection contract above. The poller injects `(id) => this.runnerRegistry?.get(id)`, which returns `undefined` for sessions without a live runner. Note that `PrStatusPoller.runnerRegistry` is declared optional (`pr-status-poller.ts:101`) — degraded test setups can construct the poller without it. The auto-resolve feature requires the registry: instantiate the manager only when `runnerRegistry` is present in the poller constructor, and skip wiring `handleTransition` / `onRunnerIdle` when absent (the feature simply doesn't activate). Document this in `AutoConflictResolveManager`'s wiring section so test-author surprises are caught.

### The rebase + resolve callback

**Reuse `runRebaseFlow` from `src/server/orchestrator/services/rebase-driver.ts:81` end-to-end.** That function already implements every step described in doc 094: fetch → rebase → if conflicts, prompt the agent → stage → `rebaseContinue()` → loop → force push. It also already sets `runner.running = true/false` around the agent invocation (`rebase-driver.ts:230, 260, 273`) and throws `ServiceError(409)` if `runner.running` is already true at entry (`rebase-driver.ts:87-89`). We do not write a parallel implementation.

What we add is a thin wrapper, `runAutoResolveAttempt`, alongside `runRebaseFlow` in `services/rebase-driver.ts` (same module so it shares helpers):

```typescript
export async function runAutoResolveAttempt(
  deps: RebaseDriverDeps & {
    timeoutMs?: number;
    now?: () => number;
  },
  baseBranch: string,
): Promise<AutoResolveResult>;

export const AUTO_RESOLVE_COOLDOWN_MS = 5 * 60 * 1000;
export const AUTO_RESOLVE_DEFERRED_COOLDOWN_MS = 60 * 1000;
```

Both cooldown constants are exported so `AutoConflictResolveManager` and its unit tests reference one source of truth; unit tests stub `now()` on the manager via an injected getter (mirrors the wrapper's `now`).

Pre-flight gates (run before any real work, so they don't burn budget). All return the `{ outcome: "deferred", lastError, didWork: false }` shape (see "Attempt accounting"):

- **Dirty tree check.** `await git.isClean()` returns false → return `{ outcome: "deferred", lastError: "dirty_tree", didWork: false }`. Defensive; shouldn't happen for an idle session, but we never stash silently on auto-paths. (GitManager's underlying SimpleGit `status()` is private; this wrapper adds a new public `isClean()` helper for the pre-flight — see the Key files table row for `git.ts`.)
- **Stale rebase check.** `await git.isRebaseInProgress()` returns true → call `git.rebaseAbort()` to clean up, then return `{ outcome: "deferred", didWork: false }`. This guards against an orchestrator restart that interrupted a previous auto-resolve mid-flight: when the orchestrator died, the rebase was left active on disk; `runRebaseFlow` would call `git.rebase(baseRef)` which fails when a rebase is already in progress. Aborting and deferring lets the next poll retry from a clean state without burning budget.
- **No GitHub auth.** `!githubAuthManager.authenticated` → return `{ outcome: "deferred", lastError: "no_github_auth", didWork: false }`. See "No GitHub auth pre-flight" above for why the auto-path diverges from the user-path here.

After `runRebaseFlow` returns:

- **`status: "up_to_date"` that ALSO pushed (planning#369).** "Up to date" is a purely LOCAL answer, while GitHub computes `mergeable` from the PUSHED head — the two disagree exactly when the branch holds a commit origin never saw, which is *why* GitHub still says CONFLICTING. `runRebaseFlow` now publishes that commit (`pushIfAheadOfRemote`) and reports it as `{ status: "up_to_date", forcePushed: true }`; the wrapper translates that to `{ outcome: "success", forcePushed: true, didWork: true }`, exactly like a rebase that pushed. It must NOT stay deferred: `writeBack` derives `pushed` from `outcome === "success" && forcePushed`, so a deferral would skip the settle window and leave await-fresh-signal unarmed, and the next poll — still holding the pre-push CONFLICTING verdict — would re-fire against a head that no longer has the conflict. The bullet below covers the case where nothing was pushed.
- **`status: "up_to_date"` with `forcePushed: false` (base is already an ancestor of HEAD, and the remote already has that head).** GitHub said CONFLICTING but our local view disagrees — the poller's cache, the GitHub mergeability recompute, and our local fetch are racing. Translate to `{ outcome: "deferred", didWork: false }`: do not count this as an attempt. Suppress the `auto_resolve_result { outcome: "deferred" }` emit on this specific path — `runRebaseFlow` already emitted `rebase_complete { forcePushed: false }` (`rebase-driver.ts:117`), and sending a contradicting `auto_resolve_result deferred` after a `rebase_complete` flashes "rebase succeeded then deferred" in the UI. The state is still written (deferred + cooldown), so the SSE snapshot picks it up. The cooldown-after-deferred behavior (see "Cooldown after deferred outcomes" below) caps the per-poll cost so this race doesn't infinite-loop on the cheap path.
- **`status: "rebased" | "conflicts_resolved"`.** Translate to `{ outcome: "success", forcePushed }`. The `forcePushed` flag comes straight from the inner result and lets the UI optionally surface "rebased locally but push deferred" without treating it as an error.
- **Lease failure on force push.** `runRebaseFlow` does NOT throw on a lease failure — `tryForcePush` (`rebase-driver.ts:189-218`) catches every push error, emits `git_push_rejected` for non-fast-forward / lease failures or `github_push_result { success: false }` otherwise, and returns `false`. The inner WS events still fire, so the UI shows the push failure inline; the wrapper does not get a structured signal that the *specific* cause was a lease conflict. Two consequences: (a) no `lastError: "lease_failed"` outcome — all `forcePushed: false` cases report as `{ outcome: "success", forcePushed: false }`; (b) the cooldown applies on the next poll's *new* attempt only if there's another transition, so a stuck lease conflict will sit at `outcome: "success", forcePushed: false` until something resets the state. If we later want a structured "lease failed" terminal signal here, we'd need to extend `tryForcePush` to return a discriminated result rather than a boolean.
- **No extra preamble *from the wrapper itself*.** The wrapper does not emit chat messages of its own. However, the *inner* rebase machinery is loud: `runRebaseResolutionTurn` unconditionally emits a `system_user_message` carrying the full conflict-resolution prompt and broadcasts `session_agent_started` with `activity: "Resolving conflicts..."`. The chat will show a system bubble, the sidebar will show the activity label, and only then the agent's compact resolution group appears. The user's first signal that auto-resolve fired is therefore the rebase prompt system message — not silence. This mirrors the user-initiated path exactly and is fine in v1. If users find the auto-path's system message intrusive, the fix is to add an opt-in `suppressActivityLabel` / `suppressSystemMessage` flag to `RebaseDriverDeps` for the auto path; punt for now.

#### Timeout teardown

`runRebaseFlow` spawns a real agent turn via `runRebaseResolutionTurn`, which sets `runner.running = true`, wires `wireAgentListeners`, and sets `runner.setAgent(agent)` (see `rebase-driver.ts:251-281`). A 10-minute wall-clock timeout firing while the agent is mid-turn must clean up every piece of that state — `git.rebaseAbort()` alone is not enough. The timeout handler owes:

1. `agent.kill()` on the in-flight agent process (otherwise the process keeps streaming events into a now-detached listener set).
2. `runner.setAgent(null)` so the next turn doesn't pick up the dead agent reference.
3. `runner.running = false` (the listener's normal `agent_result` reset never runs because we killed before completion).
4. `runner.onAgentFinished()` so the runner emits `"idle"` and any deferred subscribers re-evaluate.
5. `git.rebaseAbort()` (best-effort — may already be aborted; swallow).
6. `runner.emitMessage({ type: "rebase_aborted" })` so the UI clears the rebase banner doc 094 raised.

Without (1)–(4) the session is left with `running = true` and a zombie agent reference, blocking every subsequent user turn until the orchestrator restarts. Without (6) the chat shows a stuck "Resolving conflicts..." activity. The wrapper must perform these in order before resolving with `{ outcome: "error", lastError: "timeout", didWork: true }`.

**Ordering caveat — writeBack vs. the `"idle"` event.** Step 4 (`runner.onAgentFinished()`) emits the runner's `"idle"` event, which routes to `autoConflictResolveManager.onRunnerIdle(sessionId)`. At that instant the manager's `state.status` is still `"running"` because the wrapper's promise hasn't resolved yet, so `onRunnerIdle` step 1 returns early (it requires `status === "deferred"`) — a no-op for this event, which is what we want. The wrapper then resolves and `writeBack` flips status to `idle` (or `exhausted`) with a fresh `nextEligibleAt`. Cooldown-driven retry runs through `handleTransition` step 10 on a later poll, NOT through `onRunnerIdle`, so the in-flight ordering doesn't matter for retry correctness.

**Inter-iteration `"idle"` events.** Even in the *normal* (non-timeout) completion path, `runRebaseResolutionTurn`'s `agent.on("done")` handler already calls `runner.onAgentFinished()`, which emits `"idle"` while the outer `runRebaseFlow` is still mid-flow (it may still need to run another conflict iteration, then `tryForcePush`). That `"idle"` event routes to `onRunnerIdle` with `state.status === "running"`, so step 1 returns early — a no-op, which is correct. The implication: for a multi-iteration rebase, the runner emits `"idle"` BETWEEN iterations while the manager still considers the attempt running. `"idle"` is not a single "the auto-resolve attempt has settled" signal — it's "the runner is currently between agent turns" — and the manager's `status === "running"` gate is what disambiguates.

**User message queued during the resolve turn.** The `"idle"` predicate is `!_isRunning && _messageQueue.length === 0` (`session-runner.ts`). If a user types a message while the auto-resolve's agent turn is mid-flight, the message lands in the runner's queue; when the resolve turn finishes, `onAgentFinished()` sees the queue is non-empty and does NOT emit `"idle"`. The drain must happen after the full auto-resolve attempt settles, not from `runRebaseResolutionTurn`'s `done` handler: the outer `runRebaseFlow` still has to `stageAll()`, `rebaseContinue()`, possibly run more conflict iterations, and force-push. Draining between the resolution agent exit and `rebaseContinue()` starts a normal user turn while git is still mid-rebase, which can hide the agent response and invite post-turn commit/push races. The production wiring therefore passes a `drainQueueForSession` callback into the auto-resolve wrapper and `runAutoResolveAttempt` calls it only after the race against the timeout has resolved and any rebase abort/complete work has happened. The drain starts the queued turn through `runner.dispatch()` and emits `queue_updated` first so the client clears queued UI before the system-dispatched turn echoes its `system_user_message`.


### Setting: `autoResolveConflicts`

Global user setting, parallels `autoCreatePr` and `liveSteering`:

- **Storage:** `credentialStore.getAutoResolveConflicts() / setAutoResolveConflicts()`. Persisted to the same JSON as the other global settings.
- **API:** Extend `services/settings.ts` `getGlobalSettings` + `saveGlobalSettings` to read/write `autoResolveConflicts`. Global settings ride the `/api/bootstrap` response on read; the mutation endpoint is `PUT /api/settings` in `api-routes-bootstrap.ts:58-77`. Both touchpoints need explicit edits — the route's `Body` type is a closed schema listing each field (`gitIdentity`, `systemPrompt`, `maxIdleContainers`, `agentSystemInstructionsEnabled`, `autoCreatePr`, `liveSteering`), and `saveGlobalSettings` takes each field as a positional parameter. Adding `autoResolveConflicts` requires extending the Body type, adding the positional parameter, and updating the client API call shape to send the new field. There's no shared serializer that picks it up "for free."
- **Default:** `false`. Conflict resolution force-pushes; we don't enable that by default.
- **Wiring into the manager:** The manager reads `credentialStore.getAutoResolveConflicts()` directly inside `handleTransition` and `onRunnerIdle` rather than mirroring the value into per-session state. The setting is a single global boolean with no per-session override (see "Per-session override" in Out of scope), so the per-session `enabled` field would just be a copy of the global with a propagation problem: `saveGlobalSettings` in `services/settings.ts` has no reference to `prStatusPoller` today, and threading one in would mean every settings update fanned out to every tracked session. Reading the global at decision time eliminates that propagation entirely — the moment the user toggles the setting, the next poll (or next idle event) sees the new value. Cost is one extra map lookup per poll per session; negligible.

  The manager constructor takes `() => credentialStore.getAutoResolveConflicts()` as an injected getter so unit tests can stub it without instantiating the credential store. If we later add per-session override, the override flag lives on the per-session state and `enabled` is computed as `override ?? global`.

### Client UI

Single new toggle in the Settings panel, in the same group as `Auto-create PR` and `Live steering`:

```
☐ Auto-resolve conflicts when the base branch moves
   Detects when the PR can no longer merge cleanly. When the agent isn't
   busy, runs a rebase and asks the agent to fix any conflicts. Force-pushes
   the result.
```

No card on the chat side beyond what doc 094 already renders. The user's first visual confirmation that auto-resolve happened is doc 094's existing "Rebasing onto main — N conflicts resolved" message group in the chat history. If the run *failed* — exhausted attempts, timeout, or `lastError` — emit a new lifecycle banner on the PR card:

> **Auto-resolve couldn't finish.** Last error: rebase timed out after 10 minutes. [Retry] [Open conflict files]

The retry button invokes `resetForUserActivity` via the HTTP route (see Implementation order step 9), which clears `attemptCount`, `nextEligibleAt`, `lastError` and sets `status = "idle"` (unless `running`). The retry route also fires `handleTransition` synchronously after the reset so the user doesn't wait up to 15s for the next poll — see step 9 for the latency-mitigation rationale. The "open conflict files" link uses the existing conflict file viewer from doc 094.

**The banner is size-bounded and closable.** `lastError` is unbounded: most values are short labels (`timeout`, `force_push_failed`, `dirty_tree`), but the `outcome: "error"` paths carry `getErrorMessage(err)` from a failed git command, which can be a screenful of stderr. Rendered as a plain inline line, that grew the PR card until it pushed the conversation out of view, with nothing to close it. So the message box in `AutoResolveFailureBanner` (`phases/OpenPhase.tsx`) is capped at `max-h-20` with `overflow-y-auto` — a short error still renders as the single line it always was — and the banner carries a dismiss button beside Retry.

Dismissal hides **one failure, not the feature**, so the dismissed state is **keyed on the failure it dismissed** — not a boolean. Keying it that way re-arms the banner on both transitions that mean "this is a different failure": the status leaving `"exhausted"`, and a fresh exhaustion carrying a different `lastError`. The second half is load-bearing. `"exhausted"` is terminal until user activity resets the manager or the conflict is resolved, so a *connected* viewer always renders a non-exhausted snapshot in between — but a viewer that reconnected across the reset renders `exhausted A → exhausted B` directly, and a status-keyed boolean would keep the new failure hidden. The re-arm is a render-phase state adjustment derived from the state this render already has, not a `useEffect` (the client lint rule restricts effects).

The dismissal is client-local: nothing server-side changes, so a reload shows the banner again while the state is still exhausted. Dismissing also takes the Retry action with it — that is accepted rather than mitigated, because the reset paths that clear `exhausted` (any chat message, the "Update branch" button) are the same ones a user reaching for Retry would take anyway.

### Loop protection beyond the per-session counter

- **No per-repo concurrency cap.** Earlier drafts proposed serializing auto-resolve runs across sessions on the same repo to prevent "force-push thrashing." That risk is illusory: each session has its own feature branch, and `--force-with-lease` targets disjoint refs (`refs/heads/<session-branch>`). Two sessions resolving in parallel cannot stomp on each other's pushes. Per-session caps and the per-attempt agent-runtime ceiling are sufficient.
- **Cooldown after a failed attempt.** 5 minutes before the same session retries. Implemented as the `nextEligibleAt` timestamp on the state, checked at step 10 of `handleTransition` (and the equivalent gate path in `onRunnerIdle`). Cooldown-driven retry runs through `handleTransition` (the next poll after the cooldown expires sees the sticky conflict and re-fires), NOT through `onRunnerIdle`. The cap+cooldown design is what makes the "Retry" button work without needing to clear `lastKnownMergeable`.
- **Reset on user activity.** Reset `attemptCount` to 0, clear `nextEligibleAt`, clear `lastError`, and set `status = "idle"` (unless `running` — see `resetForUserActivity` semantics) when the user sends a chat message to the session — i.e., a turn originating from a WS-typed user input.

  The reset is wired at the **dispatch site** in `src/server/orchestrator/index.ts`, NOT inside `handleSendMessage` / `handleSendReviewMessage` / `handleAnswerQuestion` themselves. The reason: a handler can also be called synthetically, by code that builds its own `send_message` payload, and such a turn must not reset the counter. Wiring at the dispatch site means only the three real user-input WS message types (`send_message`, `send_review_message`, `answer_question`) trigger the reset.

  Do NOT reset on system-dispatched turns. Two such paths exist: CI auto-fix (which uses `runner.dispatch(...)` from `app-lifecycle.ts:610`), and the auto-resolve's own resolution turn (which spawns the agent directly via `runner.setAgent(agent)` in `runRebaseResolutionTurn`, NOT through `runner.dispatch`). Neither flows through the WS dispatch switch, so wiring the reset there naturally excludes both — but be aware that the auto-resolve's resolution turn is structurally different from CI auto-fix and does not share the dispatch path. The criterion is "did this turn originate from a human keystroke in the chat input," not "is the agent active" and not "did it go through `runner.dispatch`."

  The reset is keyed on WS message *type* (the case statement in the dispatch switch), not on `handleSendMessage` *invocation*. If a future caller delivers user input through a different surface (e.g. an HTTP route), that caller must explicitly call `resetForUserActivity` itself — the reset doesn't auto-fire from inside the handler. Today `handleSendReviewMessage` (in `send-message.ts`) is a thin wrapper that directly calls `handleSendMessage`, but it has its own `send_review_message` case in the dispatch switch, so the reset fires once at the dispatch site — no double-fire.

  One additional non-WS path that DOES count as user activity and needs an explicit `resetForUserActivity` call: the user-driven rebase route `POST /api/sessions/:id/git/rebase` (the "Update branch" button from doc 094, in `api-routes-git.ts`). The user clicking that is an explicit intent to resolve conflicts; if the auto-resolve previously exhausted, the click should give it a fresh budget alongside the user-driven attempt. Add the reset call at the top of that route's handler.

  Two adjacent WS message types deliberately do NOT trigger the reset:
  - **`rewind_to_message`** — the user is reverting state, not driving forward. If they rewind past the commit that caused the conflict, the head SHA changes and `handleTransition` step 7 resets `attemptCount` anyway; if they rewind to somewhere else, an auto-resolve retry probably isn't what they want.
  - **`interrupt_agent`** — could be re-engagement or "stop doing this." Ambiguous; do not reset. The user can click Retry on the failure banner if they want a fresh budget.

  "Viewing the failure banner" does not reset the counter — the explicit retry button on the banner is the only other reset path. This is intentional: a passive page load shouldn't quietly re-arm a loop that just exhausted itself.

### Settle window after a successful force-push (stale-verdict re-trigger fix)

**Symptom:** "Sometimes, when merge conflicts are automatically resolved, the agent gets the same conflicts again and again." The agent does correct work and force-pushes the resolution, yet the next poll re-dispatches it on the exact same conflicts — in a loop the 3-attempt cap never stops.

**Root cause — the cap is defeated by our own push.** A successful resolution force-pushes the rebased branch, which *rewrites history and changes the head SHA*. On the next poll two guards that are supposed to bound the loop both release:

1. **Budget reset (step 6).** `headSha !== lastHeadSha` ⇒ `clearBudget()` ⇒ `attemptCount` back to 0. The head-SHA-change reset cannot tell "fresh external code" from "our own resolution push landing."
2. **Arbiter await-fresh-signal.** `actedHeadSha` is the *old* head; the new head differs, so `shouldSuppress` lifts. The arbiter's guard exists to make the *other* automation wait, not to bound our own re-resolves.

The trigger that makes the new head still read `conflicting` is **GitHub mergeability recompute lag**: right after a push, the GraphQL `mergeable` field briefly serves the stale pre-push `conflicting` verdict attached to the *new* head SHA before it flips to `unknown` (which the poller ignores) and then to the recomputed verdict. So the orchestrator re-fires on a verdict that is about to become `mergeable` on its own. The `MAX_AUTO_RESOLVE_ATTEMPTS` cap only ever bounded *consecutive failures on a single head SHA* — never the success → still-conflicting → success cycle, because each force-push minted a new SHA that reset the budget.

**Fix — a per-session settle window armed on a successful force-push.** `writeBack`'s `success + forcePushed` branch sets `state.settleUntil = now + AUTO_RESOLVE_SETTLE_MS` (60s) and pins `nextEligibleAt` to the same instant. Three things then hold the line:

- **Step 6 knows our own push.** `runRebaseFlow` returns the head it pushed and the base commit that head contains, and `writeBack` records the pair (`postPushSettledHeadSha` / `postPushSettledBaseSha`). A change to exactly that head does **not** reset the budget, inside or after the window, so the cap stays meaningful. Any other head is somebody's new work: the budget resets, but inside the window the attempt still waits for its end, because GitHub can attach the old verdict to that head too.
- **The recorded pair stays suppressed after the window.** A branch that contains its base cannot conflict with it, so `conflicting` for that head and base is stale. When the window has passed and GitHub reports another base for the head, the base moved and the next attempt fires. Inside the window another base is not trusted, because it can also be the one from before the push.
- **Step 10 holds the re-fire.** Because `nextEligibleAt` is pinned to `settleUntil`, the cooldown gate suppresses any attempt until the window elapses — long enough for GitHub to recompute and the verdict to settle to `mergeable` (→ classify `resolved` → state dropped, no spin) or to a *genuine* `conflicting` (→ the next attempt fires normally and the cap holds).

The window is **armed only by our own force-push**, not by every SHA change. An *errored* or *deferred* attempt does not push, so it does not arm `settleUntil`, and a genuinely new external head (someone else pushed) still resets the budget as before — that is real new work, not a spin. `clearBudget` and `resetForUserActivity` both clear `settleUntil`, so the explicit Retry button / a user chat message bypass the window.

**Where it lives.** The mechanism (the `settleUntil` field, the step-6 guard, clearing it in `clearBudget`) is in the shared `AutoRemediationManager` base, so it is inert for any automation that never sets it (auto-fix-CI does not). The conflict manager opts in by setting `settleUntil` in `writeBack`. Constant: `AUTO_RESOLVE_SETTLE_MS` in `auto-conflict-resolve-manager.ts`. Unit coverage: the `settle:` tests in `auto-conflict-resolve-manager.test.ts`.

> Alternative considered: gate on actually observing GitHub recompute (a `mergeable: "unknown"` transition for the new head) rather than a fixed timer. Rejected as the primary mechanism — the poll can miss the brief `unknown` window entirely, so it is not a reliable edge to wait for, whereas a short time-based window degrades gracefully (worst case: a genuine post-resolve conflict is delayed by ≤60s).

**The commit an attempt started from.** After a push the arbiter suppresses that commit until a poll reports another head (await-fresh-signal). Every polled head counts, whatever its verdict and also while the attempt still runs (`observeHead`), so a branch restored to that commit later is eligible for another attempt. The user's Retry lifts the suppression itself.

### WS messages

Two new server → client message types:

```typescript
interface WsAutoResolveStarted {
  type: "auto_resolve_started";
  sessionId: string;
  baseBranch: string;
  attempt: number;
}

interface WsAutoResolveResult {
  type: "auto_resolve_result";
  sessionId: string;
  outcome: "success" | "exhausted" | "deferred" | "error";
  attempt: number;
  forcePushed?: boolean;
  lastError?: string;
}
```

The existing `rebase_started` / `rebase_conflicts` / `rebase_complete` / `rebase_aborted` events from doc 094 fire as a side effect of the underlying rebase service — we don't duplicate them. These two new envelopes carry information that doesn't fit on the inner rebase events: `attempt` (only meaningful in the retry-loop context), and the `exhausted` / `deferred` outcomes (which exist only in the auto path — a user-initiated rebase has no attempt counter).

**Considered and rejected alternative:** adding a `source: "user" | "auto"` discriminator to the existing `WsRebase*` envelopes and not introducing new types. That would minimize message-type surface but smear two distinct lifecycles across the same channel: the auto path has an outer attempt loop that wraps multiple inner rebase passes, and consumers (the PR-card sub-banner, the chat group, integration tests) need to distinguish "an auto attempt began" from "the rebase machinery emitted an event mid-attempt." Keeping the outer/inner separation in the type system is worth one extra message pair.

## Edge cases

- **PR was just merged.** A `current.mergeable === "conflicting"` + `current.prState === "merged"` race cannot reach `handleTransition`: the poller's GraphQL query filters to `states: [OPEN]`, and merged sessions short-circuit at `pr-status-poller.ts:533` (via the `mergedSessions` set) before `handleTransition` is called. No gate needed in the manager.
- **Session has no PR yet.** `mergeable` is undefined; trivially no transition.
- **Base branch isn't `main`.** Use `summary.baseBranch` from `PrStatusSummary` (`github-types.ts:249`), not a hardcoded `"main"`. `runRebaseFlow` already takes the base branch as a parameter.
- **PR is closed (not merged).** Same reachability story as the merged case — the GraphQL query filters to `states: [OPEN]`, so a `prState === "closed"` summary can't reach `handleTransition` via the normal poll. Closed-without-merge PRs are detected by `verifyMissingPr` (the REST verify) and added to `mergedSessions`, which short-circuits the next poll. The cleanup that needs to happen alongside that detection: call `autoConflictResolveManager.delete(sessionId)` from `verifyMissingPr`'s terminal-state branch (alongside `mergedSessions.add(sessionId)` at `pr-status-poller.ts:699`), so the manager's per-session state doesn't leak when a PR is closed or merged without an explicit `untrackSession`. Without this, the state is dormant-but-harmless (subsequent polls short-circuit before reaching the manager) but the map grows unbounded over the orchestrator's lifetime.

  `verifyMissingPr` also has a "stuck-merged recovery" branch (`pr-status-poller.ts:666-673`) that clears `mergedSessions` when an open PR is rediscovered after being wrongly promoted to merged. With the delete-on-merge wiring above, the per-session manager state was already discarded when the false-merge happened; after recovery the next conflict transition reinitializes from first-seen, which is intentional (no stale attempt-count or cooldown carries over). This is fine; just confirming the cleanup order is intentional rather than accidental.
- **Conflicts in `package-lock.json` only.** The agent's resolution prompt from doc 094 covers this — it just edits the file. No special-casing here. If we later want a lockfile fast-path (regenerate instead of resolving textually), it lives in doc 094, not here.
- **The auto-commit on session boot creates the conflict.** Possible but rare. The same loop applies; the agent will resolve its own auto-commit's conflict if the base diverged in the same region. The attempt counter caps the damage.
- **Force-push race with a parallel manual rebase.** `--force-with-lease` handles this (doc 094 already specifies it). On lease rejection, `tryForcePush` emits `git_push_rejected` and returns false; the wrapper sees `forcePushed: false` on an otherwise-successful rebase and reports `{ outcome: "success", forcePushed: false, didWork: true }`. The local branch is rebased but the push is held back. The user can either retry from the PR card (which goes through the user-driven rebase route) or push manually. Note: this differs from the no-auth case — there we pre-flight-skip the attempt entirely; here the agent did real work resolving conflicts and we just couldn't deliver the result, so the attempt counts.
- **Setting toggled off mid-run.** Currently-running attempts complete (we don't abort mid-rebase — interrupting a rebase mid-flight is worse than letting it finish). New attempts won't start. Because the manager reads `isGlobalEnabled()` at decision time rather than mirroring it into state, there is no per-session disable signal to thread or to clean up — the in-flight wrapper's `.then(writeBack)` runs to completion regardless of what `handleTransition` would do; `writeBack` writes the terminal status (idle / exhausted / error) as if the setting hadn't changed. The next `handleTransition` poll sees `isGlobalEnabled() === false` at step 4 and early-returns before reaching the state-machine logic, so no new attempt starts.

  However: writeBack also emits the `auto_resolve_result` envelope, so a user who toggled the setting off mid-run will still see the per-attempt envelope land — and if the attempt happened to hit `exhausted`, the failure banner appears on the PR card *after* they disabled the feature, which is confusing. To avoid this, `writeBack` checks `isGlobalEnabled()` at the start and SUPPRESSES the WS emit when false (but still writes the state). The state write matters because if the user re-enables the setting before the cooldown expires, the next poll should see the post-attempt state, not a stale one. Importantly, the *SSE snapshot* is also gated: `attachAutomationState` omits the `autoResolve` block when `isGlobalEnabled() === false`, so a disabled user does not see a lingering banner from the SSE snapshot either. Both channels are gated together — without the SSE-side gate, the WS suppression would be only half a fix (the banner would still appear via the snapshot on next reload).

- **Setting toggled off, then back on.** SSE `pr_status` broadcasts only fire on `prStatusEqual` mismatches (poll-detected summary changes). Toggling the setting off → on is not a poll event, so a session whose state has been gated out of the snapshot would not re-appear until the next genuine status change — which for a sticky-conflict session could be tens of minutes. To fix this, `saveGlobalSettings` (in `services/settings.ts`) detects when `autoResolveConflicts` flips from false → true and triggers a snapshot-broadcast pass: walk every session tracked by `prStatusPoller`, force-emit the current `pr_status` SSE so each session's snapshot is re-decorated with the now-ungated `autoResolve` block. The implementation just needs `prStatusPoller.broadcastAllSnapshots()` (a new public method) called from inside the settings-save handler. Sessions with no `autoResolve` state (no conflict ever seen) get an unchanged snapshot, which is harmless. (This is structurally simpler than `AutoFixManager.setEnabled` at `auto-fix-manager.ts:52-66`, which eagerly flips `status` to `idle` on disable-while-running — that pattern would race with our `writeBack`, since two writers would be competing for the same `state.status`. Letting `writeBack` win unconditionally avoids the race.)

- **Setting toggled off then back on (cooldown / exhaustion preserved).** Per-session state — including `attemptCount`, `nextEligibleAt`, `status === "exhausted"`, `lastError` — is preserved across toggle off → toggle on cycles. There is no manager-level hook on the setting change. This is intentional: toggling shouldn't be a cooldown bypass. If the user wants to clear an exhausted state or skip a cooldown after the auto-resolve hit its limit, the existing escape hatches are: (a) send a chat message to the session (`resetForUserActivity` resets everything), or (b) click the explicit "Retry" button on the failure banner (calls a route that resets the per-session state). Toggle-off-then-on is not on that list and shouldn't be.
- **Multiple browser tabs.** The manager lives on the orchestrator; per-WS-connection state is not involved. Tabs receive the same WS events from the runner's broadcast (per CLAUDE.md's "WebSocket lifecycle MUST NOT affect server behavior").
- **Orchestrator restart mid-attempt.** Manager state is in-memory only — on restart, every session resets to `{ attemptCount: 0, status: "idle" }`. The next poll's `handleTransition` will see CONFLICTING and re-fire from a clean slate, which is the right behavior. The git checkout may be left mid-rebase if the previous attempt was interrupted; the wrapper's `git.isRebaseInProgress()` pre-flight catches this and calls `rebaseAbort()` before retrying, so the restart-then-retry path lands cleanly. There is intentionally no state persistence — auto-resolve is a best-effort background path, not a durable workflow that needs to survive restart.
- **`verifyRunningState` lifecycle subtlety.** The container runner's `verifyRunningState()` itself emits the runner's `"idle"` event when it detects a stranded `running=true` and resets it (`container-session-runner.ts`). That means our `onRunnerIdle` subscriber can fire from two distinct origin points: the normal `onAgentFinished` post-turn path, AND a `verifyRunningState`-driven zombie reset. Both must produce the same downstream behavior — and they do: `onRunnerIdle` step 4 re-runs the same gate, which uses `verifyRunningState` again and now sees `running=false`, then fires the callback. The assumption that `"idle"` is a single semantic signal regardless of which path emitted it is load-bearing; if a future change ever introduces a third emit path with different semantics (e.g. an "idle" event that doesn't actually mean the queue is empty), this subscriber would need to disambiguate.

## Implementation order

1. **`AutoConflictResolveManager`** (`auto-conflict-resolve-manager.ts`) — pure bookkeeping, unit-test in isolation. Takes `isGlobalEnabled` and `getRunner` as injected getters.
2. **`runAutoResolveAttempt` wrapper** in `services/rebase-driver.ts` — sits next to `runRebaseFlow`, takes the full `RebaseDriverDeps` plus `timeoutMs` and `now`, and adds the wall-clock timeout (default 10 min) with the full runner-state teardown described in "Timeout teardown", the 409→`deferred` translation (with `didWork: false`), the pre-flight gates (dirty-tree via the new `git.isClean()` helper; stale-rebase via `git.isRebaseInProgress()` → abort+defer; **no-auth via `!githubAuthManager.authenticated` → defer**), and the `auto_resolve_started` / `auto_resolve_result` envelope via `runner.emitMessage`. The no-auth pre-flight is deliberately stricter than doc 094's user-driven path — see "No GitHub auth pre-flight" — because the auto-path will otherwise burn the agent-turn budget producing local rebases the remote never sees.
3. **Wire into `PrStatusPoller`** — instantiate the manager in the poller's constructor with `() => credentialStore.getAutoResolveConflicts()` as the global-enabled getter and `(id) => this.runnerRegistry?.get(id)` as the runner getter. Call `handleTransition` after the existing `autoFix.handleTransition`. Skip wiring when `runnerRegistry` is absent (the optional dep — the feature simply doesn't activate in test setups that omit it). Expose the manager as a public field on the poller so `app-lifecycle.ts` can pass `() => prStatusPoller.autoConflictResolveManager` as the `getAutoConflictResolveManager` lazy-getter into `runner-registry-factory.ts` (step 4). This mirrors the existing `prStatusPoller` lazy-resolution pattern used for `getPrStatusPoller`.
4. **Wire the runner-idle hook** — in `runner-registry-factory.ts`, extend the existing `onRunnerIdle: () => enforceIdleContainerLimit()` closure to compose a second call: `onRunnerIdle: (sessionId) => { enforceIdleContainerLimit(); getAutoConflictResolveManager?.()?.onRunnerIdle(sessionId); }`. The registry accepts a single callback (not a subscriber list), so composition has to happen in the closure body. The registry's `_onRunnerIdle` field is already typed `(sessionId: string) => void` (`session-runner.ts:633, 651`); the existing zero-arg closure just ignored its argument and satisfied the wider type, so the only change here is in the closure body — no registry-side type change. Surface-area edit required: `RunnerRegistryDeps` gains a new optional `getAutoConflictResolveManager?: () => AutoConflictResolveManager | undefined` field next to the existing `getPrStatusPoller` lazy-getter, and `index.ts` passes it. The codebase already uses the same lazy pattern for the poller itself (a `prStatusPollerRef` declared at `index.ts:~291`, populated after `createPrStatusPoller` returns, exposed as `getPrStatusPoller: () => prStatusPollerRef.ref ?? undefined`); the new `getAutoConflictResolveManager` chains off the same ref (`() => prStatusPollerRef.ref?.autoConflictResolveManager`) rather than adding a parallel ref. This is the single subscription point that covers all three turn-completion code paths (WS user, system-dispatched, rebase-driver's own turn) — no edits to `post-turn.ts` or `agent-execution.ts` needed. Verify the exact `onRunnerIdle` site before editing — line numbers drift; grep for the symbol.
5. **Wire the user-activity reset** — in the WS dispatch switch in `src/server/orchestrator/index.ts`, call `prStatusPoller?.autoConflictResolveManager?.resetForUserActivity(sessionId)` inside the three case statements for `send_message`, `send_review_message`, and `answer_question` BEFORE delegating to the handler. Access via `prStatusPoller.autoConflictResolveManager` (a public field on the poller — see step 3) rather than threading the manager through `AppCtx`. Both optional-chains are needed: `prStatusPoller` is itself injectable via `deps.prStatusPoller` in `app-lifecycle.ts:595` (some test setups omit it), and the inner `autoConflictResolveManager` is only present when the poller had a `runnerRegistry` at construction time. Wiring at the dispatch site (rather than inside the handlers) avoids resetting when `handleSendMessage` is invoked synthetically. Do NOT add this to system-dispatched paths (see "Reset on user activity" for the precise classification).
6. **Construct the `RebaseAndResolveCb`** in `app-lifecycle.ts` alongside the existing `fetchAndFixCb` construction (~line 601). Signature: `(sessionId, baseBranch) => Promise<AutoResolveResult>`. The closure looks up the per-session runner via `runnerRegistry.get(sessionId)`, constructs `RebaseDriverDeps` per call (using captured shared managers + per-session runner/git), and invokes `runAutoResolveAttempt`. Inject the callback into the manager via `setRebaseAndResolveCb`. Mirrors how `fetchAndFixCb` resolves its runner per-call.
7. **Global setting** — extend `credentialStore` with `getAutoResolveConflicts()` / `setAutoResolveConflicts()` (mirrors the `getAutoCreatePr` / `setAutoCreatePr` pair at `credential-store.ts:342-349`; both use `?? false` on read so the boolean is never `undefined` to consumers — `isGlobalEnabled()` doesn't need to handle three states); add an optional `autoResolveConflicts?: boolean` field to the `CredentialData` JSON shape. Extend `services/settings.ts` `getGlobalSettings` / `saveGlobalSettings` to read/write `autoResolveConflicts`; **add `autoResolveConflicts: boolean` to the `GlobalSettings` type in `services/types.ts`** (the source-of-truth type the serializer returns); **refactor `saveGlobalSettings` from 11 positional parameters to an options object** as part of this PR (see Key files row for `api-routes-bootstrap.ts`); extend the `PUT /api/settings` route's `Body` type and its `saveGlobalSettings` call in `api-routes-bootstrap.ts:58-77`; extend the client API call shape and `settings-store.ts` for the boolean. **No fan-out into the poller** — the manager reads the global at decision time. **Client-side fan-out:** there is no SSE broadcast for settings changes (same as `autoCreatePr` and `liveSteering` today); the new field reaches other tabs only on the next `/api/bootstrap` load or `PUT /api/settings` round-trip from that tab. Accept this — matching the existing pattern is more important than adding a one-off broadcast.
8. **Settings UI** — single checkbox in the existing Settings panel.
9. **Failure banner on PR card** — render the banner ONLY for `outcome: "exhausted"` (not per-attempt `"error"`). Mid-loop errors are transient and arrive between retries; the user has nothing useful to do with them, and flashing the banner up and down on every retry is noise. Only the terminal `"exhausted"` outcome is actionable — the manager has stopped retrying, the conflict still stands, the user has to intervene. Render `lastError` from the exhausted envelope in the banner copy. The Retry button hits a new `POST /api/sessions/:id/auto-resolve/retry` HTTP route in `api-routes-git.ts` (the natural neighbor of the existing `POST /api/sessions/:id/git/rebase` user-driven rebase route, which this retry mirrors). The route does two things synchronously: (1) call `autoConflictResolveManager.resetForUserActivity(sessionId)` — clears `attemptCount`, `nextEligibleAt`, `lastError`; sets `status = "idle"` unless `running`; (2) immediately fire `handleTransition` with the latest cached `mergeable` value (looked up from `lastKnownMergeable`), so the next attempt starts within the request rather than waiting up to 15s for the next poll. Without (2), the user clicks Retry and stares at a stale banner for a poll interval. If `status === "running"` at the time, the route returns 409 with `{ error: "auto-resolve already in flight" }` and the client banner ignores the click. The cap+cooldown design (not the edge-detection design) is what gates retries — after the immediate `handleTransition` call: step 9 sees `attemptCount = 0`, step 10 sees no cooldown, step 11 passes (runner idle), step 12 fires.
10. **Tests** — see below.

## Key files

| File | Change |
|---|---|
| `src/server/orchestrator/auto-conflict-resolve-manager.ts` | New manager (shape parallels `auto-fix-manager.ts`, but reads global setting at decision time rather than mirroring it into per-session state) |
| `src/server/orchestrator/pr-status-poller.ts` | Instantiate manager in constructor and expose as public field `autoConflictResolveManager`; call `handleTransition` after `autoFix.handleTransition`; call manager's `delete(sessionId)` from both `untrackSession` AND `verifyMissingPr`'s terminal-state branch (where `mergedSessions.add(sessionId)` happens), so per-session state doesn't leak when a PR merges or closes without an explicit untrack |
| `src/server/orchestrator/services/rebase-driver.ts` | New `runAutoResolveAttempt(deps, baseBranch)` wrapper around the existing `runRebaseFlow` (configurable timeout with full runner-state teardown, 409→deferred translation with `didWork: false`, dirty-tree / stale-rebase / no-auth pre-flights, `auto_resolve_*` envelope) |
| `src/server/shared/git.ts` | New public helper `GitManager.isClean()` (or `isDirty()`) — wraps `this.git.status()` and returns the boolean. SimpleGit's `status()` is itself public; what's private is `GitManager.git` (the SimpleGit field), so external callers can't reach it. The new helper exposes a public surface for the dirty-tree pre-flight. |
| `src/server/orchestrator/runner-registry-factory.ts` | Extend the existing `onRunnerIdle` callback (~line 186) to also call `autoConflictResolveManager.onRunnerIdle(sessionId)` |
| `src/server/orchestrator/app-lifecycle.ts` | Construct pre-bound `RebaseAndResolveCb` alongside the existing `fetchAndFixCb` (~line 601); inject into manager |
| `src/server/orchestrator/credential-store.ts` | `getAutoResolveConflicts()` / `setAutoResolveConflicts()` |
| `src/server/orchestrator/services/settings.ts` | Read/write `autoResolveConflicts` in `getGlobalSettings` / `saveGlobalSettings` (no fan-out into poller — manager reads global at decision time) |
| `src/server/orchestrator/api-routes-bootstrap.ts` | Extend `PUT /api/settings` `Body` type and `saveGlobalSettings` call with `autoResolveConflicts`. **Required as part of this PR:** refactor `saveGlobalSettings` from its 11-positional-parameter signature to an options object. Adding `autoResolveConflicts` as the 12th positional is a smell the next reader will trip on — and the next setting added after this one will face the same friction. The refactor touches `services/settings.ts` (signature change) and `api-routes-bootstrap.ts` (call site). |
| `src/server/orchestrator/api-routes-git.ts` | New `POST /api/sessions/:id/auto-resolve/retry` route (neighbor of the existing user-driven rebase route); also call `autoConflictResolveManager.resetForUserActivity(sessionId)` at the top of the existing `POST /api/sessions/:id/git/rebase` route since a user-driven rebase counts as user activity |
| `src/server/orchestrator/services/types.ts` | Add `autoResolveConflicts: boolean` to settings type |
| `src/server/shared/types/github-types.ts` | Add `autoResolve?: { status, attemptCount, lastError?, nextEligibleAt? }` to `PrStatusSummary` so the SSE snapshot carries the manager state |
| `src/server/orchestrator/pr-status-poller.ts` (already in table) | Extend `attachAutomationState` (~line 395) to populate the new `autoResolve` block from `autoConflictResolveManager.get(sessionId)` |
| `src/server/orchestrator/index.ts` | Call `autoConflictResolveManager.resetForUserActivity(sessionId)` in the WS dispatch switch's `send_message` / `send_review_message` / `answer_question` cases (NOT inside the handlers themselves; NOT from `runner.dispatch` paths) |
| `src/server/shared/types/ws-server-messages.ts` | `WsAutoResolveStarted`, `WsAutoResolveResult` |
| `src/client/stores/settings-store.ts` | `autoResolveConflicts` + setter |
| `src/client/components/SettingsPanel.tsx` | New toggle row |
| `src/client/components/PrLifecycleCard.tsx` | Failure sub-banner with retry |
| `src/server/orchestrator/auto-conflict-resolve-manager.test.ts` | Unit tests for the state machine |
| `src/server/orchestrator/integration_tests/auto-resolve-conflicts.test.ts` | Integration tests (below) |

### Follow-up fix: per-spawn run-token guards the resolution turn's event stream

The rebase resolution turn reuses the runner's single `_agent` slot: the flow
kills the resident streaming process and spawns a fresh resolution agent into
the same slot. In prod this stranded the resolution turn's entire event stream
— rebase + force-push succeeded, but the agent's reply never reached chat.

Root cause: the killed resident process's late `agent_done` (code 143, SIGTERM)
arrived over SSE *after* the new proxy occupied the slot. The SSE relay
(`container-session-runner.ts` `handleSSEEvent`) blindly emitted that `done`
onto the live agent, whose object-identity-guarded done handler PASSED (it *was*
the current agent) and nulled `_agent` — so every subsequent event hit the
`(no _agent)` sse-drop branch. Object identity can't disambiguate spawns across
the SSE boundary, and `agentId` is the agent *type* (reused across turns), so
neither could catch it.

Fix — a per-SPAWN correlation token (`runToken`, a run epoch distinct from
`agentId`):

| File | Change |
|---|---|
| `src/server/orchestrator/proxy-agent-process.ts` | `ProxyAgentProcess.runToken` (a `randomUUID()` per spawn); passed to `_startAgentViaProxy` so the worker learns it on `/agent/start` |
| `src/server/session/session-worker.ts` | `/agent/start` reads `runToken`; `wireAgentEvents(agent, runToken)` captures it and stamps it onto `agent_done` / `agent_error` / `agent_auth_required` broadcasts |
| `src/server/orchestrator/container-session-runner.ts` | `isStaleSpawnEvent()` — the relay ignores a slot-ending event whose token ≠ the token of the proxy currently in the slot (logs the same `[sse-drop:…]` line). Threads `runToken` through `_startAgentViaProxy` / `_doStartAgentViaProxy` |
| `src/server/orchestrator/integration_tests/container-agent-wiring.test.ts` | Regression test: a stale `agent_done` (code 143) from a reused/killed spawn arriving after the new proxy takes the slot is ignored; the new turn's `agent_init`/`agent_assistant`/`agent_result` are delivered, and the new agent's own matching-token `done` still finalizes the turn |

Backward/forward compatible: a slot event with no `runToken` (legacy worker) or
against a proxy without one falls back to the existing object-identity guards
and the `verifyRunningState` safety net, preserving the "missed `agent_done`"
SSE-drop resilience.

### Follow-up — the dispatched-turn double-spawn variant (prod, spawned child)

A second prod report (session `897d8064`, ~37s of dropped events at one turn
boundary) surfaced the *inverse* slot-reuse failure that the `runToken` guard
above does NOT catch. There the stale exit carried a *matching* token (it was
the current slot occupant), so `isStaleSpawnEvent()` correctly let it through —
yet it still stranded a live turn:

1. A spawned child session opened a long-lived **streaming** process (`claude
   --print --input-format stream-json … --replay-user-messages`) doing the real
   work, fed via `sendUserMessage`.
2. A **second, one-shot** agent (`claude -p <prompt>`) was spawned alongside it.
   `runDispatchedTurn` gated its resident-reuse decision on the per-turn
   recomputed `useStreaming`; when a dispatch recomputed `useStreaming === false`
   (live-steering toggled off, or `steerInputs` momentarily not-capable) while a
   streaming process was resident, it spawned a FRESH one-shot via `createAgent`,
   which displaced the live streaming proxy in the single `_agent` slot.
3. The one-shot produced non-JSON, exited with no result, and its
   matching-token `done` nulled `_agent`.
4. The still-running streaming process's `agent_assistant` / `agent_tool_result`
   / `agent_result` events then hit the `(no _agent)` drop branch — the whole
   turn vanished from the UI.

Two-part fix (both orchestrator-side):

| File | Change |
|---|---|
| `src/server/orchestrator/dispatched-turn.ts` | Root cause: reuse a resident streaming process for any **non-system** dispatched turn whenever `runner.isStreamingActive` is set — *independent* of the recomputed `useStreaming` — so a one-shot is never spawned to displace (and then strand) the live streaming proxy. A reused turn is treated as streaming end-to-end (`turnStreams = useStreaming \|\| reuse`). System turns keep their fresh-spawn / one-shot semantics. |
| `src/server/orchestrator/container-session-runner.ts` | Defense in depth: track the live streaming proxy (`_streamingProxy`, maintained by the `isStreamingActive` setter, cleared on `verifyRunningState`/`dispose`). The SSE relay re-adopts it when an `agent_event` arrives with `_agent === null` while `isStreamingActive` is true — so a stale spawn nulling the slot can no longer drop a live streaming turn's events. A genuinely-orphaned stream has `isStreamingActive === false` (the streaming `done` clears it), so the drop is still correct there. |
| `src/server/orchestrator/integration_tests/{dispatched-turn-race,live-steering}.test.ts` | A dispatched turn reuses a resident streaming agent (via `sendUserMessage`) instead of spawning a competing one-shot when `useStreaming` recomputes false. |
| `src/server/orchestrator/integration_tests/container-agent-wiring.test.ts` | A stale spawn's exit nulling the slot while a streaming turn is live re-adopts the streaming proxy (events delivered, not dropped); a genuinely-orphaned stream is still dropped. |

### Follow-up (2026-09-04): the re-adopt now covers TERMINAL events too

The defense-in-depth row above was scoped to `agent_event`. `agent_done` and
`agent_error` kept the old `if (this._agent)` shape and dropped a resident
streaming process's exit with no log line at all once the slot had been cleared
— which is strictly worse than dropping a mid-turn event, because everything a
streaming exit owns is gated behind the handler's `runner.getAgent() === agent`
identity check: `setAgent(null)`, `isStreamingActive = false`,
`clearBackgroundTasks()`, and the streaming abnormal-exit commit CLAUDE.md's
post-turn invariant 2 requires. A dropped exit therefore left the runner holding
liveness state for a process that no longer existed AND left the turn's edits
uncommitted.

| File | Change |
|---|---|
| `src/server/orchestrator/container-session-runner.ts` | `agent_done` / `agent_error` resolve their target through the same `resolveEventTarget()` helper `agent_event` uses (slot, else the tracked `_streamingProxy` while `isStreamingActive`), re-install the slot before emitting so the identity-guarded teardown runs, and log the drop when there is genuinely no target. `isStaleSpawnEvent` is still applied against the resolved target, so a retired spawn's late exit cannot tear down the turn that replaced it, and an orphaned stream (`isStreamingActive === false`) is still dropped. |
| `src/server/orchestrator/container-session-runner.ts` | `runReconcileCheck` / `verifyRunningState` no longer gate on `running` alone: a runner that is idle but still believes a streaming process is resident is reconciled against `/agent/status` too, and a worker with no agent clears the resident-process state (`clearResidentProcessState()`). Gated on `running`, the only repair path in the system could not see a fault whose own failure mode clears that flag. |
| `src/server/orchestrator/container-session-runner.ts` | Two guards the widening needs, because `/agent/status` reports an occupied SLOT and a dispatch sets `running` synchronously while its agent is still starting. (1) The divergence counter is keyed on the observed `running`/`turnEpoch` shape, so a strike counted while idle cannot carry into a turn that started a tick later. (2) `verifyRunningState` re-compares that shape after the worker probe and stands down if it moved, so a turn acquired mid-probe is not judged by a reading taken before it existed. |
| `src/server/orchestrator/container-session-runner.ts` | `clearResidentProcessState` emits the per-session `background_tasks` (count 0) as well as the sidebar's `background_work` marker — the client's `session_attention` handler owns only `backgroundTaskSessions` and never touches the open chat's status line — and announces LAST, since the `background_work` subscriber synchronously releases a system turn deferred behind background work (docs/260 req 13) and would otherwise have its fresh agent nulled mid-clear. It also releases the docs/153 token write-back watch, which assigning `_isStreamingActive` directly had always skipped. |
| `src/server/orchestrator/ws-handlers/agent-auth-handler.ts` | The auth-failure kill clears the killed process's background tasks, like the sibling `error` / `done` teardowns. It was the one path that could not rely on a sibling: the executor's `done` handler stands down at `automaticRecoveryInProgress` before reaching its own `clearBackgroundTasks()`. |

## Tests

### Unit tests (`auto-conflict-resolve-manager.test.ts`)

Tests inject a fake clock (`now()`), a fake `isGlobalEnabled()`, a fake `getRunner()`, and a recording `rebaseAndResolveCb` so the state machine runs deterministically.

1. First conflicting poll with `isGlobalEnabled()` true and agent idle → callback fires once with `(sessionId, baseBranch)`.
2. While `status === "running"` (attempt in flight, no `writeBack` yet), additional `conflicting` polls do NOT re-fire — step 5 short-circuits.
3. Agent running (or no runner) → state = `deferred`, callback does NOT fire. `verifyRunningState()` is invoked in the agent-running branch.
4. From step 3's `deferred` state: `onRunnerIdle` fires while `lastKnownMergeable === "conflicting"` → callback fires.
5. From step 3's `deferred` state: `onRunnerIdle` fires after the conflict resolved on its own (`lastKnownMergeable === "mergeable"`) → status flips to `idle`, callback does NOT fire.
6. `mergeable: "unknown"` poll between two `conflicting` polls → cache is untouched on the UNKNOWN poll, manager does nothing on it. Callback fires only on the conflicting polls (subject to other gates).
7. `attemptCount` resets when head SHA changes (step 7).
8. `writeBack` with `{ outcome: "error", didWork: true }` three times in a row (each separated by an advance past `AUTO_RESOLVE_COOLDOWN_MS`) → state hits `MAX_AUTO_RESOLVE_ATTEMPTS`, `status = "exhausted"`; subsequent `conflicting` transitions do NOT fire (step 6 short-circuits).
9. Cooldown: `writeBack` error → second conflicting poll within `AUTO_RESOLVE_COOLDOWN_MS` does NOT fire (step 10); poll after the cooldown expires DOES fire — without any edge transition, just on the sticky conflict.
10. Global setting flipped off while `status="running"` → in-flight `writeBack` runs (it's outside the `handleTransition` gate entirely — the wrapper's `.then(writeBack)` is what carries the attempt to completion, NOT any step inside `handleTransition`). Subsequent polls early-return at step 4 (`isGlobalEnabled()` check). The step-4 ordering matters: it gates before step 5 (`status === "running"`), so even a disabled-mid-run poll doesn't reach the running short-circuit — it short-circuits earlier. No new attempts start.
11. `resetForUserActivity` hook → `attemptCount` reset, `nextEligibleAt` cleared, `lastError` cleared, status returns to idle (unless `running`). Next poll fires immediately (no cooldown, no cap).
12. `delete(sessionId)` (called from `untrackSession` or CLOSED PR) → both `states` and `lastKnownMergeable` cleared for that session; later transitions for the same id behave as first-seen.
13. `writeBack` with `{ outcome: "deferred", didWork: false }` → `attemptCount` unchanged; status set to `deferred`. Covers both the 409 race and the `up_to_date` race.
14. `writeBack` with `{ outcome: "success", forcePushed: false, didWork: true }` → `attemptCount++`, `status = "idle"`, no cooldown set, emits `auto_resolve_result { outcome: "success", forcePushed: false, attempt }`.
15. `writeBack` with `{ outcome: "error", lastError: "X", didWork: true }` and `attemptCount` already at MAX-1 → manager increments to MAX, status becomes `exhausted` (not `idle`), no cooldown set (exhaustion supersedes cooldown), emits `auto_resolve_result { outcome: "exhausted", lastError: "X", attempt: MAX }`. The exhausted envelope carries `lastError` — the failure banner needs it.
16. `lastKnownMergeable` is cached while disabled: with `isGlobalEnabled() = false`, call `handleTransition` with `mergeable=CONFLICTING` → state is otherwise untouched but `lastKnownMergeable.get(sessionId) === "conflicting"`. Enable the setting; next `handleTransition` with `mergeable=CONFLICTING` → callback fires (no edge filtering anymore; cap+cooldown gates are what protect, both clean here). This is the first-enable correctness test — confirms the cache is populated while disabled so the post-enable poll sees accurate state, and that no spurious retry happens because of stale state.
17. Toggle off then back on while `nextEligibleAt` is set → state preserved across the toggle; transitions within the cooldown still short-circuit.
18. Cache snapshot ordering: with `prevKnown === "mergeable"` and an incoming `mergeable=CONFLICTING` poll, step 2 reads `prevKnown` into a local before step 3 writes the cache — confirms the cache write doesn't clobber the snapshot used by later logic. (Mostly a regression test against the algorithm bug an earlier draft had.)
19. Settle window (the `settle:` tests): a successful force-push sets `settleUntil` and pins `nextEligibleAt` to it; a stale `conflicting` verdict on the freshly-pushed SHA *within* the window does NOT re-fire and does NOT zero the budget; a verdict that recomputes to `mergeable` within the window drops state (no spin); a head still genuinely conflicting *after* the window fires the next attempt; a base that moved during the window fires after it; another person's push during the window waits for its end and gets a fresh budget; an errored attempt does not arm the window, so a genuinely-new external head still resets the budget; `resetForUserActivity` clears the window.

### Integration tests (`auto-resolve-conflicts.test.ts`)

Tests override `timeoutMs` to a short value (e.g., 1000ms) so the timeout path is observable within vitest's normal cap.

1. Setup: session with PR, fake GitHub returns `mergeable=MERGEABLE`. Settings: `autoResolveConflicts=true`. Then flip to `mergeable=CONFLICTING` → assert: `auto_resolve_started` WS event, doc 094's `rebase_started` fires, agent receives the conflict prompt, after agent "resolves" the test fixture's conflicts the force-push call is observed, `auto_resolve_result { outcome: "success", forcePushed: true }` fires.
2. Setting off → flip to `CONFLICTING` → no rebase invocation.
3. Agent busy when conflict detected → no rebase. Agent finishes (runner emits `"idle"`) → manager re-evaluates and triggers rebase.
4. Three failed attempts in a row → fourth conflict transition does NOT trigger; client receives `auto_resolve_result { outcome: "exhausted" }`.
5. Hard timeout (override `timeoutMs` to ~1s): stub the agent to never finish → after the timeout, all six teardown steps observed (agent killed, `setAgent(null)`, `running=false`, `onAgentFinished()` emitted `"idle"`, `rebaseAbort()` called, `rebase_aborted` emitted); outcome = "error", `lastError = "timeout"`; `rebaseAndResolveCb` was invoked **exactly once** despite the synchronous re-entry via the teardown's `"idle"` emit (the early-return in `onRunnerIdle` step 1 protects against re-fire because `state.status === "running"` at that instant — this assertion guards against future ordering changes silently breaking the no-op); a user-typed message immediately afterward succeeds (confirming the cooldown blocks auto-attempts but never blocks user input).
6. No GitHub auth → flip to `CONFLICTING` → wrapper short-circuits at the no-auth pre-flight; `auto_resolve_result { outcome: "deferred", lastError: "no_github_auth" }`; agent is NOT spawned; `attemptCount` stays at 0 (no budget burn). After auth is set up, next poll fires normally.
7. Force-push lease rejected by remote → `git_push_rejected` emitted from the inner rebase, `auto_resolve_result { outcome: "success", forcePushed: false }` — no `lastError`, no cooldown special-case. The wrapper has no structured lease signal; see "Lease failure on force push."
8. `up_to_date` race: stub git so `isAncestor(baseRef, "HEAD")` returns true (i.e., base is ancestor of HEAD) even though GitHub claims CONFLICTING → wrapper returns `{ outcome: "deferred", didWork: false }`, `attemptCount` stays at 0, three more polls in a row stay at 0 (confirming the race doesn't exhaust the budget).
9. Two sessions on the same repo both flip to conflicting → both run in parallel; force-pushes target disjoint refs (`refs/heads/<session-A-branch>` and `refs/heads/<session-B-branch>`), neither rejects.

## Out of scope

- **Per-session override of the global setting.** Manager state already supports it; UI is deferred until users ask.
- **Auto-resolve for `pull-request` merges into non-default branches.** Use the PR's actual base; we don't try to be clever about anything else.
- **Pre-empting the conflict by rebasing before main moves.** That's doc 145 (`proactive-git-prefetch`); this doc only reacts to detected conflicts.
- **Auto-resolve for sessions with no open PR.** A session with a pushed branch and no PR isn't visible to the poller; if/when that matters, we add a separate diverged-branch poll. Not now.
