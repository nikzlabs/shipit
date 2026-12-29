---
issue: planning#735
title: Agent cards per session — design
description: One stored flag, read up the parent chain, and one card mode (status, actions or none) that every place reads.
---

# Agent cards per session — design

Implements [requirements.md](requirements.md). The cards themselves are
[docs/303-session-status-card](../303-session-status-card/plan.md).

## One flag, read from the parents (reqs 2, 3)

`sessions.agent_cards_off` is 0 for every session until the route sets it. It is
never copied to a child. `SessionManager.agentCardsOffBy(id)` walks up
`parent_session_id` and returns the nearest session whose flag is set, so a
child that starts later, or a grandchild, needs no write of its own.

- **Any session above that is off wins.** Switching a child on while its parent is
  off clears only the child's own flag, and the child stays off. A child's "on"
  that overrode the parent would break req 3 the next time the parent is switched
  off.
- **An archived parent still counts**: its row stays.
- **Only the parent link counts.** A fork and a session started with `--detached`
  have no parent link, so they start with the cards on.

## One mode (reqs 4, 5)

`agentCardMode(deps, sessionId)` (`agent-card-mode.ts`) is the only place that
combines the flag with the global setting:

| Mode | When | Tool | Prompt section |
|---|---|---|---|
| `none` | the flag is set here or above | neither | neither |
| `status` | otherwise, setting on | `session_status` | `session-status.md` |
| `actions` | otherwise, setting off | `propose_actions` | `propose-actions.md` |

Each place that read the setting for a session now reads the mode: the turn's
prompt block, the turn's settlement, the run parameters, the two write routes and
the card read, and the scheduled runs.

**Tools.** The run parameters carry `agentCardsOff`, and `shipitToolSpec` takes
the offer tool out of each harness's list and out of Claude's allowlist. It is a
second field beside `sessionStatusCard` because the worker in a running container
can be older than the orchestrator. An older worker ignores it and offers
`propose_actions`, which the route then refuses, until the container is replaced.

**Agent processes that already run.** The tools and the prompt are fixed when a
process starts. The switch ends the idle ones of each session whose mode it
changed. One that is in a turn, or has background work, is compared at its next
turn (`releaseResidentOnStatusCardChange`): the record of a spawn holds the mode,
and the worker reports it back after an orchestrator restart. A one-shot process
is left alone, because it commits its turn when it exits and serves no later one.

**A turn under way.** A turn that runs at the switch keeps its tools, and the write
routes refuse. They read the mode again just before the write, because they wait
for git in between. A retry of that turn starts a new process, so its prompt loses
the card block (`dropStatusContextFromPrompt`). The same goes for a turn that still
waits for its container: a client can create a session and switch the cards off
before the first prompt goes in.

**Limits**, which the global setting has too:

- Claude Code sends the system prompt that a conversation began with until the
  conversation compacts, also from a new process that is given another one (probes
  in planning#705). So the old section can stay in the model's context until then.
  The tools and the card in the prompt go regardless.
- When background work ends, an agent process can start a turn by itself. That
  turn has the tools the process started with, and the routes refuse.

## The stored card (req 7)

While the mode is not `status`, the settlement does not touch the card, as with
the global setting off. Switching on marks the card stale in the same write as the
flag, in each session that comes back. A turn that started with the cards off is not
asked for an update, also when they come on before it ends. An ask for a missed update that was open
before the switch is still open after it, and none is added for the turns between.

A scheduled run has no manual steps to show while its cards are off, so they
neither keep the run unfinished nor call for the user in the sidebar.

## The route (reqs 1, 6)

`PUT /api/sessions/:id/agent-cards` in `api-routes-session-crud.ts`. It does not
set `containerAccessible`, so `api-container-guard.ts` refuses an agent container
and a Compose container. It answers `{ enabled, offBy }`: `enabled` is what was
sent, and `offBy` names the session whose flag still holds here, or is `null`.

## ShipIt's own page (req 8)

`session_details` carries `agentCardsOffBy` (id and title) to the open session's
viewers, also when a session above it is switched. With it set, the conversation
renders no status card. **Session settings** shows the line "Agent cards are off"
with a **Turn on** button. When the switch is above this session, the line names
that session and the button switches it, because nothing else would turn this one
on. With several switches off above, the line then names the next one. There is no
control to switch the cards off here: nobody asked for one, and for the user of
this page the card is useful.

Follow-up action cards that are already in a conversation stay.

## Key files

- `src/server/orchestrator/agent-card-mode.ts` — the mode and the refusal text.
- `src/server/orchestrator/services/agent-cards.ts` — the switch and its effects.
- `src/server/orchestrator/sessions.ts` — `agentCardsOffBy`, `setAgentCardsOff`.
- `src/server/orchestrator/agent-instructions.ts` — the third set of variants.
- `src/server/orchestrator/resident-spawn-guard.ts`, `session-status-spawn-record.ts` — processes that already run.
- `src/server/session/mcp-tool-spec.ts` — the tool lists.
- `src/client/components/SessionAgentCardsOff.tsx` — the line in Session settings.
- `src/server/orchestrator/integration_tests/agent-cards-route.test.ts` — inheritance, both global values, a resident process across a change, and who may call the route.
