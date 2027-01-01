---
issue: planning#740
title: Child session limit — design
description: One stored value per session in place of the default, read at each spawn and not passed on to the sessions below.
---

# Child session limit — design

Implements [requirements.md](requirements.md). It changes the limit of
[docs/117-agent-spawned-sessions](../117-agent-spawned-sessions/plan.md), "Resource caps". What
counts as unfinished stays as it is there.

## The value and the route (reqs 1, 2, 5)

`sessions.child_limit` holds a number, `unlimited`, or `NULL` for the default
(`MAX_SPAWNED_SESSIONS_PER_PARENT`, 16).

`PUT /api/sessions/:id/child-limit` with `{ "limit": 24 | "unlimited" | null }` answers
`{ limit, inEffect }`: what was sent, and what holds now. 404 for an unknown session and for one
of the warm pool or a draft before its first message, which would carry the value into the session
that someone opens next; 400 for another value or a body without `limit`. The number is a whole one
from 1. The route does not set `containerAccessible`, so `api-container-guard.ts` refuses an agent
container and a Compose container. The dogfood instance (`RUNTIME_MODE=local`) has no containers, so
there an agent's request looks like the user's, as on every such route.

A change holds from the next spawn. A lower number ends no child that exists.

## The sessions below (req 3)

**They do not take the value: each has its own, or the default.** The limit counts the direct
children of one session, so an inherited 24 would not mean 24 in the whole tree, but 24 under each
session of it. An inherited "unlimited" would also take the guard against an accidental loop from
every agent below, when the user meant one coordinating session. A client that wants another
number for a session below sets it there. This differs from
[docs/362-agent-merge-per-session](../362-agent-merge-per-session/plan.md), whose value is a
permission and means the same at each level.

The value stays with the session when it moves to another parent. A fork starts without it.

## At the spawn (reqs 3, 6)

`spawnChildSession` checks both limits, this one and the one for each turn, before the claim of the
new session and again after it, right before the child is linked. The claim can take minutes, and several spawns that run side by side
would otherwise all see the same free slot. A spawn refused the second time removes its claimed session.

The refusal is HTTP 429 with `{ error, code: "child_limit", limit: 16 }`. The refusal of the
limit for each turn is also a 429, and has neither `code` nor `limit`.

## The limit for each turn (req 4)

It counts only a spawn that names its turn (`spawnedByTurn`, `--turn`). A client that starts many
sessions by the API names none, so the limit does not touch it. An agent that names its turn is
stopped at the default of 6, and goes on in its next turn.

## What it does not limit

- It counts unfinished children, not agents at work: an idle child with an open pull request
  holds a place ("Resource caps" in docs/117 says why).
- A `--detached` session is nobody's child and does not count.
- A session that the user moves under another one is never refused, and counts from then on
  ([docs/361-session-parent](../361-session-parent/plan.md)).

## In Session settings

A line says what was set, and **Remove** brings back the default. Without it, a user whose client is
gone could not change the value. There is no control to set one: nobody asked for it.

## Key files

- `src/server/orchestrator/services/session-child-limit.ts` — the write.
- `src/server/orchestrator/services/child-sessions.ts` — `spawnChildSession`, `ChildLimitError`.
- `src/server/orchestrator/sessions.ts` — `childLimit`, `setChildLimit`.
- `src/client/components/SessionChildLimit.tsx` — the line in Session settings.
- `src/server/orchestrator/integration_tests/child-limit-route.test.ts` — the route, who may call it, and the spawns.
