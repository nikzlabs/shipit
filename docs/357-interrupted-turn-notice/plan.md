---
issue: planning#730
title: Notice when a restart of ShipIt cuts off a turn
description: At boot, a session whose turn died with ShipIt or the host gets a notice in its chat, and its parent gets one in its inbox.
---

# Notice when a restart of ShipIt cuts off a turn — design

Implements [requirements.md](requirements.md).

## The incident

2026-12-28, build e591eed. Child session 380a7fa8 was mid-turn: its last saved row (03:09:29
UTC) was assistant text plus a running Bash call. At 03:09:42 the host's WSL distro shut down,
taking the orchestrator and every session container with it. The orchestrator came back at
09:43:15. The turn was not resumed and nothing told the session or its parent (d7640b43, a
coordinating session with a merge watch on the child), which read the gap as "the child stopped
by itself".

## Root cause

docs/240-turn-survives-orchestrator-restart covers the case where only the orchestrator dies: the
boot sweep (`reattachInFlightTurns`, `restart-turn-reattach.ts`) probes every **running**
container, adopts a live turn, and closes the saved rows of a turn that ended while no one
listened. A session container has no restart policy, so after a host shutdown it is stopped,
container discovery does not track it, and the sweep skips it. Its turn's `in_progress=1` rows
stay open until a runner is created for the session, which closes them silently
(`runner-registry-factory.ts` → `finalizeInheritedInProgress`). Nothing anywhere says the turn
died. The "Session container exited unexpectedly" notice does not fire either: it comes
from the health monitor of a running orchestrator, which was down too.

## The fix

### The record of a running turn

The open rows already are the record. A turn's rows stay `in_progress=1` from its first tool
result until the orchestrator sees the turn end, and only rows an earlier process left count
(`inProgressWrittenHere`). No new table or flag is needed.

A turn cut off before its first tool result has no open rows, so it gets no notice. Its user
message is the last row of the transcript, with no reply under it. Recording every turn start
durably would cover it, but it adds a write to every turn and a clear on every terminal path,
and a path that forgets the clear gives a false notice. The incident's shape, a long turn mid
tool call, is covered.

### Telling "cut off" from "survived"

`noticeInterruptedTurns` (`interrupted-turn-notice.ts`) runs inside `reattachInFlightTurns`,
after adoption and **before** the ended turns' rows are closed. It takes each session with open
rows that the sweep did not hear from, and treats the turn as cut off only when its agent cannot
be alive:

- no container manager (local mode): the agent was a child of the old process;
- the container is tracked and not `running`;
- the container is not tracked and Docker lists no running container with the session label.

A Docker error or any other failure counts as "may be alive", and the rows are left to the
existing paths. A session whose worker answered is skipped: it was adopted, it is still being
followed, or its turn ended on a worker that outlived the restart (req 5).

One case gets a notice it does not strictly need: the orchestrator alone went down, the turn
ended on the worker, and then the container stopped too before ShipIt came back (a host
shutdown inside an orchestrator outage). Nothing that survives can tell this apart, and the
turn's post-turn commit and push never ran, so a notice that something is off is still true.

### The session notice (req 1)

`ChatHistoryManager.closeInterruptedTurn` closes the open rows and appends a `warn` notice row
after them in one transaction. It returns false when there was nothing inherited to close, so a
second boot adds no second notice. The text names the time of the restart. It does not name the
time the turn stopped: saved rows are updated in place, so their `created_at` can be the turn's
first save, not its last. There is no runner and no viewer at boot, so the row is only
persisted; the client renders it from history like every other notice row.

### The parent notice (req 2, 3)

When the session has a `parentSessionId` and the parent is not archived, the sweep stores
`interruptedChildNotice` with `sessionInbox.add`, the call the merge watch uses for a child's
PR notice. The write runs inside `closeInterruptedTurn`'s transaction (`alongside`; the inbox and
the transcript share one database): once the child's rows are closed, a later boot has nothing
to retry from, so a parent notice written after the commit could be lost for good. If the inbox
write fails, nothing is written, the sweep returns the session, and the existing close of
ended turns skips it (in local mode that close takes every open turn), so the turn stays open
for the next boot, unless the session is opened first and its runner closes it silently.

The sweep does not call `tell` at boot (that can start a turn before the server listens); the
inbox sweep, started later in bootstrap, tells the parent's agent within a minute. The text
starts "Child session stopped mid-turn", says the child did not stop on its own, and is separate
from any idle-with-no-PR notice about the same child.

Open rows from an old outage stay until the session is opened, so the first boot with this fix
also reports those, to the session and to its parent.

## Why the turn is not resumed (req 4)

1. **Side effects can happen twice.** The turn was cut off inside a tool call. Whether that call
   finished (a push, a PR comment, a deploy, a migration) is unknown, and the transcript has no
   tool result for it. A "continue" turn would decide from the conversation alone, and the
   harness's own resumed conversation may not hold the call at all.
2. **A host shutdown is often deliberate.** Someone shut the machine down. Starting every
   interrupted session's container and a turn at boot is the opposite of what they asked, and on
   a host with many sessions it is a burst of container starts and quota use at the worst time.
3. **The notice reaches who can decide.** The user sees it in the session; a coordinating parent
   gets it in its inbox and can send the child a message, which is a turn under the parent's
   own judgement, its quota checks and the user's stops.

## Key files

- `src/server/orchestrator/interrupted-turn-notice.ts` — the sweep and the two notice texts.
- `src/server/orchestrator/restart-turn-reattach.ts` — calls it before closing ended turns.
- `src/server/orchestrator/chat-history.ts` — `closeInterruptedTurn`.
- `src/server/orchestrator/bootstrap-managers.ts` — passes the session inbox.

## Tests

- `restart-turn-reattach.test.ts` → *unfinished turn rows*: a stopped or missing container gets
  the notice and the parent inbox entry; Docker listing a running container, or failing, gets
  neither; live, adopted and ended turns get neither; an archived or missing parent is told
  nothing; a failed inbox write leaves the turn open.
- `chat-history.test.ts`: rows kept, notice after them, once; a failed write alongside rolls
  the whole close back.
- `integration_tests/interrupted-turn-notice.test.ts`: `buildApp` over a database with a cut-off
  child turn puts the notice in the child's history and the parent's inbox.
