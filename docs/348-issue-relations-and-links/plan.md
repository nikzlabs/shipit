---
issue: nikzlabs/shipit#3456
title: Issue relations and web links
description: How shipit issue sets, removes, lists and undoes relations and web links on Linear and GitHub.
---

# Issue relations and web links — design

Implements [requirements.md](./requirements.md).

## Commands

`create` and `edit` take `--blocks`, `--blocked-by`, `--related` and
`--link URL --link-title T`. `edit` also takes the `--remove-…` form of each
(reqs 1, 2, 4). The shim resolves every reference against the declarations and
sends `relations` and `links` arrays. The orchestrator makes every other check, so
there is one place that decides (reqs 7, 9, 11).

## What the trackers offer

Read from Linear's published schema (`packages/sdk/src/schema.graphql` in
`linear/linear`) and GitHub's OpenAPI description, 2026-12-22.

| | Linear | GitHub |
|---|---|---|
| blocks / blocked by | One relation, stored on the blocking issue; the other side reads it as inverse | `dependencies/blocked_by`, written only on the blocked issue |
| related | Same mechanism | `relates_to` |
| Relations for each pair | One. A new one replaces the old one silently | No documented limit |
| Web link | An attachment, unique by URL on an issue | None |

GitHub stores "A blocks B" on B, so that write goes to B's repository. The adapter
sends it with a tracker built for that repository, which also makes an access
error name the right one.

## Write order

`services/issue-relations.ts` works in two steps.

1. `planLinkChanges` resolves every target and compares every request with what
   the issue holds now. A refusal here has written nothing, and on `create` no
   issue exists yet. Removals are ordered before additions, so one command can
   swap a relation (req 11).
2. `applyLinkChanges` writes one change at a time. When the tracker fails halfway,
   the outcome carries the finished changes and an `incomplete` text. The card
   covers what was done. The command exits 1. Throwing instead would hide a created
   issue from the agent, which would then file it twice.

## Undo

The card records each change with both issues' native ids, so Undo works after a
declaration is removed. When the name of the other issue's tracker now points
somewhere else, Undo fails, as docs/248-declared-issue-trackers req 11 requires for
the edited issue. It reverses the changes last to first and reads the current state
before each step, so a retry repeats no finished relation or link step. On Linear it
refuses to replace a different relation made after the write. The pair and the type
identify a relation, not Linear's own id: undoing a later removal creates the
relation again under a new id, and undoing the older card must still find it. An edit restores title, labels and the like last: restoring them first
would let a retry overwrite a newer value. Undo of a `create` removes its
relations before it cancels the issue, because they also show on the other issue
(req 6).

An edit with relations or links does not use the ten-minute duplicate-write cache.
The cache would answer "done" to an add that follows a remove. A repeat that holds
only relations or links finds nothing to change and says so. Such an edit also drops
the issue's earlier cached edits, because it can outdate a title they set.

## Which issues a relation can reach

Both issues must be in a tracker under `issues.trackers` or in the session's own
repository (req 9). A repository declared only under `plugins.repos` is a feedback
channel, so it counts as undeclared here, also when `view` decides whether to show a
title. GitHub redirects a transferred issue, so the adapter compares the repository
in the answer with the one that was named and refuses a mismatch. A renamed
repository is refused in the same way until its declaration is updated. Before each
relation write, the GitHub adapter also compares the issue's database id, because
Undo can run after another repository took over the name.

## Known limit

ShipIt reads a pair, then writes it. Two writes to the same Linear pair at the same
moment can both pass the check, and Linear then keeps the later one. Linear has no
conditional write, so a lock inside ShipIt would not cover its other clients.

## Reading

Only `shipit issue view` reads relations and links (req 5): on GitHub they cost four
more requests, and lists and writes do not need them. A failed read becomes
`relationsError` and the issue still shows. A relation to an undeclared tracker keeps
its key and status and drops its title and URL (req 10). Linear's `duplicate` and
`similar` relations are not listed, but they count as the pair's one relation.

## Enriched links

`attachmentLinkURL` lets Linear's integrations take a link over; `attachmentCreate`
would store a plain one (req 12). Removing works on any link of the issue. Undo of a
removal links the address again with the same call, so an integration can enrich it
again, but metadata that only the integration knew does not come back.

## Key files

- `src/server/orchestrator/services/issue-relations.ts` — plan, apply, undo, read
- `src/server/orchestrator/trackers/tracker.ts` — `TrackerRelation`, `TrackerLinks`
- `src/server/orchestrator/trackers/{linear,github}/adapter.ts` — the API calls
- `src/server/session/agent-shim/shipit-issue.ts` — flags and `view` text
- `src/server/shared/types/domain-types/issue.ts` — `IssueLinkChange`, stored on the card
