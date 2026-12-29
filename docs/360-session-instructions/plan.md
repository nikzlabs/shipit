---
issue: planning#736
title: Session instructions — design
description: One stored text per session, joined to the system prompt last, with a hash of it in the spawn identity.
---

# Session instructions — design

Implements [requirements.md](requirements.md).

## Storage and route (reqs 1, 4, 7)

`sessions.instructions` holds the text, or `NULL`. `SessionManager.get()` returns it as
`SessionInfo.instructions`. The session list does not carry it.

`PUT /api/sessions/:id/instructions` in `api-routes-session-crud.ts` answers
`{ text }`, the text as stored. Outer whitespace is trimmed, as in the global
instructions, so a blank text also removes. It answers 404 for an unknown session, and
400 for a `text` that is not a string, has an unpaired surrogate, or is longer than
50,000 characters, the limit of the global instructions.

The route does not set `containerAccessible`, so `api-container-guard.ts` refuses an
agent container and a Compose container. The dogfood instance (`RUNTIME_MODE=local`) has no
containers, so there an agent's request looks like the user's, as on every such route.

## In the system prompt (req 2)

`buildAgentRunParams` joins ShipIt's instructions, the user's global text and this
text, in that order. Every harness takes its system prompt from that one string, and
every agent process of the session's own conversation starts from it: a typed turn, a
dispatched turn, a retry, a compaction. An ops session gets the text too.

A run of another agent inside the session (`shipit agent run`) gets no system prompt
from ShipIt, so it does not get this text either.

## Processes that already run (req 5)

The system prompt is fixed when a process starts. The run parameters carry a hash of the
text, and the turn executor adds it to the process's spawn identity. The next turn
compares that identity with the session (`releaseResidentOnSpawnChange`). The worker
keeps the identity with the process, so the comparison also works after an
orchestrator restart, with no new field in the worker.

The hash comes from the run parameters, not from a second read of the session, so a
change during the start of a process is seen at the next turn. A session without a text
has the identity it had before this feature, so an update ends no process.

A change through the route also ends the session's process when it is idle
(`releaseIdleResidents`, as for agent cards). An idle process that no runner has taken over
yet after an orchestrator restart is compared at the next turn instead. The same text again
ends nothing.

**Known limits.** A client that needs a change to count at once also sends a chat message.

- **Claude Code** keeps the system prompt that a conversation began with until the
  conversation compacts, also in a new process (planning#705). So in an existing Claude
  conversation a changed text counts from the next compaction.
- **Antigravity** gets its instructions as messages in the conversation, split into parts.
  A changed part is sent again, also when it returns to an earlier text. When a text is
  removed and it filled a part of its own, that part stays in the context until a compaction.
- **A worker from before planning#700** does not report what its process started with. When
  the orchestrator restarts during a turn of such a worker, a change made in that turn is
  not seen at the next one. A change while the process is idle still ends it. The switch for
  agent cards has the same limit.

## Only this session (req 3)

Nothing reads the parent link, and nothing copies the column, so a child session starts
without the text.

**A fork starts without it too.** The client addresses a session by its id and does not
know about the fork. A copy would be a text that nobody updates: the client's next change
or removal reaches only the original session, and the fork would keep following the old one.

## Session settings (req 6)

`session_details` carries the text to the open session's viewers, when they attach and on
each change. Session settings then shows a line with **Show** and **Remove**. There is no
editor: the user's own instructions are in Settings → Instructions.

## Key files

- `src/server/orchestrator/services/session-instructions.ts` — validation, storage, ending the idle process.
- `src/server/orchestrator/session-instructions-key.ts` — the hash in the spawn identity.
- `src/server/orchestrator/session-agent-run-params.ts` — the text in the system prompt.
- `src/server/session/agents/antigravity/instructions-hook.ts` — sends a changed text again on Antigravity.
- `src/client/components/SessionInstructions.tsx` — the line in Session settings.
- `src/server/orchestrator/integration_tests/session-instructions-route.test.ts` — the route, the run parameters, a running process, a child, and who may call it.
