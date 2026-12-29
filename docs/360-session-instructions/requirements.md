---
issue: planning#736
title: Session instructions — requirements
description: A trusted API client gives one session standing instructions that become part of its system prompt.
---

# Session instructions

Requested by the user on 2026-12-29. The system prompt has only ShipIt's own
instructions and the user's global text
([docs/014-system-prompt](../014-system-prompt/requirements.md)), the same for all
sessions. An API client that sends instructions for one session as a chat message
loses them when the conversation compacts.

1. `PUT /api/sessions/:id/instructions` with `{ "text": "..." }` stores the text for
   that session and answers 200. A new text replaces the old one, and an empty text
   removes it. It is accepted before the session's first message, and while the
   agent works. This contract is fixed.
2. The text is in the system prompt of each agent process of that session, after the
   user's global instructions. This holds on every harness that gets a system prompt,
   and also when ShipIt's own agent instructions are switched off. The text survives a
   compaction and a container restart.
3. The text holds only for that session. Sessions started by it do not inherit it.
4. An agent cannot set it.
5. A change reaches an agent process that already runs in the same way as the switch
   for agent cards ([docs/359-agent-cards-per-session](../359-agent-cards-per-session/plan.md)):
   an idle process ends, and a busy one is compared at its next turn. ShipIt adds no
   chat message about the change.
6. The user can see in Session settings that the session has such instructions, read
   them, and remove them.
7. A text of unreasonable length is refused with a clear error. At least 20,000
   characters are accepted.

## Open questions

- None.

## Resolved questions

- 2026-12-29 — What does a fork do? The user left the decision to the
  implementation, with the reason in the design doc. A fork starts without the text:
  [plan.md](plan.md), "Only this session".
