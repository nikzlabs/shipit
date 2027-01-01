---
issue: planning#737
title: Session parent — design
description: One write that moves a session and all below it, and what follows from a parent that changes.
---

# Session parent — design

Implements [requirements.md](requirements.md).

## The route (reqs 1, 3, 4, 5, 7)

`PUT /api/sessions/:id/parent` in `api-routes-session-crud.ts` answers
`{ parentSessionId, rootSessionId }` as stored, each an id or `null`. It answers 404 for an
unknown session or parent, and 400 for every other refusal. A body without
`parentSessionId` is a 400, so a mistake never takes a session out. A session of the warm pool, or a
draft before its first message, counts as unknown: it would carry the parent, and its grant, into
the session that someone opens next.

It does not set `containerAccessible`, so `api-container-guard.ts` refuses an agent
container and a Compose container. An agent that could call it could read and message any
session by first making it a child.

The grant is read when the session moves in. Taking the grant away later does not take
the children out, as for spawned children.

## The write (reqs 1, 2)

Every command finds a child by `sessions.parent_session_id`, so setting the column is
enough for all of them. `SessionManager.moveToParent` sets it, and the root of the session
and of everything below it, in one transaction. Archived sessions below move too, because
they can be restored. `spawned_by_turn` stays as the record of the turn that started the session.
A move to another parent takes the session out of that turn's spawn count; the count stops a
loop in one agent, and no agent can move a session.

Three things are read from the parent link and follow a move:

- **Agent cards** ([docs/359-agent-cards-per-session](../359-agent-cards-per-session/plan.md)).
  The switch holds for everything below a session, so a move can turn the cards on or off.
  The move has the same effects as the switch: idle agent processes end, and a card that
  comes back is marked stale.
- **Whether agents may merge**
  ([docs/362-agent-merge-per-session](../362-agent-merge-per-session/plan.md)). An armed merge
  request that loses its permission by the move ends.
- **Archiving.** Archiving the coordinator archives its children, so also the ones that moved in.
  A child that moves out while the archive works on an earlier one is left alone.

A spawn reads its parent's root after the claim of the new session, because the parent can
move during that wait.

A removed repository archives its sessions. Since docs/359-sandbox-child-sessions req 17 such a
session can have children in other repositories. These stay: before the removal they go to the
nearest ancestor that stays (`keepChildrenInOtherRepos`), or to the top level.

## A session that has a parent (req 6)

**It moves.** The client could send `null` first and then the new parent, so a refusal would
protect nothing and would only leave the session at the top level in between. The same
parent again changes nothing.

The former parent loses its commands on the session. An armed `notify-on-merge` watch of the
former parent is disarmed: its notice would name commands that are now refused. This uses
the disarm of the box above the message input
([docs/354-session-timers](../354-session-timers/plan.md)), so the former parent's agent
hears of it with its next turn and does not wait for a notice that never comes. The move and the
disarm are one transaction.

## The limit on live children (req 6)

**A move is never refused because of the limit, and a child that moved in counts
toward it.** The limit (16 unfinished children for each parent) stops an agent that spawns
in an accidental loop. A move starts no session, and no agent can make one, so there is
nothing to stop. The child counts afterwards because the coordinator has it to look after
like any other, and a second kind of child would need a mark that every count reads. So a
coordinator with 16 or more unfinished children cannot spawn until some of them finish.
The user's side can set another limit for that coordinator, or none
([docs/363-child-session-limit](../363-child-session-limit/plan.md)), and
`MAX_SPAWNED_SESSIONS_PER_PARENT` changes the default. A session that moves keeps its own value.

## In the sidebar (req 1)

The sidebar groups sessions by repository, and a sandbox is in a group of its own. So a
repository session under a coordinator stays in its repository's group, as a session that
the coordinator spawned does (docs/359-sandbox-child-sessions, "The way back to the
sandbox").

The list nested a session only under its root. With the root in another group, the sessions
below a moved session would have lost their place under it. They now nest under their
highest ancestor in the group. A sandbox under another sandbox is in the same group, and nests there.

## Known limits

- A scheduled run that moves stays in the Scheduled view, and the sessions below it go to
  the regular list, because that view reads the root.
- With a parent in a third repository between them, two sessions of one repository do not nest.
- `shipit session wait` that runs in the former parent during a move ends.

## Key files

- `src/server/orchestrator/services/session-parent.ts` — the refusals and the effects.
- `src/server/orchestrator/sessions.ts` — `moveToParent`, `withDescendants`.
- `src/client/components/SessionSidebar/SessionGroup.tsx` — the nesting.
- `src/server/orchestrator/integration_tests/session-parent-route.test.ts` — the route, and who may call it.
