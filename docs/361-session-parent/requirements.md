---
issue: planning#737
title: Session parent — requirements
description: A trusted API client puts a session under a coordinating session, or takes it out again.
---

# Session parent

Requested by the user on 2027-01-01. The user works through coordinating sessions:
sandboxes with the grant "Start sessions in your repositories"
([docs/359-sandbox-child-sessions](../359-sandbox-child-sessions/requirements.md)).
A session that the user started by hand cannot join such a coordinator.

1. `PUT /api/sessions/:id/parent` with `{ "parentSessionId": "<id>" }` makes the session
   a child of that one, as if it had been spawned from there: nesting in the sidebar,
   `shipit session list`, `view`, `message`, `wait` and `notify-on-merge` from the parent,
   and `shipit session report` from the child. This contract is fixed.
2. The sessions below it come along, and their root follows.
3. `null` takes the session out again.
4. An unknown or an archived session is refused, as the session and as the parent. So are
   the session itself as its parent, and a loop.
5. A parent that is not a sandbox with the `sessions` grant is refused.
6. What happens to a session that already has a parent, and to the limit on live
   children, is decided in the design, with the reasons.
7. An agent cannot call it.

## Open questions

- None.

## Resolved questions

- 2027-01-01 — What happens to a session that already has a parent, and to the limit on
  live children? The user left both decisions to the implementation, with the reasons in
  the design doc → req 6, [plan.md](plan.md), "A session that has a parent" and "The
  limit on live children".
