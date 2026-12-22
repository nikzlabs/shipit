---
issue: nikzlabs/shipit#3457
title: Start session assigns the issue — plan
description: How a session takes an issue when it starts, and how the user gives it back when they archive.
---

# 349 — Start session assigns the issue: plan

Implements [requirements.md](requirements.md).

## Before the start (req 2)

`handleIssueStartSession` (`App.tsx`) first awaits `confirmIssueStart`
(`stores/issue-claim-store.ts`), which asks `GET /api/issue/other-assignees`. The
server reads the issue again and removes the token's owner (`Tracker.viewerId`), so
the browser never decides who "somebody else" is. The Start button spins meanwhile.
If the tracker does not answer in 8 seconds, the session starts and a toast says that
ShipIt could not check: a tracker outage must not stop work. If the user went to another
session meanwhile, the click does nothing.

## At the start (reqs 1, 3)

`markIssueStartedFromSeed` (`issue-lifecycle.ts`) runs once, after the first message.
It assigns, then moves the status, then comments. The assignment goes first because it
is the lock. Each write is independent, and each posts the normal issue-write card.

- **The issue's own address decides where the writes go** (`seedDestination`). The user
  can start an issue in another repository, where bare `github` names a different
  issue with the same number, or where the tracker is not declared.
- **A failed assignment or comment is told in the conversation.** The user would
  otherwise believe that they have the issue. GitHub drops an assignment that the
  account may not make and still answers with success, so `assignIssueIfFree` checks the
  returned assignees. A failed status move is only logged, as before.
- **Nobody is replaced.** Neither tracker can assign on a condition. On GitHub ShipIt adds
  itself, and steps back when the answer shows somebody else too. Linear holds one
  assignee, so the adapter reads it directly before the write; only the time of one
  request stays unprotected (two for the status when it is given back).
  Undo on the assignment card removes only that assignee.
- **The claim.** When the user has the issue afterwards, also when they were assigned
  before, the session row stores a `SessionIssueClaim` (`issue_claim`): the issue, the
  assignee id, and the status before and after. docs/194-issue-lifecycle-workflow
  stored no issue on the session, because each transition had its pointer at hand.
  Archiving has none, so this is the one place that needs it. The claim is an undo
  record, not a link: docs/350-issue-event-triggers owns the internal link between an
  issue and a session, with another lifetime.

## At the archive (reqs 4, 5)

Both archive actions in `App.tsx` go through `archiveWithOffer`, which asks
`GET /api/sessions/:id/issue-claims`. That covers the child sessions that archive with
it, and waits for a start that is still writing. The server reads each claimed issue and
drops the ones that are done or no longer the user's. An issue that cannot be read is
offered; giving it back then shows the reason. A merged pull request clears the claim
(`applyMergedPrIssueRefs`).

An issue that another of the user's unarchived sessions also claims is left out, because
the assignee is the same for both and the work goes on there. A session that starts
while another one has the issue copies its status record, so the last one to give the
issue back restores the original status. For the same reason, an Undo of the assignment
and an agent's `shipit issue assign` to anybody else drop all claims on the issue, and
`archiveWithOffer` handles one archive at a time, up to the end of the archive.

A tracker that is slow never blocks the archive. The browser waits 8 seconds, then
archives and says that the user may still be assigned; a start or a give-back
that still runs checks for the archive before it changes the assignee, and a start also
before its comment. A change that is already on its way still lands.

`POST /api/sessions/:id/give-back-issue` removes this one assignee
(`Tracker.removeAssignee`), then restores the status if it is still the one the start set
and nobody else is assigned, then comments. If the removal fails, nothing changed: the claim stays and the dialog
stays open with the reason. A later failure is part of the message. All this runs before
the archive, so the notice still lands in the session's transcript.

"Assign" is the tracker's assignee; "attach" is the link of docs/350-issue-event-triggers.
The two do not depend on each other: archiving releases the link in
`SessionManager.archive`, whatever the answer about the assignment was. A session that is
only attached to the issue does not suppress the offer, because a session that
coordinates others can be attached to issues that it does not work on. The start and the
give-back record their comments with `noteAgentComment`, so that they wake no session;
`IssueLifecycleDeps.issueTriggers` is not optional, so that no caller can leave it out.

Not covered: removing a repository archives its sessions without the question, and a
GitHub issue that was closed as not planned comes back closed as completed.

## Setting (req 6)

`advanced.assignIssueOnStart`, default on, in `settings-catalogue/global-settings.ts`.
Off, both read endpoints answer with an empty list, so the browser needs no check of
its own.

## Key files

- `src/server/orchestrator/services/issue-claim.ts` — the tracker reads and writes
- `src/server/orchestrator/issue-lifecycle.ts` — start, merge, give back
- `src/client/stores/issue-claim-store.ts`, `src/client/components/IssueClaimDialogs.tsx`
- Tests: `issue-claim.test.ts`, `integration_tests/issue-seeded-branch.test.ts`,
  `IssueClaimDialogs.test.tsx`
