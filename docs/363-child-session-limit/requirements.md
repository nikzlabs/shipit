---
issue: planning#740
title: Child session limit — requirements
description: Set for one session how many unfinished child sessions it may have.
---

# Child session limit

Requested by the user on 2027-01-01, after work did not start because a coordinating session
had too many unfinished children: "This should be a setting on the project, with 'unlimited'
as one of the values". The limit was 16 for every session, and only an environment variable of
the whole ShipIt changed it ([docs/117-agent-spawned-sessions](../117-agent-spawned-sessions/plan.md),
"Resource caps").

1. The user's side can set for one session how many unfinished child sessions it may have: a
   number, or no limit.
2. A session that nobody sets keeps the default.
3. The value holds for the children of that session. What holds for the sessions below those is
   decided in the design, with the reasons.
4. The limit for each turn stays.
5. Only the user's side can set it, never an agent or its container.
6. A refusal names the number that holds, in a field of its own, so that another program need not
   read the text.

## Open questions

- None.

## Resolved questions

- 2027-01-01 — What holds for the sessions below the children? The user's side left it to the
  implementation → req 3, [plan.md](plan.md), "The sessions below".
