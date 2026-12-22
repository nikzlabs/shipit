---
issue: nikzlabs/shipit#3457
title: Start session assigns the issue — requirements
description: Starting a session from an issue shows everybody on the tracker who has it, and the item can be given back.
---

# Start session assigns the issue

Several people run agents on the same tracker, some with their own ShipIt and
some without. The assignee is the lock that everyone can see. Today ShipIt moves
only the status, so two agents can start the same work.

Requirements 1 to 4 are the request in nikzlabs/shipit#3457.

When a session starts from an issue:

1. If the issue has no assignee, ShipIt assigns it to the person who started the
   session.
2. If somebody else is already assigned, ShipIt says so before the work starts:
   when the user presses **Start session**, a dialog names the person and offers
   Cancel and Start anyway. ShipIt reads the issue again at that moment. If the
   user continues, the other person stays assigned.
3. ShipIt records the session on the issue as a comment that names the branch and
   the repository.
4. When the session stops before the work is done, ShipIt offers a way to give
   the item back: when the user archives a session that took an issue and none of
   its pull requests has merged, ShipIt asks whether to give the issue back.
5. Giving the issue back removes the user as assignee, sets the status back to
   what it was before, and adds a short comment that the session stopped. ShipIt
   skips anything that somebody changed in the meantime.
6. One switch in Settings covers all of this. It is on by default.

## Open questions

None.

## Resolved questions

- 2026-12-22 — Does "the person who started the session" need a mapping from
  ShipIt users to Linear members, as the issue suggests? Answer: each person runs
  their own ShipIt with their own tokens. So the person who started the session is
  the owner of the connected tracker token, and no mapping is needed.
- 2026-12-22 — Always on, or a setting? Answer: a setting, on by default, that can
  be turned off. One switch covers the assignment, the warning and the comment.
- 2026-12-22 — How does the warning appear? Answer: a question when the user
  presses Start session. If they continue, the other person stays assigned.
- 2026-12-22 — What does the record say? Answer: a comment with the branch and the
  repository. No link to ShipIt. Accepted cost: a private repository's name is
  visible when the tracker is public.
- 2026-12-22 — When is the item given back, and what changes? Answer: ShipIt asks
  when the user archives; requirement 5 lists what changes. Before that, the user
  can ask the agent in chat.
