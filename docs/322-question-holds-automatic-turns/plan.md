---
issue: planning#630
title: A question holds automatic turns
description: A saved per-session mark, set when a turn ends waiting for the user and cleared when the user starts a turn, gates every automatic turn; held turns are saved in the database.
---

# A question holds automatic turns

Implements [requirements.md](./requirements.md).

## The problem

A turn that ends with a question card or a plan to approve leaves the session
idle, and idle is exactly when ShipIt's automation fires: the runner's `idle`
event re-fires deferred CI fixes and conflict resolutions, the PR poller fires
new ones, and wake-ups (a merged PR, a child's report, a finished consult) are
dispatched straight into the idle runner. Any of them starts a turn under the
open question, and a rebase also holds the session so the user's answer is
refused with "The agent is busy with a system operation".

`runner.awaitingUserAnswer` (docs/303 req 13) already knows that a turn ended
this way, but it is per turn — the next turn resets it — and it is in memory, so
nothing could read it before an automatic turn starts.

## The mark

`sessions.awaiting_answer` (migration in `shared/database.ts`), read and written
through `SessionManager.isAwaitingAnswer` / `setAwaitingAnswer`. On the session row
it survives a reclaimed container and a restart (req 5). `SessionInfo.awaitingAnswer`
carries it to the browser for every session, where it is the "Waiting for your answer"
reason (docs/082-session-status-indicators); each change of the mark broadcasts the list.

- **Set** at turn settlement (`settleTurnFacts` in `turn-executor.ts`), when the
  turn's `awaitingUserAnswer` fact is true — for any turn, including an
  automatic one and a CLI-started one, since each can ask (req 1).
- **Cleared** when a turn that is not automatic starts (req 3): the executor's
  turn start, skipped for a turn adopted after a restart. An automatic turn that
  the user did not write into leaves the mark alone, at its start and its end.
- **Cleared also** at the settlement of a turn that acknowledged a message of the
  user's and did not ask again: the user can answer while an automatic turn, such
  as the inbox turn, runs, and with live steering no turn start follows. The held
  turns go back into the queue just before the drain; after a Stop they wait for
  the user's next turn. A message the agent did not read goes back to the queue,
  and clears the mark when its own turn starts. Accepted limit: a ShipIt restart
  or an account retry inside that automatic turn forgets the acknowledgement, so
  the mark stays until the user's next message.

A turn that has asked takes no more messages (`turnTakesMessages` in
`turn-stop-request.ts`), so a reply sent while it winds down is the next turn and
clears the mark at its start.

Both writes go through `SystemTurnDeps.answerHold` (the `SessionManager`), and
the runner reads it back as `runner.answerHold`. A failed read counts as "not
held", so a closed database cannot freeze the queue.

**A release proposal** (req 9) sets the mark too. The agent has two ways to propose:

- **The marker**: at settlement, when the turn's last `shipit:release` marker is
  `propose` (`endsOnReleaseProposal`). It is read from the text and not from the card,
  which the network flow posts after the drain, when a queued automatic turn could already
  have started. So the mark is also set where no card follows (no remote, or a missing
  notes draft): the agent stopped to wait all the same.
- **`shipit release prepare --prerelease`**: its route posts the card at once, often in
  mid-turn, and saves the mark with it, so a retry, a restart or a turn that is already
  over does not lose it. A reply the agent reads inside that turn clears it at settlement;
  a message sent before the card (`sentBeforeReleaseCard`, by send order) does not.
  `--confirm` itself clears nothing: the user's confirmation already did, and the mark can
  belong to a question by then. So an agent that proposes and tags in one turn, with no
  message from the user, leaves the session marked until the next one.

**Confirm & publish** and **Cancel** both send a message of the user's, which clears the
mark like any reply. Accepted limit: a turn the agent's CLI starts while the previous
turn's flow still runs, right behind a marker proposal, is not stopped; the mark is set
when the proposal's result is handled. And a ShipIt restart forgets that the agent read a
reply inside the turn, so the mark then stays until the user's next message.

Codex can send text after its result, so the text is read once more before the release flow.
Accepted limits there: an automatic turn already queued at the result starts anyway (the flow
then has no proposal text either, so no card is posted), and a late `cancelled` marker leaves
the mark until the user's next message. The same holds when the user restarts the container
and replies while the old runner's flow still waits: that flow can set the mark again. A scheduled run that
the replacement filed as finished in that moment stays finished.

A question the agent writes only in its text sets no mark, also with a `voice_note`: the
session then shows as idle, or as done once its PR merges. So the prompt tells every
session to ask with the question tool (`prompts/skeleton.md`, "Asking the user"). The rule
is a prompt, not a guarantee. The user chose it on 2026-12-24 over marking a turn that ends
on a voice note, and over a background model that reads each final message; both can hold
automatic turns by mistake.

## What is automatic

A dispatch says so with `AgentDispatchOptions.automatic`, carried through
`QueuedMessage`, `SteeredMessage` and `TurnInput`. `AgentDispatchInit` lists
every field, so each dispatch site had to decide (req 2):

| Site | `automatic` |
|---|---|
| `wake-session.ts` — merge notice, child report, consult result, quota continuation | true |
| `app-lifecycle.ts` — CI auto-fix | true |
| `services/secret-block.ts` — credential remediation | true |
| `services/rebase-followup.ts` | true |
| `services/rebase-driver.ts` — conflict resolution turn | true unless the user started the flow (`userStarted`) |
| `services/child-sessions.ts` — a parent's message | true, unless the user delivered it from a proposal card |
| `services/agent.ts` — `POST /agent/dispatch` | the body's `automatic`; the client's preview auto-fix sets it. `fromUser` excludes it |
| typed messages, answers, Fix CI, Create PR, headless and child creation | absent |

### The mark in the chat history (req 10)

A user message in `GET /api/sessions/:id/history` has `fromShipIt: true` when ShipIt put it
in by itself. The field is absent on every other message, and on those from before the
column `messages.from_shipit`.

`automatic` cannot be that mark: a turn for a message that the user approved is not
automatic, and a schedule's first prompt is the session's own task, which no hold applies
to. So `AgentDispatchOptions.fromShipIt` is a field of its own. `prepared-dispatch.ts` sets
it on every automatic dispatch that is not a page's or another agent's text
(`isFromShipIt`), so a new automatic site needs nothing. A steer keeps it in
`SteeredMessage`, through a restart and back into the queue when the agent refuses it.

| What | `fromShipIt` |
|---|---|
| Every wake (`wake-session.ts`): the agent's own restart, a provider limit or sign-in or temporary error that passed, a due timer, the inbox, the session's merged pull request, a finished consult, stopped background jobs | yes |
| Notices steered into a running turn: timers, the inbox, a waiting permission | yes |
| CI auto-fix, credential removal, the turn after a rebase, the turn after a compaction, the browser's preview auto-fix | yes |
| Conflict resolution | yes, unless the user started the flow |
| First prompt of a scheduled run that came due, and of a session that an issue rule started, also when it is sent again after a restart | yes |
| Run now, Fix CI, Create PR and every other button; typed messages and answers; `fromUser`; headless creation | no |
| A message of an agent-built page, and a child session's first prompt | no: ShipIt did not write them. `agentInterface` and `messageOrigin` name the source, except for a detached child |

Without a message, so without a mark: a compaction's own turn, a retry of a turn (sign-in,
another account), a turn that the CLI starts by itself, and the notices that ShipIt puts
before the prompt of another message.

The preview auto-fix is the one automatic trigger that runs in the browser
(`hooks/useAutoFix.ts`). It now sends `automatic: true` and adds no optimistic
bubble, so a held fix does not show as the user's own message under the
question.

## The gates

1. **Dispatch admission** (`dispatchOnRunner`): an automatic dispatch that meets
   the mark is saved (below), or refused for a `whenBusy: "refuse"` caller
   (req 1, 4). The saving sits in `enqueueOrRefuse`, the one exit every busy
   gate shares, so automatic work stopped by a running turn — the question
   winding down, a CLI turn being stopped — is saved too, not queued in memory. While a turn runs, automatic work is not steered into it
   once the turn has asked (`runner.awaitingUserAnswer`), so it queues instead.
   A Stop empties the queue — the Stop button's meaning. A question also
   interrupts the CLI, and used to discard the queue the same way, dropping
   even a reply the user typed as the card appeared. A question's own
   interrupt leaves the queue alone: the drain goes on to the take below,
   which runs the user's own entry and holds the automatic ones (req 3, 6). A
   Stop the user presses as the question lands still empties the queue.
   Changed 2026-10-12 by `docs/330-stop-returns-queued-messages`: the Stop
   empties the queue itself (`interruptAgentTurn`), which a question's
   interrupt does not go through, so no drain tells the two apart any more;
   and a message of the user's goes back into the input box.
2. **Queue take** (`takeRunnableQueuedTurn`): while the mark is set, every
   automatic entry in the queue — one that queued behind the asking turn — is
   saved and leaves the queue, and the first entry the user queued is taken.
   Every drain, `releaseQueuedTurn` and the dispatch setup-failure recovery take
   through it (req 4, 6). Once released, a restored held turn still lets a
   message the user queued meanwhile go first.
3. **Remediation** (`AutoRemediationManager`): a held session defers exactly as
   a running one does, before any runner is created, so no container boots
   for it, and again after the awaits just before the attempt is claimed, since
   a turn can end on a question in between. The `idle` event after the user's
   turn re-fires it. This covers the CI auto-fix and the conflict auto-resolve;
   `runAutoResolveAttempt` checks once more before it touches the tree.
4. **Wake-ups** (`wake-session.ts`): a merge notice, child report, consult
   result or quota continuation for a session that is waiting is saved at once,
   without restoring its workspace or booting a container, and merge-watch counts
   a saved delivery as in flight so its retry loop does not spend attempts on it.
   The inbox turn (docs/328) is the exception of req 2: `startOrRefuse.passesQuestionHold`
   lets it start while a question waits, and the matching admission lets it pass the
   dispatch gate. It is automatic, so it keeps the hold. A stopped run still refuses it.
5. **The agent's own turns** (`agent-listeners.ts`, req 7): a turn a resident CLI
   starts by itself — a background job of its own finishing — is interrupted as
   soon as it is adopted while the mark is set. It ends as the question did,
   still waiting (`awaitingUserAnswer`), so its queue is kept; what woke the
   agent stays in its conversation for the user's reply.
6. **Rebase flow**: a conflict-resolution turn that ends by asking the user
   stops the flow and aborts the rebase, with the abort notice, instead of
   sending another resolution prompt. This holds for the manual Sync too: its
   own turns are the user's, but the next prompt would still land on the
   question.

Work the user starts by hand passes every gate and clears the mark when its
turn starts (req 6): Fix CI is a plain dispatch, and a rebase flow the user
started — the Sync button, or **Retry** on the auto-resolver — carries
`userStarted`, so its resolution turns are not automatic. Retry reaches the
resolver as `handleTransition(…, { byUser: true })`, which skips the hold; a
Retry that has to wait keeps that origin on the resolver's state until it fires.

## Held turns are saved (req 8)

A held automatic turn is a row in `held_turns` (`SessionManager.holdTurn`,
`heldTurns`, `forgetHeldTurn`, `hasHeldDelivery`), never an entry in a runner's
memory queue, so a stopped or restarted container — whose runner goes with it —
and a ShipIt restart cannot lose it. Its completion callback lives only as long
as the process, as its caller does.

- **Saved** by the dispatch gate, the queue take and the wake path. A second
  hold of the same turn or the same delivery keeps its one row.
- **Restored** when a turn the user started begins (`restoreHeldTurns`, next to
  the clear): the rows go back into the queue behind what the user queued
  (req 6), each carrying its `heldId`, and run when that turn ends. If it ends on
  a new question, the take saves them out again.
- **Forgotten** when the turn starts (`TurnInput.heldId`, deleted in
  `executeAgentTurn`) — not when it leaves the queue, since a compaction
  prelude puts it back and a restart in between would lose it. A dispatch whose
  setup fails forgets it too: its caller is told, and owns any retry.
- A runner that goes away while they are back in its queue does not settle them
  (`withoutHeldEntries`); their rows bring them back at the next user turn. A
  Stop, or cancelling one from the queue, discards it with its row
  (`forgetHeldEntries`) and settles it as dropped
  (`docs/330-stop-returns-queued-messages`: a cancelled entry was not settled
  before).
- After a restart the callback is gone. A merge notice gets its settlement back
  from `rebindDelivery` when it is restored, so the watch is marked delivered and
  its retry loop does not send it again. merge-watch counts a saved delivery as
  in flight; nothing else asks.

The accepted cost: after a restart that lands between the reply's start and its
end, the rows come back at the user's next turn rather than at once.

## Key files

- `src/server/orchestrator/sessions.ts`, `src/server/shared/database.ts` — the mark and the `held_turns` table.
- `src/server/orchestrator/held-turns.ts` — save, restore and forget, all failing open.
- `src/server/orchestrator/wake-session.ts`, `merge-watch.ts` — wake-ups saved without booting.
- `src/server/orchestrator/ws-handlers/agent-listeners.ts` — the CLI's own turn stopped.
- `src/server/orchestrator/turn-stop-request.ts` — a user Stop told apart from a question's interrupt.
- `src/server/orchestrator/ws-handlers/misc-handlers.ts` — cancelling a queued held turn forgets its row.
- `src/server/orchestrator/turn-executor.ts` — set at settlement, clear at a user turn's start.
- `src/server/orchestrator/session-runner.ts` — `automatic` option, `answerHold`, the dispatch gate.
- `src/server/orchestrator/queue-drain.ts` — the take.
- `src/server/orchestrator/release-markers.ts`, `api-routes-github.ts` — a release proposal (req 9).
- `src/server/orchestrator/auto-remediation-manager.ts` — the remediation gate.
- `src/server/orchestrator/services/rebase-driver.ts` — stop after a question.
- `src/server/orchestrator/prepared-dispatch.ts`, `chat-card-persistence.ts`, `chat-history.ts` — `fromShipIt` (req 10).
- `src/client/hooks/useAutoFix.ts`, `src/client/utils/dispatch-agent-message.ts` — the browser's automatic dispatch.
