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
2. If somebody else is already assigned, ShipIt says so before the work starts.
3. ShipIt records the session on the issue, as a comment or a link.
4. When the session stops before the work is done, ShipIt offers a way to give
   the item back.

## Open questions

- Is this always on, or behind a setting? If a setting: on or off by default, and
  set by each person or by the repository? The issue says "It could be a setting,
  for teams that use the assignee in another way."
- How does the warning of requirement 2 appear: a question when the user presses
  **Start session**, or a notice in the new session before the first message?
- What does the record of requirement 3 say? A ShipIt address is often private to
  one machine, so a link may not open for other people.
- When does ShipIt offer to give the item back, and what does giving it back
  change: the assignee, the status, a comment?

## Resolved questions

- 2026-12-22 — Does "the person who started the session" need a mapping from
  ShipIt users to Linear members, as the issue suggests? Answer: each person runs
  their own ShipIt with their own tokens. So the person who started the session is
  the owner of the connected tracker token, and no mapping is needed.
