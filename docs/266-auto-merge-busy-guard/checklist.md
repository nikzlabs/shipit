# 266 — Auto-merge busy guard: checklist

- [x] `AutoMergeManagedReason` on `AutoMergeState` and both broadcast shapes
- [x] `AutoMergeManager` takes a runner lookup and holds the merge on `agentBusy`
- [x] `setManaged` takes an options object and records the reason
- [x] Poller wires the runner lookup, exposes `hasLiveRunner`, broadcasts `managedReason`
- [x] `activatePendingAutoMergeForPr` / `toggleAutoMerge` arm managed while the session is live
- [x] UI merge button's pending-checks fallback arms managed for a live session
- [x] UI merge route widened from `running` to `agentBusy`
- [x] Merge / hold / terminal-attribution log lines
- [x] Client: distinct tooltip for the live-session case, no settings link
- [x] Client: `managedReason` carried from the toggle response
- [x] Tests — manager gate, poller wiring, arming, UI route post-turn 409, tooltip
- [x] Registry test fake reports `agentBusy` (was blind to the post-turn window)
- [x] `npm run test:dev`, `npm run lint:dev`, `npm run typecheck`
- [x] Independent review against the numbered requirements
- [x] Review findings applied: archived-session polling, `updateMergeMethod`, system-turn term, lifecycle-card wording, native attribution fallback, hold-log latch
- [x] Follow-up filed for restart persistence (planning#398)
- [x] Rebase onto `origin/main` and open the PR

## Req 7 on every merge path (follow-up, 2026-08-23)

- [x] `services/merge-attribution.ts` — the shared record and the per-process memory of merges this orchestrator performed
- [x] UI merge button records its merge (`mergePullRequest`, on the REST success only — an arming is not a merge)
- [x] Agent `gh pr merge` records its merge, naming the repository it actually merged in
- [x] Poller records a merge performed outside ShipIt as *observed*, silent when a ShipIt path performed it
- [x] Managed loop notes its merge into the shared memory; its own line is unchanged
- [x] `sessionId` required on both service merge functions, so a path that cannot name a session does not compile
- [x] Tests pinning all four lines, the silence rule, the bound, and the shared family pattern
- [x] `npm run test:dev`, `npm run lint:dev`, `npm run typecheck`
- [x] Independent review against the constraints and req 7
- [x] Review findings applied: lowercase the key (a remote whose casing differs from GitHub's canonical name missed on every merge); reword the observed line so it states its own bound instead of asserting "outside ShipIt"; emit it before the terminal persist so a crash cannot suppress it forever; type `method` closed at the formatter; test the manager's note wiring and assert the re-track really re-verified

## Archived sessions (req 10–12, 2026-12-26)

- [x] Both faults reproduced in failing tests first (`archived-auto-merge.test.ts`)
- [x] Archive and eviction save the verified commit; the merge without a checkout needs it as the head
- [x] No automatic work for an archived session, or one being archived; no merge while the archive runs
- [x] The user is told on screen and in the transcript; an evicted session's auto-merge goes off
- [x] A restore from the archive drops the arming
- [x] Wiki

## Restart of ShipIt (req 13–14, 2026-12-26)

- [x] The fault reproduced in failing tests first (`archived-auto-merge.test.ts`)
- [x] The managed arming and the verified commit are in the session's row
- [x] The arming names its pull request
- [x] A restored arming waits for the session's worker, and does not merge past uncommitted changes
- [x] Archived sessions with a saved arming are tracked after a restart
- [x] Wiki

## Turned on before the pull request is known (req 15, 2026-12-27)

- [x] Both gaps reproduced in failing tests first (`archived-auto-merge.test.ts`)
- [x] It is saved, goes to the next pull request only, and ends on a restore from the archive
- [x] A poll that finds the pull request takes it over
- [x] The switch shows it after a reload, also on the card of a finished pull request
- [x] A click on a card that is out of date does not reach the next pull request
- [x] Wiki
