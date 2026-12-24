---
issue: planning#727
title: Session timers and the list of armed wakes
description: An agent can wake its own session at a time or after a while, and the box above the input lists everything that is armed, each with a way to disarm it.
---

# Session timers and the list of armed wakes

From the user's request on 2026-12-24: "let's design shipit timers: an agent
should be able to wake itself up at a certain time or after a certain duration.
They should be visible in the UI, in the "subagents" panel. While at it, let's
also show "notify on merge" arms there and others, all in a consistent way with
an ability for the user to manually disarm them there. The arming cards in the
chat would stay, and the timers would get a card, too."

Design: [`plan.md`](./plan.md). Visual reference: [`mockup.html`](./mockup.html).

1. An agent can set a timer that wakes its own session at a certain time.
2. An agent can set a timer that wakes its own session after a certain duration.
3. The user sees the armed timers of a session in the box above the chat input
   that lists its sub-agents.
4. The same box shows the session's armed "notify on merge" watches.
5. The same box shows the other things that are armed in the session. The first
   open question asks which ones.
6. All armed things in the box look and work the same way.
7. The user can disarm each of them by hand in the box.
8. The cards that the chat shows today when something is armed stay.
9. Setting a timer shows a card in the chat too.

## Open questions

- **Which "others" does the box show (req 5)?** Found in the code: a watch on a
  child session's pull request (`notify-on-merge <id>`), a merge that the agent
  asked for (`gh pr merge --auto`), auto-merge that the user switched on, a
  resume that ShipIt planned after a quota limit, and an issue whose comments
  wake the session.
- **What happens to the harnesses' own timers?** Claude Code can set timers that
  ShipIt neither shows nor can disarm, and that die with the container.
- **What happens when a timer is due while a turn runs?**
- **Are these smaller defaults right?**
  - A timer fires once. To repeat, the agent sets a new one.
  - A session can have several timers, with no limit on their number or length.
  - The agent sets a timer without asking. The user sees the card and can disarm.
  - Timers of one session that are due together start one turn.
  - A timer that was due while ShipIt was down, or while the session's container
    was stopped, fires as soon as possible, and tells the agent how late it is.
  - While a question waits for the user, a due timer waits too, as other automatic
    turns do (docs/322-question-holds-automatic-turns req 1).
  - Archiving the session disarms its timers. Stop does not.
  - A session with an armed timer is not listed as done, and does not show
    "Waiting for your input".
  - When the user disarms something, the agent learns of it with its next turn. No
    turn starts for it. For an armed merge this changes
    docs/343-agent-merge-cancel-notice req 2, which starts one.

## Resolved questions

None yet.
