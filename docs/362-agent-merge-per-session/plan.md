---
issue: planning#738
title: Agent merge per session — design
description: One stored value per session, read from the nearest session upward, in front of the repository's permission.
---

# Agent merge per session — design

Implements [requirements.md](requirements.md). It follows
[docs/359-agent-cards-per-session](../359-agent-cards-per-session/plan.md), and changes the
gate of [docs/287-agent-merge-per-repo](../287-agent-merge-per-repo/plan.md).

## The value (reqs 1, 2, 4)

`sessions.agent_merge` holds `allow`, `deny`, `repository` or `NULL`.
`SessionManager.agentMergeSetBy` walks the parent link upward and returns the nearest
session that has a value. Nothing is copied to the sessions below, so one that starts
later, or moves in, needs no extra step. Archived sessions on the way count.

`repository` and `NULL` differ only below a session that has a value: `repository` gives
the decision back to the repository there, and `NULL` takes the value from above. Without
the two, a client that sets "the repository decides" for a session under an "allow" would
leave agents merging.

A fork and a session started with `--detached` have no parent link, so the repository
decides there.

## The gate (reqs 3, 6)

`agentMergeDisposition` (`services/session-agent-merge.ts`) is the one place that joins the
value with the repository's permission. The merge route asks it when the command arrives and
again just before the merge or the arming, also after the last read before the merge call; the executor of `--auto` asks it at each pass and
just before the merge. Ownership of the pull request, the checks and the exact commit are
decided after it, unchanged.

| Session | `deny` | `allow` | none, or `repository` |
|---|---|---|---|
| bound to a repository | refused | allowed | the repository decides |
| sandbox | refused | its grant decides | its grant decides |
| ops | refused | refused | refused |

**`allow` does not widen a sandbox.** A sandbox with "Allow merging PRs" can merge any
pull request its account reaches, not only its own. So a client that sets `allow` on a
coordinating sandbox reaches the sessions below it, and the sandbox keeps the grant that
the user chose for it.

## A permission that goes away

An armed `--auto` request ends, with a notice in the chat and to the agent, when the value
changes, when the session moves to another parent, or when the repository's permission goes
off. Each time only the requests that lost their permission end: under an `allow`, the
repository's switch ends nothing. When a notice cannot be stored, the request ends without
it, so that permission given again cannot revive an old request. When the request cannot be ended
either, the call answers 500, with the value stored.

A sandbox's `--auto` hands the merge to GitHub, and a later `deny` does not take that back.
The sandbox's own grant has the same limit.

## The route (reqs 1, 5)

`PUT /api/sessions/:id/agent-merge` with `{ "mode": "allow" | "deny" | "repository" | null }`
answers `{ mode, setBy }`: what was sent, and the session whose value holds here
(`{ sessionId, title, mode }`) or `null`. 404 for an unknown session and for
one of the warm pool or a draft before its first message, which would carry the value into the
session that someone opens next; 400 for another value
or a body without `mode`. It does not set `containerAccessible`, so
`api-container-guard.ts` refuses an agent container and a Compose container. The dogfood
instance (`RUNTIME_MODE=local`) has no containers, so there an agent's request looks like the
user's, as on every such route.

## What the agent and the user see (reqs 7, 8)

An agent asks with `shipit settings get project.allowAgentMerge`. The value stays the
repository's. Where the repository does not decide, the "In effect" line says what holds in
this session, who set it and that only the user can change it. A sandbox has no repository,
so there the answer is a note, and it also tells the sandbox's own grant. The refusal of
`gh pr merge` carries the same sentence. Nothing about merging is in the system prompt, so a
change ends no agent process.

**Session settings** shows the value, names the session above that set it, and removes it.
Without that, a user whose client is gone could not change it. There is no control to set a
value here: nobody asked for one.

## Key files

- `src/server/orchestrator/services/session-agent-merge.ts` — the gate, the answer, the write and its effects.
- `src/server/orchestrator/pr-target.ts` — `mergeDisposition`.
- `src/server/orchestrator/sessions.ts` — `agentMergeSetBy`, `setAgentMerge`.
- `src/server/orchestrator/services/settings-read.ts` — the answer to an agent that asks.
- `src/client/components/SessionAgentMerge.tsx` — the line in Session settings.
- `src/server/orchestrator/integration_tests/agent-merge-route.test.ts` — inheritance, the answer, ended requests, and who may call the route.
