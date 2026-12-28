# Notice when a restart of ShipIt cuts off a turn

1. When ShipIt starts again after it, or the host, went down while a session's turn was
   running and the turn's agent did not survive, that session shows a visible notice that
   the turn was interrupted by a restart of ShipIt, with the time of the restart.
2. When that session was spawned by another session, the parent gets a short notice in its
   inbox, by the same delivery path as the notice that a child's PR merged, so that a
   coordinating parent learns that its child stopped and did not stop on its own.
3. The parent notice is distinct from other notices about a child, such as the notice that a
   watched child went idle with no PR.
4. ShipIt resumes the interrupted turn by itself only if that is safe: no side effect happens
   twice, and a user's stop and quota limits are respected. If it does not resume the turn,
   the reason is written down.
5. A turn whose agent survived the restart (adopted per docs/240-turn-survives-orchestrator-restart)
   gets no notice.

## Open questions

## Resolved questions

- 2026-12-28 — Should ShipIt resume the interrupted turn by itself? The Ops request left it to
  the fix session's judgement, to be done only if safe and explained if not. Decided against;
  the reasons are in plan.md → *Why the turn is not resumed*.
