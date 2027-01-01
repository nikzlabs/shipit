---
issue: planning#616
title: Done sessions return their memory — design
description: One shared "done" test for the sidebar, the sidebar cap and the idle enforcer; the enforcer stops done sessions 10 minutes after their PR resolves.
---

# 316 — Done sessions return their memory (design)

Implements [requirements.md](./requirements.md). Requirements are cited as
`(req N)`.

## One definition (reqs 1, 2, 7)

Before this change, "resolved" was computed four ways: the sidebar sort and the
group renderer each built their own child context for `isResolvedForGrouping`,
the sidebar cap used `isTerminalPrResolved` with its own exemption list, and
the idle enforcer did not ask at all.

Now `src/server/shared/session-resolution.ts` owns it:

- `isSessionDone(session, { hasUnfinishedDescendant, agentWorking })` — PR
  resolved and not used since, or marked done (req 13), no question open (req 12), not pinned, no workspace block, no **Keep
  preview running** reservation (req 7), no agent working in it (req 11), and
  no unfinished descendant.
- `doneSessionTest(sessions, isAgentWorking)` — builds the descendant context
  from the session list itself. Only a non-archived descendant whose own work
  is not finished counts: it marks its root (`rootSessionId`) and each
  non-archived ancestor up its `parentSessionId` chain, and the walk stops at an
  archived ancestor. So a spawn tree whose every session is merged is done, and
  a child an agent works in keeps its root out of **Recently resolved** — the
  sidebar nests the child under that root.
- "An agent works" is what the sidebar row shows as **Agent running**: a turn
  in flight or background work. The browser reads `activeRunnerSessions` and
  `backgroundTaskSessions`; the server reads the same two runner fields
  (`running`, `backgroundWorkDescriptions`) through `isAgentWorking` in
  `session-runner.ts`, which also feed the `active_runners` and
  `session_attention` SSE snapshot. The parameter is required, so a caller
  cannot decide "done" without it.
- The sidebar cap runs inside `SessionManager.list()`, and the session manager
  is built before the runner registry. So `bootstrap-managers.ts` sets the test
  with `setAgentWorkingTest` when the registry exists; until then, and in tests
  that do not set it, no agent works. The browser decides "done" itself, from
  its own runner sets, so the row moves under **Recently resolved** as soon as
  the agent stops; the cap can hide it from the next list the server builds.
- A browser can only regroup rows it has. So the server sends `session_list`
  again beside every `session_agent_started` — in `turn-executor.ts`, and for a
  turn the CLI starts in `agent-listeners.ts` — and a row the cap left out
  comes back while its agent works.
- The server list holds rows the browser never gets: archived rows and done
  rows the cap hides. None of them can mark another session, so the browser
  and the server give the same answer for every row the browser gets (req 1).
- The browser builds the test **once, from the whole session list**, in
  `SessionSidebar.tsx`, and passes it to `computeRepoGroups` and each
  `RepoGroup`. A test built from one repo's rows, or from the repos not
  hidden, did not see a child in another repo, and put a parent the server
  kept visible under **Recently resolved**.

`filterVisibleInSidebar` shows a session when it is not done, or it is in the
top five, or it is a member whose root is shown for one of those reasons. So a
hidden session is always done (req 2), and a done root outside the top five no
longer stays visible only because it has spawned sessions. The ranking of the
top five is unchanged.

`child-sessions.ts` calls `isSessionDone` directly, because its "finished"
walks live descendants. The per-parent cap passes `agentBusy` (or a queued
turn) as `agentWorking`, which is wider than req 11 needs: a child that costs a
container also costs a slot. `sendChildMessage` passes `isAgentWorking`.

## Reclaim (reqs 3–6, 8, 9)

`idle-enforcer.ts` runs `reclaimDoneSessions` on every pass (every 30 s and
whenever a runner goes idle), **before** the memory-budget check, so it runs
below the budget too (req 6). A session is stopped when:

- it is done, per `doneSessionTest(sessionManager.listAll(), …)` with the
  runner registry's `isAgentWorking`. So the wait starts when the agent stops,
  not at a merge during its turn (reqs 4, 11);
- `DONE_SESSION_RECLAIM_AFTER_MS` (10 min, fixed — reqs 4, 9) has passed since
  `doneWaitFrom`, the pass that first saw it done. It is not `mergedAt`,
  because a session can become done long after its PR resolved (a pin removed,
  a reservation cleared);
- it passes `isReclaimable` with `ignoreViewers` — an open session is stopped
  too (req 8) — agent not busy, not ShipIt's own cleanup session. The
  memory-budget tiers still skip a session with a viewer.

It disposes the runner (without `preserveComposeOnDispose`), stops the Compose
services, and destroys the container (req 3).

Because an open session is stopped too (req 8), the user can send a message
while that teardown still runs. Two mechanisms make this safe:

- `SessionContainerManager` runs one teardown at a time for each session. The
  restart's own destroy waits for the reclaim teardown, so the old teardown
  cannot remove the new container's record, overlay volumes or child
  resources. `destroyContainer` also deletes the record only when it is still
  the one it tore down.
- `SessionRunnerRegistry` remembers a session whose runner was disposed with
  viewers attached. When a new runner for it is created, it sends the
  `runner_replaced` SSE event (the one `restartContainer` sends), so every open
  tab reconnects to the new runner, not only the tab that sent the message. A declined dispose skips the
session. The user is told through the existing `session_status` /
`broadcastLog` surfaces, with a done-specific log line.

`doneWaitFrom` is in memory, so an orchestrator restart starts the wait again,
and a session that stops being done and becomes done again between two passes
(30 s) keeps its earlier start.
If `compose down` fails for a session with no agent container, `ServiceManager`
suppresses the error and nothing retries — the same limit the docs/284 tier-2
path has.

A message after the merge sets `lastUsedAt` after `mergedAt`, so the session is
no longer done (req 5) and the next turn starts a fresh container.

## Only a new turn reopens a merged session (req 10)

`lastUsedAt` is "used after the merge" only when a turn **starts** after it:

- The start of a new turn calls `SessionManager.track`, which always records
  use: a user message (`agent-execution.ts`, before the turn's async setup), a
  dispatched or system turn's first attempt (`executeAgentTurn`), and a turn
  the CLI starts on its own (`adoptCliStartedTurn` in `agent-listeners.ts`).
- Work inside a turn calls `touchUnlessResolved`, which records use only when
  the session is not resolved: the end of the turn (`agent_result`), and every
  later entry into `executeAgentTurn` for the same turn — the interactive
  path's own call (it already recorded use), the executor's retries, the
  dispatched turn's no-result retry, and startup adoption. These pass
  `continuesTurn`. So a PR that merges during a turn resolves the session, and
  the rest of that turn does not undo it. The session becomes done when the
  agent stops working (req 11), unless it stopped on a question (req 12).
- `markMerged` / `markClosed` store the time with milliseconds
  (`strftime('%Y-%m-%dT%H:%M:%fZ')`), so a turn that starts in the same second
  as the merge is ordered correctly. Older rows keep the SQLite
  `YYYY-MM-DD HH:MM:SS` form; both parse as UTC, and in a string sort a new
  row still sorts after an old row of the same day.

## The done mark (reqs 13–20)

"Merged" says little about a session that goes on: a later turn moves `lastUsedAt`
past `mergedAt`, and the branch reset after an agent's own merge clears `mergedAt`
within seconds. So the mark is its own column, `sessions.marked_done_at`
(`markedDoneAt`, also in the session list), which `clearMerged` leaves alone.
`isWorkResolved` reads it, so every reader of "done" follows.

`services/session-done-mark.ts` sets it. Who calls:

| Caller | Route |
|---|---|
| The session's agent, `shipit session done [--undo]` | `POST /api/sessions/:id/done` |
| The session that started it, `shipit session done <id>` | `POST /api/sessions/:parentId/children/:childId/done` |
| An API client (req 15) | `PUT /api/sessions/:id/done`, which no container can call |

The body is `{ "done": true | false }`. A refusal is a 409 that names what is open.
A session that started others is refused while one of them is not done. Every check
runs again after the slow ones, and the newest request wins, so an undo cannot be
overtaken by a mark that is still checking.

- **In its own turn** a mark is only a request, in memory. It is applied on the
  runner's `work_released`, after the commit, the PR flow and the push, and every
  check runs again. It waits for the recorded end of its own turn (`runnerTurnOutcome`),
  because an earlier turn can release its work in between. It is dropped when the next
  turn starts first, and when a message arrives in the turn after the call. The call is
  refused while a message in the turn is not acknowledged. A Stop or an error
  drops it too. The agent reads why in its next turn. An orchestrator restart
  loses the request: the session stays active.
- **Shipped work** is a clean tree whose HEAD is the merged commit or is in the base
  branch. So a session whose PR closed without a merge is refused, and so is
  one whose workspace is stored away, because nothing can be checked. With no
  `origin` there is nowhere to ship to, and only the clean tree counts.
- A network-access card that a running preview raises does not end a mark: it is the app, not the
  agent, that waits.
- **The mark ends** in `SessionManager.track`, which records the start of every
  turn, and through `endDoneMark`, which also cancels a pending mark: a message in the
  inbox or the queue, a goal, a saved file, a rewind or its undo, a Git rollback, pull or rebase, and a PR that is created or found open. A restore
  from the archive ends it too.
- **It deletes nothing** (req 18): `retentionDoneTest` leaves it out, so
  the retention of docs/323-archived-session-data-retention goes by the pull request alone.
- The sidebar cap can hide a marked session with no merge on record. So the PR
  poller also reads `listMarkedDone()`: it keeps the superseded PR number and finds
  the next PR.

- The **Host / Ops** and **Local sessions** groups have no **Recently resolved**
  part; a done session goes to their end.

ShipIt cannot see a question in plain words, so req 20 is a rule for the agent, in the
prompt and in `shipit-docs/sessions.md`.

Rejected: a settler that marked a merged session after 10 minutes of rest. Nothing it
could check tells a finished session from one that waits for the user.

## An open question keeps a session active (req 12)

`isWorkResolved` is false while `awaitingAnswer` is set on an ordinary session,
so every reader follows from one place: Recently resolved, the sidebar cap and
its ranking, the reclaim above, the kept-file sweep
(docs/323-archived-session-data-retention), the parent's "resolved child" rules,
and the attention reason (docs/082-session-status-indicators). A run keeps its own
rule, the stored finish, so a run stopped on a question stays finished.

`touchUnlessResolved` ignores the question on purpose. Otherwise the end of a turn
that started before the merge would count as use after it, and the session would
stay active after its question closed.

So that old questions do not bring finished sessions back, one migration
(`OLD_QUESTIONS_MIGRATION` in `shared/database.ts`) clears the mark once, on every
ordinary session its PR has resolved by the time it runs. It keeps their `held_turns` rows
(docs/322-question-holds-automatic-turns): only a turn or a reply of the user's puts those
back into the queue, while merge-watch can send a deleted wake again and start a turn.

The disk ladder does not read "done". It goes by idle age and `mergedAt`, so a
merged session with an open question still loses its dependencies and its stored
checkout on the same schedule; opening it brings them back.

Known limit: the disk ladder reads `last_used_at` as idle age. A turn that ran
more than 24 hours and saw its PR merge keeps its start time, so the ladder can
stop its container soon after it ends, before the 10-minute wait.

## Key files

- `src/server/shared/session-resolution.ts`
- `src/server/orchestrator/services/session-done-mark.ts` (+ test), `integration_tests/session-done-route.test.ts`
- `src/server/orchestrator/idle-enforcer.ts` (+ `idle-enforcer.test.ts`)
- `src/server/orchestrator/session-container.ts` — `serializeTeardown`
- `src/server/orchestrator/session-runner.ts` — `onViewersOrphaned`, wired in `runner-registry-factory.ts`
- `src/server/orchestrator/sessions.ts` — `filterVisibleInSidebar`, `setAgentWorkingTest`
- `src/server/orchestrator/session-runner.ts` — `isAgentWorking`; bound in `bootstrap-managers.ts`
- `src/client/components/SessionSidebar/SessionSidebar.tsx` — builds the browser's test
- `src/client/components/SessionSidebar/useSessionGrouping.ts`, `SessionGroup.tsx`
