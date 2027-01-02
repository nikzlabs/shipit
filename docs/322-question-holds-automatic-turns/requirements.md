---
issue: planning#630
title: A question holds automatic turns
description: While the agent waits for the user's answer, ShipIt starts no automatic turn on that session, except an idle compaction and the inbox turn.
---

# A question holds automatic turns

From the user's request on 2026-09-30: "if an agent asks a question, it
shouldn't be interrupted by rebase, fix ci, and any other automatic turns".

1. When an agent turn ends by waiting for the user — a question card, or a plan
   that waits for approval — ShipIt starts no automatic turn on that session
   until the user responds.
2. An automatic turn is any turn the user did not start in that session: an
   automatic rebase or conflict resolution, an automatic CI fix, a merge notice,
   a child session's report, a message from a parent session, a finished consult,
   a quota continuation, and any turn of this kind that is added later. Two
   exceptions: an idle compaction ([docs/333](../333-idle-compaction/requirements.md)
   req 12) runs while the agent waits, and does not count as the user's
   response; and the short turn that tells the agent about messages from other
   sessions ([docs/328](../328-session-message-inbox/requirements.md) req 3), or about a
   comment on an issue ([docs/350](../350-issue-event-triggers/requirements.md) req 15),
   runs while the agent waits, does not count as the user's response, and keeps
   the other automatic turns held.
3. The user responds by starting any turn in the session: an answer on the card,
   a plan approval or rejection, or any message they type.
4. Automatic work that comes due while the agent waits is held, not dropped.
   When the user's turn ends without a new question, the held work runs as it
   would have run without the question.
5. The hold stays in effect when the session's container is reclaimed and when
   ShipIt restarts.
6. Work the user starts by hand is not automatic and is not held — for example
   the Sync button or the Fix CI button. A message the user sends or queues never
   waits behind held automatic work.
7. When the agent's own CLI starts a turn by itself while the agent waits for
   the user's answer — for example, a background job it started finishes —
   ShipIt stops that turn as soon as it starts. What the job returned stays in
   the agent's context, so the agent reads it with the user's reply.
8. Held automatic turns are saved in ShipIt's database. A held turn is not lost
   when the session's container is stopped or restarted, or when ShipIt
   restarts; it still runs after the user's reply.
9. A turn that ends by proposing a release waits for the user in the same way as
   a question: the session is marked as waiting, requirements 1–8 apply, and the
   session is not done, nor a scheduled run finished, until the user confirms,
   cancels or sends any other message.
10. ShipIt stores with each message that it put in for an agent by itself that it
    did so, also for one that goes into a running turn, and gives it out with the
    chat's history. This covers every way: restarts, compaction, limits, sign-in,
    timers, the inbox, merges, rebases, background work, permissions, repairs and
    schedules. What a user sends by pressing a button in ShipIt is theirs. Messages
    from before this stay without the mark, and ShipIt's own page can look as before.

## Open questions

None.

## Resolved questions

- 2026-09-30 — Should ShipIt stop a turn the agent's own CLI starts while the
  question waits, or accept it as an exception? The user chose to stop it.
  Recorded as req 7.
- 2026-09-30 — What happens to a held turn when the container is stopped to
  free memory before the user replies? The user: "all such turns should be
  saved in the db, I've had issues with turns getting lost on container
  restart". Recorded as req 8; it covers a ShipIt restart as well as a stopped
  or restarted container.
- 2026-10-19 — Does an idle compaction (docs/333-idle-compaction), which the
  user did not start, wait while a question waits? Holding it until the reply
  is useless, because the prompt cache is cold by then. The user chose to let
  it run as an exception. Recorded in req 2; docs/333-idle-compaction req 12
  carries it.
- 2026-12-22 — A comment on an issue the session is attached to passes the hold as a
  message from another session does. The user accepted this for
  docs/350-issue-event-triggers req 15. Recorded in req 2.
- 2026-11-02 — While a question waits, should messages from other sessions
  (a child's report, a parent's message, a child PR notice) wait for the
  user's reply, or reach the agent? The user saw that child messages no longer
  reached a parent that asked a question, and chose to let all messages pass
  the hold. Recorded in req 2. A stopped scheduled run (docs/324 req 33) still
  holds them.

- 2026-12-25 — Does a release proposal, which waits for the user's confirmation,
  mark the session and hold automatic turns as a question does? The user approved
  the offered follow-up that said so. Recorded as req 9.

- 2027-01-02 — Does the chat history say who put a message in? The user asked for it
  in a follow-up, so that a program that reads the history does not compare texts.
  Recorded as req 10.

Requirements 2–6 spell out the words of the request: "automatic" is
the class requirement 2 lists, and "shouldn't be interrupted" is about *when*
the work runs, so the work is held (req 4) rather than cancelled — the automatic
features stay on.
