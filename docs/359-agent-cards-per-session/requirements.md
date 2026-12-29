---
issue: planning#735
title: Agent cards per session — requirements
description: Switch the session status card and the follow-up action card off for one session and all sessions below it.
---

# Agent cards per session

Requested by the user on 2026-12-29. "Agent cards" are the two cards an agent
writes for the user: the session status card
([docs/303-session-status-card](../303-session-status-card/requirements.md)) and
the follow-up action card that takes its place while the status card is off.

A client that shows the chats itself can lack both cards. Its agents then spend
a write on a card that nobody sees, and a follow-up or a manual step written
there never reaches the user. The global setting `advanced.sessionStatusCard`
does not solve it: it reaches every session, and "off" brings the follow-up
action card.

1. The user's side can switch the agent cards off and on for one session with
   `PUT /api/sessions/:id/agent-cards` and `{ "enabled": false }` or
   `{ "enabled": true }`. The answer is 2xx on success and 404 for an unknown
   session. This contract is fixed.
2. The cards are on until someone switches them off, so nothing changes for a
   session that nobody switches.
3. The value holds for that session and for all sessions under it through the
   parent link: those that exist and those that start later. Switching it on
   again works for all of them too.
4. While the cards are off for a session, its agent gets no card and no notice of
   a missed update in a turn's prompt, neither of the two tools, and neither of
   the two instruction sections. This holds with the global
   setting on and off, and also for an agent process that started before the
   change, from its next turn.
5. While the cards are off, a write to either card is refused, with a message that
   tells the agent to put follow-ups and manual steps where the user's
   instructions say.
6. Only the user's side can switch the cards. A session container and a Compose
   container are refused.
7. A stored card is kept while the cards are off. It does not become stale work
   for the agent, and it comes back when the cards are on again, as in
   docs/303-session-status-card req 23.
8. ShipIt's own page shows no status card for such a session. The session's
   settings say that the cards are off and offer to turn them on, so that the
   user is not puzzled.

## Open questions

- None.

## Resolved questions

- 2026-12-29 — What does ShipIt's own page show for such a session? The user left
  the decision to the implementation, with a suggestion: no card, and a line in
  the session's settings that says it is off and can be turned on there. That
  suggestion is what is built → req 8.
