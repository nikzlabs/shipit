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
5. The same box shows the other things that the agent armed in the session: a watch
   on a child session's pull request, and a merge that it asked for with
   `gh pr merge --auto`.
6. All armed things in the box look and work the same way.
7. The user can disarm each of them by hand in the box.
8. The cards that the chat shows today when something is armed stay.
9. Setting a timer shows a card in the chat too.

10. A harness's own timers stay available. Agents are told to prefer ShipIt's.
11. A timer that is due while a turn runs reaches the agent in that turn.
12. A timer fires once. To repeat, the agent sets a new one.
13. A session can have several timers. Neither their number nor their length is
    limited.
14. The agent sets a timer without asking the user first.
15. Timers of one session that are due together start one turn.
16. A timer that was due while ShipIt was down fires late, and says so.
17. While a question waits for the user, a due timer waits too.
18. Archiving a session disarms its timers. Stop does not disarm the ones that
    wait.
19. A session with an armed timer is not listed as done, and does not show
    "Waiting for your input".
20. When the user disarms something, the agent learns of it with its next turn. No
    turn starts for it.
21. The details of an armed thing link to what it is about: the pull request, and
    the child session.
22. A watch on a child's pull request says which pull request it waits for. When the
    child has no open pull request, the line says so, and it is marked as a warning
    while no agent works in the child, because nothing fires until the child gets more
    work.

## Open questions

None.

## Resolved questions

- 2026-12-24 — *Which "others" does the box show?* Offered: what the agent armed;
  everything that can act later (also auto-merge that the user switched on, a planned
  resume after a quota limit, issues whose comments wake the session); or only timers
  and notify on merge. The user chose "What the agent armed". Carried by req 5.
- 2026-12-24 — *What happens to Claude's own timers, which ShipIt cannot see?* Offered:
  switch them off, which breaks Claude's `/loop` command, or keep them and prefer
  ShipIt's, with the cost that "a hidden timer can still wake a session". The user chose
  "Keep them, prefer ShipIt's". Carried by req 10.
- 2026-12-24 — *What happens when a timer is due during a turn?* Offered: right after the
  turn, or into the running turn, with the cost that "it can be pulled off its current
  work, and not every harness can take a message mid-turn". The user chose "Into the
  running turn". Carried by req 11. Where the harness cannot take one, the timer comes
  after the turn.
- 2026-12-24 — *Are nine smaller defaults right?* The user chose "Accept all". Carried by
  reqs 12 to 20. The offer named that the last one changes
  docs/343-agent-merge-cancel-notice req 2, and offered a limit on how often an agent can
  wake itself; the user did not take the limit.
- 2026-12-27 — The user, about the details of a watch on a child's pull request: "PR
  arming and other actions with PRs should give a link to the PR. In general there
  should be links to the context where applicable." Carried by req 21; the notices and
  the other cards that name a pull request or a session link to it too.
- 2026-12-28 — Req 22. The line of a watch on a child read "PR of “…” · child session ·
  merged or closed" for a child that had merged its pull request and gone idle. The user
  read it as a pull request about to merge, and waited two hours. The Ops session that
  diagnosed it asked that the line name an open pull request, and otherwise show that the
  watch waits for the child's next one and flag it when the child is idle.
