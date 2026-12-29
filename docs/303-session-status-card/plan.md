---
issue: planning#550
title: Session status card — design
description: Behind a setting, one agent tool carrying status, needs-you and persistent offered actions; one session-record column; one element at the end of the conversation, just above the composer; a ShipIt-started follow-up turn when a turn ends without an update.
---

# Session status card — design

Implements [requirements.md](requirements.md), cited as `(req N)`. Remaining
work: [checklist.md](checklist.md). The review history is on planning#550;
choices the human did not make are listed under "Agent decisions" at the end.

## Setting (req 21–23)

One declaration in the settings catalogue
(`src/server/shared/settings-catalogue/global-settings.ts`, the
`defineSetting` shape of `advanced.enableSubAgents`):
`advanced.sessionStatusCard`, tab `advanced`, scope `global`,
`bool({ default: false })`, label "Session status card", description: an
agent-written card just above the composer with the session's status, what
needs you and the offered follow-up actions; while on, the agent offers
actions through that card instead of the follow-up-actions card.

The flag gates one point per surface. Off is today, byte for byte. A session can
also have neither card: [docs/359-agent-cards-per-session](../359-agent-cards-per-session/plan.md)
turns both off for a session and all below it, and the code reads one card mode
(`agent-card-mode.ts`) instead of this setting alone.

| Surface | On | Off |
|---|---|---|
| Agent tools | `session_status`; no `propose_actions` | `propose_actions`; no `session_status` |
| Prompt | the "Session status" section | the "Proposing optional follow-up actions" section |
| Turn settlement | freshness mark and the ask run | both return at once |
| Client | `SessionStatusCard` rendered | not rendered; transcript action cards as today |

**Reaching the agent.** The flag rides the per-turn run params and becomes
`SHIPIT_SESSION_STATUS_CARD=1` in the agent's spawn environment, as
`SHIPIT_AUTO_CREATE_PR` does (`src/server/session/agents/claude/process.ts:243`).
The tool list is chosen from it in three places, all of which must see it:
`writeMcpConfig`'s context (`src/server/shared/types/agent-types.ts:428`,
forwarded by `src/server/session/mcp-config-controller.ts:23`), each of the
five adapters' `SHIPIT_MCP_TOOLS` strings, and Claude's own tool allowlists
(`process.ts:148`, `:436`). The tool itself is registered in the bridge's
registry (`src/server/session/mcp-shipit-bridge.ts:17`); an id absent there
is filtered silently at line 41.

**Resident agents.** A spawn variable does not reach a process that outlives
its turn: the reuse path sends the next message to the resident process and
builds no run params (`turn-executor.ts:1026`; Claude's own shortcut at
`agents/claude/adapter.ts:382`). Two mechanisms bring residents in line, and
the first is the main one: the setting can only change through a running
orchestrator, so the **save hook itself** (`onSessionStatusCardToggled`, fired
in both directions) retires every idle resident at the toggle — including one
adopted after a restart, which has no recorded value to compare. A session that
is mid-turn is left alone, because killing its process would lose the turn; it
is caught by the **second** mechanism when its next interactive turn starts:
`buildAgentRunParams` records the value each spawn carries
(`session-status-spawn-record.ts`, the one place the value is decided, so every
spawning path writes it), and `releaseResidentOnStatusCardChange`
(`ws-handlers/agent-execution.ts`) retires a resident whose record disagrees
with the setting. A *dispatched* turn makes its own reuse decision
(`dispatched-turn.ts`) and calls the same helper on the same comparison, reading
the mode through `SystemTurnDeps.agentCardMode`, so a session that was
mid-turn at the toggle is brought in line whichever kind of turn comes next. A
toggle therefore applies from the next turn on every harness.

**Re-enable (req 23).** A save hook for the key (`services/settings.ts`,
`SAVE_HOOKS`, the `advanced.autoFixCi` pattern) runs on false → true: every
stored card is marked stale, and each write reaches that session's open viewers
(`session_details`, below), so the earlier card reappears at once, marked, and the
next turn refreshes it. Off hides the
card and changes nothing stored.

**Prompt.** One variant of the system prompt per card mode, all rendered once at module
load and picked per turn by the flag — the prompt-cache contract of the
`prompt-architecture` skill, unchanged.

## Shape

| Piece | Precedent |
|---|---|
| Agent tool `session_status` | `propose_actions` (`src/server/session/mcp-tools/propose-actions.ts`), which it stands in for while the flag is on |
| Session-record column, sent on the session's own socket (`session_details`) | `agent_goal` (docs/154, `services/agent-goal.ts`) |
| Last element of the scrolling conversation | the trailing rewind point at the end of the `contentRef` element in `src/client/components/MessageList/MessageList.tsx` |
| Standing text in a turn's prompt | the `agentPrefix` notices (`ws-handlers/agent-execution.ts`, `dispatched-turn.ts`) |

Nothing enters the transcript at all, so none of the persisted-card machinery
(`emitChatCard`, `CARD_MESSAGE_FIELDS`, history rehydration) is involved.

## The tool (req 4, 5, 16–18)

`session_status`, id and name both `session_status`, in
`src/server/session/mcp-tools/session-status.ts`. Arguments, validated in
`src/server/shared/session-status-validation.ts`:

| Field | Limit | Meaning |
|---|---|---|
| `lastTurn` | optional, plain prose, ≤ 400 chars; **not a delta** — an accepted call that omits it CLEARS the stored line (req 31) | One or two sentences on what the agent did in the turn that is ending, or the direct answer when the user asked something. |
| `status` | optional, markdown, ≤ 2000 chars, advertised as 1800 (req 49); omitted: unchanged; required while no card is stored | What the session is about, how far it got, whether it is done or ready to merge, and agent work not yet started. The whole session, not the last turn. Markdown, so it may carry a short list (req 27). |
| `needsYou` | optional repeated field: a list of strings, each ≤ 1000 chars (req 45), at most 10; omitted: unchanged; `[]`: cleared (req 27) | One entry per decision or hand action only the user can take. Empty when nothing. |
| `actions` | optional list; each item `id`, `label`, `description`, `defaultChecked?`, `payload` (≤ 4000 chars), `description` ≤ 1000 chars (req 45) — the `propose_actions` item shape, validated by `validateActionItems`, extracted from `propose-actions-validation.ts` and shared. `description` is REQUIRED here (req 26) and stays optional for `propose_actions`, so the rule is `requireOfferDescriptions` (`shared/session-status-offers.ts`), applied by the tool and by the route on the validated items rather than by the shared item validator, which serves both tools | Agent work the user approves with a click. |
| `replaceActions` | optional boolean, default false | `false`: add the given items to the offered list. `true`: the given list becomes the offered list; an empty list clears it. |

An empty `actions` is valid only with `replaceActions: true`. There is no
count limit on offers (req 18); the length limits are the concision (req 2).

**Confirming (req 14).** A call with no arguments changes nothing and marks
the card current: it is the agent saying the card still holds. Every field
is a delta on the stored card — omitted means unchanged — so a partial call
("only `needsYou` changed") is the same mechanism. A bare call on a session
with no stored card is refused with a message asking for `status`. Every
accepted call, bare or not, sets the turn's `statusUpdated` and bumps
`writeSeq`.

**`lastTurn` is the one field that is not a delta (req 31).** It names the turn
that is ending, so carrying it into the next write would make it describe a turn
that is over — the misleading state req 31 rules out. Every accepted call
therefore rewrites it or clears it, the bare confirming call included: a
confirmation says the *session* still holds, and it is not a claim about a turn.
The rule lives in `recordSessionStatus`, which reads `write.lastTurn` instead of
falling back to the stored one, and the prompt and the tool description both
state it, because an agent that expects delta semantics everywhere would
otherwise drop its own line by accident. The section is also hidden while the
card is stale — a presentation rule in the card, not a write: a stale card's
status is still roughly true of the session, while its turn line is by then one
turn behind, which req 31 says is worse than none.

**Offer identity and reconciliation (req 17).** Every stored offer carries a
server-assigned `offerId`. On any write, an incoming item that equals a
stored one — same `id`, `label` and `payload` — keeps that offer's `offerId`,
`offeredAt`, provenance and `takenAt`; an item whose `id` matches but whose
label or payload changed replaces it with a new `offerId`, untaken; a new
`id` is a new offer. So a replacement that repeats a taken offer unchanged
keeps it taken, a changed offer arrives as a fresh unselected item, and a
submit composed before a change removes or marks nothing (the checkbox, the
submit and the mark all use `offerId`). The agent's `id` is a name, not the
identity; `propose_actions` ids are unique only within one card
(`propose-actions-validation.ts:53`).

**Call path.** Tool → worker `POST /agent-ops/session-status` (a `relay` line
in `agent-ops-routes.ts`) → orchestrator
`POST /api/sessions/:sessionId/session-status` (`containerAccessible: true`,
`api-routes-session-status.ts`). The route validates, captures `branch` and
`headSha` for the offers it creates (as `api-routes-propose-actions.ts` does),
persists (which sends the card to the open viewers), sets the turn's `statusUpdated`, and answers with one
line saying the card is on screen, followed by the offered list with each
item's taken state, so the agent can keep or replace offers knowingly. It reads
`runner.turnEpoch` before the provenance and persist awaits and sets
`statusUpdated` only if it still matches: a stop and a successor turn can land
inside those awaits, and the credit for a write belongs to the turn that made
it. The route refuses while the setting is off, as `propose-actions` refuses
while it is on, so neither card can be written from the other side of a toggle.

## Storage (req 10)

- `sessions.session_status` column, JSON
  `{ lastTurn?, status, needsYou?: string[], actions: OfferedAction[], fresh, writeSeq }`;
  `OfferedAction` is the item plus `offerId`, `offeredAt`, `branch?`,
  `headSha?`, `takenAt?`. Migration via `addSessionColumnIfMissing`
  (`database.ts`).
- `writeSeq` increments only on an accepted agent `session_status` call, a
  bare confirmation included. Freshness marks and
  taken marks change the record but not `writeSeq`; it is the guard the
  settlement step uses to tell "a later turn wrote" from its own mutations.
- `SessionInfo.sessionStatus?: SessionStatus` (`domain-types/session.ts`),
  read in `sessions.ts` `fromRow`, written by `SessionManager.setSessionStatus`.
- `services/session-status.ts`: `recordSessionStatus` (any accepted agent
  call: merges the given fields into the stored card, bumps `writeSeq`,
  sets `fresh: true`), `markSessionStatusStale(sessionId,
  ifWriteSeq)` (no-op when `writeSeq` moved), `takeOfferedActions(sessionId,
  offerIds)` (stamps `takenAt`; an unknown `offerId` marks nothing). Each runs
  inside `runStatusExclusive`, a queue of its own from `createKeyedQueue`
  (`services/keyed-queue.ts`).

**Delivery.** The card is NOT on the session lists (`SessionListRow`): every tab
receives `session_list` again on each change, and a card with a few offers is
3–8 KB per row, 85–93% of the frame. Measured with realistic rows: 50 sidebar
sessions with one-offer cards made a 188 KB frame, 27 KB without the cards. Only
the open session's viewer reads it, so it travels on that session's WebSocket as
`session_details` (`{ sessionId, sessionStatus, agentGoal }`, the goal of docs/154
with it): `route-registry.ts` sends it when the session activates — after the
runner's attach frames, because clients (the integration tests above all) read the
first frame on connect as the runner being ready, and also on the failed-restore
and archived paths, which attach no runner, so a lost workspace does not hide the
card — and again each
time `SessionManager.setSessionStatus`, `setAgentGoal` or `markRewound`
reports a write through `onDetailsChanged` for the connection's active session.
Each send reads the record when it is sent, on one socket, so the last frame to
arrive is the newest; the attach send and the change sends cannot reorder the way
two channels could. The client keeps the details by session id
(`sessionDetails` in `session-store.ts`) and drops them on a switch, so a session
never shows a copy left from an earlier visit. Every viewer, a reload, a switch
and an orchestrator restart still show the same card with no extra request. A
session that is not on the sidebar list (archived, or an older done one) now shows
its card too; while the card rode the list rows, it had none.

**Lifecycle.**

- New session: no card until the first write (req 22).
- Rewind: keep status and offers, mark stale. After a rewind the card may
  describe work that is gone; "Stale" says so. The mark lives inside
  `SessionManager.markRewound`, beside the shown goal's clear on a chat rewind,
  which every in-place rewind calls. The write reaches the open viewers like any
  other, so a viewer cannot keep a card that reads current. ShipIt never clears
  the stored conversation (`docs/007-threads-checkpoints` req 2), so there is no
  reset left to mark.
- Fork (`forkSession`, `session-fork-merge.ts`): copy the parent's card,
  marked stale. It is the fork's starting point.
- Archive: the row keeps the column; restore brings the card back.
- Toggle: see "Setting".
- Dismissal: the composer is the control (CLAUDE.md §5). "Drop the retry
  idea" is a message; the prompt tells the agent to answer with
  `replaceActions`, and to drop taken offers the same way once done.

## Turn settlement (req 11–15)

**One flag on `TurnAccumulator`**, `statusUpdated`, set by the route on
every accepted call — a bare confirmation included — and reset with the
accumulator at turn start (`session-runner.ts:452`, reached by
interactive, dispatched and adopted turns: `turn-executor.ts:169`,
`dispatched-turn.ts:307`, `agent-listeners.ts:145`). A question has a flag of its own since req 38,
`awaitingUserAnswer`, set from the tool blocks themselves — Claude's native
`AskUserQuestion`, the MCP `ask` tool (the worker synthesizes the tool_use in
`session-worker.ts` `registerAskEndpoint`) and `ExitPlanMode`. It replaces
`wasInterrupted` in the settlement, which latches on those AND on the Stop button and a
`killAgent`: a stopped turn did the session's work, so req 38 asks it for the card. It
is also read from the blocks rather than from the interrupt because non-streaming
`ExitPlanMode` ends its turn without one.

**The facts are taken at settlement, after any adoption handover and before the
drain.** `settleTurnFacts` runs at the head of the terminal sequence, before the
post-turn hold and outside `postTurnStep`, so it may not throw: its status read
is guarded and skipped entirely while the setting is off, or a failed read would
abandon the commit behind it (invariant 3). It runs *after* `await
rearmInFlight`, because a turn adopted there owns the path it landed on and the
predecessor's snapshot would be discarded by the re-arm. And it reads a separate
`sawOwnResult`, not `receivedResult`, which adoption deliberately keeps from the
predecessor: a crashed adopted turn produced no result of its own to judge.

`wasInterrupted`
and the accumulator are runner state that the drained successor resets
(`session-runner.ts:448`), and the successor starts before the network
post-turn work and `idle`. So a helper `settleTurnFacts()` runs first thing
on each of the four terminal paths CLAUDE.md invariant 2 names — the clean
`agent_result`, the abnormal `done`, the adapter `error`, the failed auth
heal (`turn-executor.ts:223`, `:524`) — before their `drain` step, and
adoption resets it where it resets the other memoized work
(`turn-executor.ts:756`). It does two things at once:

1. Copies `{ statusUpdated, awaitingAnswer, receivedResult, harnessCommand, postTurn,
   writeSeq }` into an executor-local snapshot.
2. If the turn is not a `harnessCommand` (req 36), calls `settleSessionStatusCard`
   — immediately, so the card never reads as current between a missing update and the
   end of the network flow. The guard makes it a no-op if a later turn already wrote.

**The ask decision** (req 38) is made in the same step, from the snapshot alone, and
written to the card as `nudgePending`. `shouldCarryStatusNudge` says **no** on exactly
four turns: one that wrote the card; one that ended with a question card or a plan to
approve (`awaitingAnswer`, req 13); one that crashed; and one the harness answered by
compacting (`harnessCommand`, req 36).

A turn that only answers a question (req 46) is none of the four, on purpose: it is
told in the prompt that it needs no call (`prompts/session-status.md` and both card
texts), and it settles as a miss — stale, and asked about next turn. No code detects
it. The prompt text is what fixes the answer that opus-5-5 otherwise never wrote
(planning#617). The sentence is the last line of `status-card-reconcile.md`, the exact
position that was benchmarked: it is part of what to do about the card, so the block
still closes on that instruction (req 39). The `session_status` tool description names
the same exception, so the tool does not contradict the prompt.

"Crashed" is `!receivedResult && !userStopped`, not `!receivedResult`. `wasInterrupted`
latches on the Stop button and on `killAgent` and a crash does not, so it is what
separates a turn the user ended — which did the session's work — from one that fell over.
A harness that answers a stop by exiting rather than by a result would otherwise take the
crash exemption, and a test that stages the stop *with* a result cannot fail on it.

A **driver-owned turn** (`postTurn: "none"`) is deliberately not a fifth exemption. It
does real work and its card IS marked stale, so its ask is recorded like any other; the
block simply does not ride such a turn, so the ask waits on the card. Withholding it was
about not starting a turn inside the git driver's interval, and there is no turn to start.

The record of the ask is on the card, so a turn ShipIt composes no prompt for — a
driver-owned turn, an adopted CLI-started turn, a verbatim `/goal` command — defers it to
the next turn that has one rather than losing it. **Only an accepted call clears it**: a
turn that records no ask of its own leaves an outstanding one standing, or an exempt turn
arriving next would drop an ask that never reached the agent.

Everything else the old decision weighed is gone with the nudge turn, and this is the
whole of what req 38 changes in behaviour. Each of those gates existed because a nudge
**spent a turn and replaced the resident process**: a steer or a queued prompt (req 34)
would have been destroyed by it, a running or queued successor would have been preempted
by it, and the nudge turn itself had to be exempt so one miss did not cost two turns.
A line in the next prompt preempts nothing and destroys nothing, so the misses those
gates dropped — 52% of them on production — are now asked about.

**Why a card write and not a flag in memory.** The ask has to outlive the turn that
recorded it and the process that would have delivered it, so it lives where the card
does. `settleSessionStatusCard` is the one write a settling turn makes: it marks the
card stale when the turn missed, records `nudgePending`, and bumps `turnSeq` — which is
req 40's clock. Like every write, it reaches only that session's open viewers, so the
per-turn write costs no SSE traffic. A turn that DID write says nothing about freshness or
the ask — its own call settled both, and a successor may have written or missed in between
— so it only counts itself; that is also why it cannot use the `ifWriteSeq` guard, which
its own write moved past.

**The drain waits for that write**, and for nothing else: `tryDrain` awaits the settled
promise before a queued successor's turn is composed, so "the next turn's prompt" is the
next turn and not the one after. The promise never rejects — the write catches its own
errors — so the await cannot abandon the commit behind it (invariant 3).

**What a text-only turn turned out to be** (`drift-measurement.md` finding 2). The
report could not say which gate swallowed the 46 turns that used no tool and got no
nudge, and the guess on record — `wasInterrupted` or `successorPending` — was only half
right. Probed against `main`: a plain text-only turn IS nudged, so no gate reads the
turn's tool use and the class is not one gate. Three shapes produce it, each reproduced:
a **steer** (`steered`, req 34 — and note that under the report's own turn definition a
steer starts a new turn, so a steered turn is split and its first half is text-only by
construction); a **user stop**, which `wasInterrupted` covered along with req 13's
question; and a resident agent holding **background work**, where `dispatchStatusNudge`
returned at `systemTurnBlockedByResidentWork` with no log line at all. Req 38 covers all
three. A user-typed `/compact` is a fourth text-only shape and stays exempt (req 36).

### What is checked, and why (req 36)

The rule is one question asked of the turn: **could this turn have changed what
the card says?** A turn the harness runs as its own command on the conversation
answers no — the agent does no work of the session's, so the card is not behind
and there is nothing to ask about. Every other turn answers yes, whoever started
it.

`harnessCommand` on `TurnInput` and `TurnStatusFacts` is that property: the turn
is a compaction. Each turn path decides it where it already knows —
`opts.compact` on the interactive path (`ws-handlers/agent-execution.ts`),
`isCompactRequest` on the dispatched one (`dispatched-turn.ts`).

The dispatched path narrows it further, and **deliberately errs towards
checking**: it withholds the exemption when provenance wraps the text (a
cross-session or agent-interface message). The harnesses disagree there — Claude
reads the wrapped prose and does ordinary work, while Codex and OpenCode compact
from the `compact` flag and never see the prompt at all
(`codex-event-handler.ts`, `opencode/adapter.ts`). Exempting would hide a
genuinely stale card on Claude; checking costs one needless nudge on the other
two. The first is the failure req 15 forbids, so the condition takes the second.

The exemption also requires the arriving result to be **this prompt's**
(`ownTurn !== "queued"`). A user's `/compact` can reuse a resident CLI, and that
CLI can start a turn of its own during environment preparation, before the
command is submitted; the result that then arrives ends the CLI's work, not the
compaction, and that work is exactly what the card must report.

It **replaces** the `silent` entry rather than joining it. `silent` named a kind
of turn — ShipIt's own, with no user row — and named it wrongly: ShipIt's
pre-turn compaction is silent and was exempt, while the *user's* own `/compact`
is an ordinary interactive turn and was nudged, which is planning#594. The
property covers both, and covers a compaction sent through the HTTP message API
as well, because none of them is a path the rule reads.

**The property belongs to the turn being settled, not to the executor.** A
compaction leaves the CLI resident, and an executor serving a turn the CLI then
starts of its own (`rearmForCliStartedTurn`) would otherwise re-read the
compaction's `input` and exempt real work — the card reading current when it is
not, which is exactly what req 15 forbids. So the executor holds
`harnessCommandTurn`, cleared in the re-arm beside `sawOwnResult`, and does not
read `input` at settlement: `servingAdoptedTurn` is already false by the time the
adopted turn's `agent_result` settles.

**Considered and rejected: a `/goal` command.** It is delivered verbatim for the
same reason a compaction is, and `ridesTurnGoalCommand` looked like the other
half of one predicate. It is not: the harness answers `/goal` by *starting work*
(Grok's `set` and `resume` re-enter its planner and verifier,
`agents/grok/grok-goal.ts`), so exempting it would suppress a stale mark the
session had earned. "Delivered verbatim" and "produced no work" are two
properties, and only the second is the rule's. The prefix guards therefore keep
reading the verbatim predicate, and the settlement reads this one.

**Known limit.** A compaction that spans an orchestrator **restart** is adopted
with no prompt text and no harness-command identity in the worker's status
(`turn-adoption.ts`), so it settles as an ordinary turn: marked stale, and asked about
on the next turn. This is unchanged from `silent`, which was never carried across
adoption either; closing it means carrying the property through the worker's run body
and its `/agent/status`.

`harnessCommand` also governs the **stale mark**, which `silent` governed before
it: a turn that produced no work of the agent's own cannot have left the card
behind. A driver-owned turn is not in the same class — a conflict-remediation turn
(`postTurn: "none"`) does real work, so the card IS marked stale after it, and since
req 38 it is asked about too: what was withheld there was a turn, and the ask is no
longer one.

Every ShipIt-started turn, enumerated from the dispatch sites rather than from
memory, walked against the rule:

| Turn ShipIt starts | Where | Checked? |
|---|---|---|
| Merged-PR wake | `merge-watch.ts` → `wake-session.ts` | **yes** — it leads to the next piece of work |
| Delivered result of a brokered agent run | `services/consult-result-delivery.ts` → `wake-session.ts` | **yes** |
| A child session's report to its parent | `services/session-report.ts` → `wake-session.ts` | **yes** |
| Continuation after a quota refusal | `services/quota-continuation.ts` → `wake-session.ts` | **yes** — the turn it resumes is the session's work |
| CI fix | `services/github-ci-fix.ts`, `app-lifecycle.ts` | **yes** |
| Continuation after a rebase | `services/rebase-followup.ts` | **yes** |
| Credential remediation after a blocked push | `services/secret-block.ts` | **yes** |
| A child session's first prompt; a message sent to a child | `services/child-sessions.ts` | **yes** |
| A headless session's prompt | `services/headless-sessions.ts` | **yes** |
| A message through the HTTP API | `services/agent.ts` | **yes**, unless its text is itself a harness command |
| Conflict remediation | `services/rebase-driver.ts` (`postTurn: "none"`) | **yes** — marked stale and asked; the ask waits for a turn that carries a prompt |
| Pre-turn compaction before a post-merge turn | `dispatched-turn.ts`, `runCompactionAhead` | **no** — `harnessCommand` |
| A compaction wrapped as another session's message | `services/child-sessions.ts` | **yes**, conservatively — see the narrowing above |

**What a pending successor was for** (req 34, planning#589), and why the concept is
gone. While the ask was a system turn, it could preempt work: a turn that was `running`
or had a message queued had already been taken over, and two further shapes left a
message unanswered that nothing live could see — a **steer**, which goes straight to the
CLI and is neither running nor queued, and a turn whose **own prompt went in behind a
turn the CLI had already started**, where every live signal reads idle and the prompt is
still unread. Nudging either retired the resident process holding the message, which is
what planning#589 reported. Both were snapshotted in `settleTurnFacts` rather than read
live, because a successor's `resetRunnerTurnState` clears the steered set.

Req 38 removes the whole mechanism rather than refining it: a line in the next turn's
prompt takes no slot and retires no process, so there is nothing left to defer to. The
misses those deferrals dropped — a steered turn is the largest shape in the drift
report's text-only class — are now asked about. What req 34 was protecting is protected
by the ask no longer being a turn.

The narrower rule that was wanted there and could not be expressed is worth keeping on
record, because it says something about what the orchestrator can know: it cannot tell
an *answered* steer from a pending one. The only positional information it holds is
`SteeredMessage.afterGroupIndex` — the transcript-group count when the message was sent
— and comparing that with the count at settlement is wrong in both directions, since the
turn's own closing text can land before the CLI acknowledges the steer, and an answer
appends to the existing group unless a boundary happens to be armed
(`accumulateAssistantGroups`). `requeueUndeliveredSteers` does not close the gap either:
it re-queues only steers with no output after them.

**The flag.** The settlement reads the mode through `SystemTurnDeps.agentCardMode`
(`agentCardMode()`, wired in `runner-registry-factory.ts` and
`ws-handlers/agent-execution.ts`). With it off, neither the freshness mark nor the ask
runs, and `sessionStatusTurnContext` sends nothing, so a session never sees the block.

## Client (req 6–9, 14, 17, 18, 20, 24, 26–30, 41)

`SessionStatusCard` (`src/client/components/SessionStatusCard.tsx`), rendered
as a direct child of the `contentRef` element in
`src/client/components/MessageList/MessageList.tsx` — last while the agent is
idle, after the trailing rewind point; at the frozen turn anchor while a turn
runs (req 30, below). It is inside the scroll container, so it scrolls away with
the conversation (req 6); the question card, a transcript row, sits above
it (req 8); and `useMessageScroll`'s observer on that element already keeps
the view pinned to the bottom when the card appears or grows. It is not a
transcript row: it reads `currentSession.sessionStatus` from the session
store and renders nothing without one. `text-xs`, semantic tokens only. It is
**three capped cards in a stack** (req 33), not one card with rules in it:

```
┌─ ⏱ Status ──────────────────────────────────────── Stale ─┐  ← soft cap: accent on tint
│ Billing service. Markdown, so a list reads as a list:     │  ← lighter tinted body
│   - routes and tests done; PR #212 ready to merge         │
│   - webhook not started                                   │
└───────────────────────────────────────────────────────────┘
┌─ 🕘 Last turn ────────────────────────────────────────────┐  ← neutral: no accent
│ Wired the webhook route and its signature check; green.   │     at all, the ordinary
└───────────────────────────────────────────────────────────┘     card surface
┏━ 🪜 Next steps ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━┓  ← filled cap, last
┃ ✋ Manual steps                                            ┃
┃ ☐ Add the Stripe test key in Settings → Secrets.          ┃  ("I've done this")
┃ ────────────────────────────────────────────────────────  ┃
┃ ☑ Follow-ups                                              ┃
┃ ☑ Wire the Stripe webhook               RECOMMENDED       ┃
┃   Adds /webhooks/stripe and its signature check.          ┃
┃ ☐ Add a README section on billing       SENT              ┃  (greyed, tickable again)
┃   What the service does and how to run it locally.        ┃
┃ [ Submit ]  Add comment…                                  ┃
┗━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━┛
```

`mockup.html` is the drawing of the look as it ships, in four themes, fresh and
stale. The rounds that led to it are kept beside it, because the look is still
being iterated on and a round is worth more than a summary of it:

| File | Round |
|---|---|
| `mockup.html` | The shipped look: three capped, accent-tinted cards. |
| `look.html` | Round 1 — surfaces only: solid, an accent spine, an elevated panel, a recessed tray, against the translucent baseline. Rejected: still reads as another transcript card. |
| `look-loud.html` | Round 2 — louder: accent tint, an accent header cap, a full-bleed band, a bigger card, all three at once. Drawn in the card's real neighbourhood (agent prose above, composer below), which is what the first cut of this round got wrong. **Tinted** chosen. |
| `look-tinted.html` | Round 3 — the three capped cards, with the three sub-questions still open: how much colour, one middle card or two, where "Stale" goes. All three ruled; `mockup.html` is the chosen combination. |
| `mockup-freshness.html` | The original prototype, from before the card had sections: how freshness is shown (the "Stale" label in the accent colour). Its card shape is superseded. |
| `look-step-comment.html` | A comment per manual step (req 37): five options, including doing nothing and the existing "Add comment…", plus what the agent receives and a 390px comparison of the two that differ only in cost. **C** chosen. |

The rows, the
badge and the submit button are the existing follow-up action card's, so a
checkable item reads the same wherever the user meets one, and every offer
shows its description (req 26).

- **Every field is markdown (req 41).** `status` and `lastTurn` go through
  `MarkdownContent`; a checklist row's label and description, and the
  single-action card's two lines, go through `InlineMarkdown`
  (`message-markdown.tsx`) — the same remark pipeline and the same component
  map with the paragraph dropped, so the text keeps its own line box instead of
  gaining block margins. The caller passes the row's colour and weight as
  `className` and the text lands directly inside that element, because a span in
  between would take the colour off the element the text is found on. Outside
  `.prose` there is no anchor rule at all, so link styling is applied there too.
  ShipIt pointers are enabled on these fields: every one of them is text the
  agent composed in a tool call, at the trust level of its own transcript prose,
  which enables them too — nothing ingests a repository, tracker or PR document
  into a card row, which is what the boundary in `shipitLinkComponents` rules
  out.

  A checklist row's text sits **outside** the row's `<label>`, with a click
  handler of its own that ignores anything interactive. This is not tidiness: a
  repo-file link and a ShipIt pointer are rendered as an anchor with **no
  `href`** (and the badge and button forms as a `<span>`), which the HTML
  standard does not count as interactive content, so a `<label>` around one
  forwards the click to its checkbox — opening a file would also tick the row.
  `role` and `tabindex` do not help; measured in Chromium, where an href-less
  anchor and a clickable span both ticked the box and a `<button>` and an anchor
  with `href` did not. **No test can see this**: jsdom counts any element with
  `tabindex` as interactive content and never forwards, so the guard asserts the
  structure instead — the same reason req 37's note control is guarded that way.

- **Three cards, and why (req 33).** The card shipped as one translucent
  surface and read as "one more transcript card" — the complaint that opened
  this round was that it blends into the conversation text. Each card is now a
  cap (icon + 13px semibold label) over a tinted body, bordered in the accent.
  Nothing else in a conversation is coloured in the accent, so the stack is the
  one coloured object on the screen — which is *findability*, not attention:
  req 9 is about the sidebar indicator and is untouched. `Gauge` caps the
  status, `ClockCounterClockwise` the last turn, `Steps` the next steps.
- **Three tones, and the order (req 33).** `TONES` in the component holds them.
  **loud** — `bg-(--color-accent)` cap with `text-(--color-accent-text)`, body
  `bg-(--color-accent-subtle)`, full accent border — is for the card that
  *asks*: Next steps, which carries the single Submit and therefore goes
  **last**, nearest the composer. **soft** — `bg-(--color-accent-subtle)` cap
  with `text-(--color-accent)` and a `/30` divider, body `bg-(--color-accent)/5`,
  border `/45` — is for the one that is *read*: Status, first. **neutral** —
  `bg-(--color-bg-tertiary)` cap with `text-(--color-text-secondary)`, body
  `bg-(--color-bg-secondary)`, `--color-border-secondary` border — is the
  ordinary card surface, for the aside: Last turn. Loudness tracks what a card
  wants from the user, so the eye lands on the only one with a control in it,
  and the accent comes to mean "the session, and what to do about it".

  **`--color-info` is not available for the neutral card**, though it is the
  better name for it: it is the *same value* as `--color-accent` in
  `light.css`, `cool-light.css` and `antigravity.css`, so it would
  differentiate nothing in three of the 20 themes. `--color-pr` is the only
  coloured token distinct from the accent everywhere, and it means "pull
  request" throughout the rest of ShipIt. Hence the ordinary surface.
- **The Next steps card (reqs 28, 29).** One card named **"Next steps"** holds both
  lists under the one Submit they share: **"Manual steps"** (`ClipboardText`,
  `needsYou` keeps its field name) and **"Follow-ups"** (`ListChecks`), as
  subtitles inside it with a rule between them, each omitted when empty and the
  whole card omitted when both are. A subtitle is an accent icon beside a 13px
  semibold primary label. A manual step is a checklist row whose toggle means
  "I've done this" (req 29): the same rows as the offers, with that hint as the
  row's title and in each checkbox's accessible name.
- **A note per manual step (req 37).** Each step row carries a quiet
  `ChatCircleDots` control at its right-hand end; pressing it opens a two-row
  textarea under the step, inside the row's own tint. A step is submitted when it
  is ticked, when it carries a note, or both — not done · done · answered — so
  the Submit is enabled by a note alone, and an unticked row with a note carries
  an **ANSWERED** pill (`ChecklistItem.tag`, the RECOMMENDED styling) because an
  unticked row otherwise means "nothing will be sent".

  **The shape has one owner, and the note does not change it.** `needsYou` stays
  a list of strings with no server-side identity. Nothing stores a note: it rides
  one message and is gone, exactly as the locally-known "SENT" grey is. So the
  row's identity stays its text — which is what makes a note and a grey survive
  an agent rewriting the list around it — and the only addition is a suffix for a
  repeated entry (`stepKeys`), so two identical steps are two rows rather than
  one duplicated React key. Giving a step an `offerId`-like identity would mean a
  column, a migration and a reconciliation pass for a value that never reaches
  the server.

  **Where the control lives is load-bearing.** A `<button>` inside the row's
  `<label>` activates the checkbox as well as itself, so pressing "Add a note"
  would report the step done. `ActionChecklist` therefore grew
  `renderTrailing` / `renderBelow`, both rendered **outside** the label and
  inside a new row wrapper that now carries the tint — so the note sits inside
  its row rather than beside it. jsdom does not forward a label activation, so
  the guard is on the DOM (`control.closest("label")` is null); a click test
  passes with the button nested and proves nothing.

  **The control is a toggle, and nothing else closes the field** — in particular
  not a blur. An earlier cut closed an empty field when focus left it, so that a
  stray press cost no height, and that is a real defect: the close runs on
  **mousedown**, lifting everything under the field before mouseup lands, so the
  click that caused it is swallowed. Pressing Submit with an empty note open
  submitted nothing. It was found in a browser and not by the test beside it,
  which dispatches `blur` and `click` as separate events and cannot see the
  interaction; the guard is therefore that the field survives a blur, which goes
  red the moment the handler comes back. Pressing the control again closes the
  field **and drops the note**, which is what the control's label says it does:
  a field kept open out of sight would submit words the user cannot see.

  A successful submit clears every note and closes every field — the note is in
  the transcript by then, and the card does not keep a second copy — and greys
  the answered rows as reported ones. A **refused** submit keeps the notes with
  the ticks, so Submit retries the whole of what the user composed.

  **A note of whitespace is not an answer**, on the row or in the message: the
  ANSWERED mark reads the trimmed note, as the submission does, or a row would
  claim to be sending something that is then dropped. And an already-sent row
  that carries a NEW note is marked ANSWERED **beside** its SENT: the mark is
  the caller's to set, so `ActionChecklist` renders `tag` on a taken row too,
  because SENT alone would deny a pending re-answer.
- **The unticked checkbox carries its own surface.** `ActionChecklist` draws an
  empty box as `bg-(--color-bg-primary)` inside `border-(--color-border-secondary)`.
  The old borderline-only box all but vanished on the tinted body — worst in
  dark themes, where `--color-border-primary` is a hair off the tint. The change
  is in the shared component, so the transcript action card gets it too.
- **Freshness.** A current card carries no mark. A stale one carries the word
  **"Stale"** (`text-[11px] font-semibold text-(--color-accent)`, the soft cap's
  own colour, never faded) at the right-hand end of the **Status cap** — the
  stack has no single bottom-right corner any more, and the first cap is read
  first (req 14). No tooltip: its
  wording would be wrong after a toggle or a rewind, and the label is real text
  for assistive technology.
- **Actions.** The presentational checklist of `ActionChecklistCard` — items,
  selection, the Send button — is extracted into a shared piece; the
  existing transcript-row wrapper keeps its formatting, repeat-submission,
  delivery-failure and "Add comment…" behavior unchanged, and the status
  card gets a wrapper of its own — same rows, same badge, same button (req
  26). On the status card: selection is keyed by
  `offerId`; `defaultChecked` applies when an offer first appears; a taken
  offer renders in `--color-text-tertiary`, unticked, with a "SENT" tag where
  an untaken one carries "RECOMMENDED", and leaves only when the agent removes
  it (req 17). It stays TICKABLE: an agent can crash or ignore the message, and
  re-sending is a second tick rather than a control of its own — `taken` is
  presentation, not a lock. A row that WAS ticked when it went keeps a tick in
  its box as a record (req 44), carried by `ChecklistItem.takenChecked` beside
  `taken` and drawn in the muted box rather than the accent: the input's own
  `checked` stays the selection, so Submit sends what is selected and nothing
  more, a re-tick is the louder of the two states and hides the record under it,
  and unticking returns to the record rather than erasing it. The record is not
  the input's state, so it reaches assistive technology as a suffix on the box's
  accessible name instead. Every sent offer carries it — an offer can only be
  sent by ticking it — while a manual step needs its own `checkedSteps` set,
  because a step can be sent carrying a note alone (req 37) and such a row was
  never ticked. Each send rewrites the record of the rows IT submitted rather
  than adding to the set, so a step ticked once and later answered without a
  tick loses its record while the rows that send did not touch keep theirs. Untaken
  offers stay selectable while the card is stale (req 24); an offer whose
  message has been sent reads as taken at once, without waiting for the
  server's `takenAt`. The card keeps the transcript card's submit button,
  its "Add comment…" shortcut and its delivery-failure notice (req 26); it has
  no single-button variant, because an offer list that changes shape with its
  count would flip between two layouts and cannot show a taken offer. Submit composes a message of the same
  shape as the transcript card's, with each offer's own `offeredAt` and
  `headSha` (offers outlive status writes, so provenance is per offer, not
  per card), and carries the ticked `offerIds` as `sessionStatusOfferIds` on
  `send_message`. The steps the user reports doing ride the SAME message, under
  their own heading (req 29), so one Submit covers the whole card; a reported
  step needs no offer, so `sessionStatusOfferIds` is omitted when none was
  ticked. **Steps take two headings, not one** (req 37): "I have done these
  manual steps:" and "I answered these manual steps without doing them:", with
  each step's note on its own indented `Note:` line under it. Two headings
  rather than a per-line qualifier because the distinction is what the agent
  acts on — a refusal read as a report of finished work is exactly the failure
  the split exists to prevent — and the note under its own step is what keeps it
  attributed when several are submitted at once. The `[Action card → Submit]`
  marker leads whichever block comes first, and appears exactly once.
  **Both boundaries are enforced, not assumed**: a note is a textarea, so every
  line of it is indented rather than only the first, and a step's own text is
  folded onto one line — otherwise a later line reading `- …`, or a line that
  repeats a heading, arrives as a step of its own. "Add comment…" composes with
  the same rule, since the user edits that text in the composer and a note that
  breaks out of its step there is the same defect.
  The button is labelled "Submit", never a count.
- Not on the sidebar row (req 7); not an input to `computeAttentionReason`
  (req 9). The field is on `SessionInfo`, so the sidebar could read it; it
  must not.

### Out of the way while a turn runs (req 30)

The card's place in the conversation is an **anchor**: the number of messages
that were settled when the current turn started. While a turn runs the card is
rendered after the rows for those messages, so everything the turn produces
renders below it and it leaves the viewport the ordinary way. When the turn
stops the anchor clears and the card is the last element again.

**Freezing the anchor.** A ref in `MessageList`, `{ sessionId, anchor }`.
While `isLoading` is false the anchor is null. On the first render with
`isLoading` true, a non-empty transcript and no anchor, it is set to the
message count **less the trailing run of user rows and streaming rows**. It is
read from `messagesProp`, not the `useDeferredValue` copy the rows are built
from: `isLoading` is not deferred, and pairing the two mixes generations — a
successor turn starting before the predecessor's last reply has caught up would
see that reply still marked `streaming` and freeze one row short of it, for the
whole turn. A
user row belongs to the turn that is starting rather than to the finished
conversation, so trimming it makes the anchor independent of whether the store
appends that row before or after it sets `isLoading`. A streaming row is
trimmed for a different reason: it goes on growing **in place** rather than
appending, so counting it settled would leave the turn's own text above the
card. The ref is cleared when the session changes.

**Empty is not an anchor.** Switching to a session whose turn is already
running clears the messages and sets `isLoading` before the history arrives, so
the first loading render can see an empty transcript; freezing there would
anchor the card above the whole conversation once the history landed. The
anchor waits for a non-empty transcript. A viewer who **joins mid-turn** then
freezes on what it has: the card sits after it and the rest of the turn renders
below — the same experience, one turn late.

**From messages to rows.** `elementLastMessageIndex` turns the message anchor
into a row count: the first visual element whose **last** message reaches the
anchor. The last, not the first, because a tool-group merges consecutive
groupable tools across messages and only a user row breaks the run — so a turn
with no user row of its own (a dispatched one) can leave its first tools in the
same group as the settled turn's last ones. Keying on the group's first message
would put that group, the turn's tools included, above the card. A rewind that
truncates the transcript past the anchor leaves the count at the end of the
rows, which is the idle position.

**Where it goes in the DOM.** `MessageList` builds one keyed array — the row
groups, the sub-agent chips, the trailing rewind point and the card — and hands
it to `CompactLayout`, which renders its children as a fragment, so all of them
stay direct children of `contentRef` as they are today. The card is one keyed
element of that array in both states, so moving it is a **reorder**, not a
remount: its ticked offers, its locally-known "SENT" rows and its reported
manual steps survive the move. Two JSX sites would remount it, and the moment
that matters is the one right after Submit — the submission starts a turn, and
a remount there would drop the grey from the rows the user had just sent.

**The group boundary.** Rows are chunked into `content-visibility` groups of
`ROWS_PER_GROUP` (planning#491). A partial last group would keep absorbing the
turn's new rows, which would then render *above* the card, so the anchor
**flushes a group**, splitting one chunk in two. Chunking is unaffected either
side of the split — the row counter runs on, so the next boundary is still the
next multiple of `ROWS_PER_GROUP` — and the split's second half is keyed after
the **same chunk** it belongs to, with a suffix. So removing the split
re-parents only that half's rows — under `ROWS_PER_GROUP` anchored rows, plus a
task panel if one sits in that half — and every other group keeps its identity. A key naming the group's ordinal among
groups would re-key the whole tail each time the anchor moves; a key naming its
first row would survive that but not a mid-transcript removal, which shifts
every row index under it — a case `transcript-row-groups.test.ts` already
holds to ≤2 remounts. Only the live boundary is kept — one extra group at a
time — because a boundary per turn would grow the number of
`content-visibility` elements without bound, which is the cost planning#491
measured.

**Not yanking the view (req 30).** Moving the card back to the end removes it
from above a reader who has scrolled up, which would shift their content by the
card's height. `CompactLayout` already restores a reading anchor across a
row-structure change with `getSnapshotBeforeUpdate`, and it now takes the
card's anchor as a second input to that snapshot. Two details are load-bearing,
and both were found by watching a real turn in the dogfood instance rather than
by reading the code:

- **The card's move has its own guard**, `canPreserveAcrossCardMove`, which
  measures the container instead of reading `autoScrollRef`. That flag is
  deliberately sticky — an appended user row arms it and pins — and a
  *dispatched* turn's user row goes through the same
  path, so it can read true while the view sits a thousand pixels above the
  bottom. And because the move changes no height, no `ResizeObserver` fires to
  correct it: the reader's row simply drops by the card's height. Near the
  bottom nothing is needed at all, since `scrollHeight` is unchanged.
- **The anchor row is re-found by id, not held as a node.** The boundary flush
  re-parents the rows just under the card, so React remounts them — and the row
  the snapshot measured is one of those. Holding the element gives a
  disconnected node and the restore returns silently, which is exactly the
  failure the restore exists to prevent.

A live text **selection** does not stand the restore down, unlike every
auto-scroll path: those would move content the user is holding still, while
this one cancels a displacement they did not ask for, and a selection below the
card is precisely what the card's departure drags out from under the cursor. A
live scroll **gesture** does stand it down — writing `scrollTop` into a fling
fights it, and a reader mid-fling is not holding a row.

**The cases, each decided:**

| Case | What happens |
|---|---|
| Turn ends | Anchor clears; the card moves below the turn's last row. A reader at the bottom needs nothing — the move leaves `scrollHeight` alone, so the bottom stays the bottom; a reader scrolled up keeps their row through the snapshot restore. |
| Switching into a running session | The anchor waits for the history, then freezes at the end of it. |
| A second turn starts straight after | `isLoading` drops and rises, so the anchor re-freezes at the new end: the card sits below the first turn's output and above the second's. If the runner never goes idle between them, the anchor stays where it was and the card stays above both — the same promise, one anchor. |
| A queued message | It is appended after the anchor was frozen, so it renders below the card with the rest of the live output. |
| A turn that produces no output | The anchor equals the end of the rows, so the card is already in its idle place and nothing moves. |
| A turn that ends without a status update | Position is unchanged by freshness: the card returns to the end and carries the "Stale" label (req 14). |
| A tool group straddling the boundary | Placed below the card whole, so a settled tool can end up under it. See the trade-off below. |
| The setting is off, or no card is stored | No card element enters the array and no group is flushed — the transcript is byte-for-byte today's. |

**One trade-off, stated.** A tool-group is a single row spanning several
messages, and only a user row breaks the run — so a turn with no user row of
its own can leave its first tools grouped with the settled turn's last ones.
That one row cannot be on both sides of the anchor, and req 30 asks for two
things of it: the card keeps the place it had, and the turn's output renders
below it. The second is the requirement's purpose — it is the defect Nik
reported — so the whole group goes below the card, and a settled tool can end
up under it in that case. Splitting the visual group at the turn boundary would
honour both, at the cost of changing `buildVisualElements`, which is shared,
performance-critical and covered by contracts of its own (planning#491,
docs/299); it is not worth that for a row shape only a dispatched turn
produces.

### The card is on screen while the transcript is not (req 6, planning#595)

The card renders from the **session record**, not from the transcript, so it
survives the gap a session switch opens: the messages are cleared and the new
ones have not arrived, and the card is the whole of the scrolling content. That
is by design — it is the one thing worth reading while a long history loads —
but it changes what the open path measures, and it broke that path.

Landing at the end of the conversation is the responsibility of
`useMessageScroll`, whose `autoScrollRef` says whether to follow the bottom. The
hook is never remounted across a switch, so that flag — and the two gesture refs
beside it — described the reader of the session being **left**. A reader who had
scrolled back left it false, and both correcting paths read it: the layout
effect bails and the `ResizeObserver` declines, so nothing pins the incoming
transcript.

It survived review and shipping because a clamp repaired it by accident.
Clearing the transcript shrinks the content under the scroll position, the
browser clamps `scrollTop`, and the resulting `scroll` event re-reads
`isNearBottom` as true. That repair needs a position to clamp **from** — and the
card is exactly what removes it, because the loading view can now be scrolled as
far as the card is tall. Measured in the dogfood instance, a 1336px card in a
625px viewport: every outgoing position from 0 to 711 opened the next session at
the top of a 43,000px transcript. With the setting off the same path failed only
at exactly 0, which is why the card correlates with the report without being its
cause.

So the follow-the-bottom and gesture refs are reset when the **displayed**
session changes, keyed on the deferred session id — the same generation the rows
are built from — and on identity rather than on observing the switch, so a
viewer that misses an intermediate render still resets (docs/095).

**The reset is in the pinning layout effect, not in the render.** These refs
drive listeners that are live on the transcript still on screen, and a deferred
render can be abandoned: a reset written from a render that never commits leaves
the OUTGOING session following its bottom, and the observer then drags a reader
who did not ask for it. A layout effect runs only on a commit. `sessionId` joins
its dependencies so an identity change pins even when the message array does
not.

**A selection outlives the switch, and is cleared with them.** Every pinning
path stands down for a text selection inside the container — and the card keeps
its DOM, so a selection made in the card is still inside the container after the
transcript has gone, holding the incoming conversation off its end. A click
collapses a selection, so this is reachable only when the session is opened
without one: the back button, a keyboard switch, a link. Verified in the dogfood
instance with the back button, where the selection survived the switch intact.
The selection belongs to a conversation that is no longer on screen, so the
session change collapses it rather than obeying it.

Guard: `src/client/components/MessageList/session-open-scroll.test.tsx`, which
mounts the real list and walks the whole open sequence, loading gap included.
The follow flag, the two gesture refs and the selection clearing were each
removed on their own and watched fail; the message-count reset and the effect's
`sessionId` dependency are consistency rather than separately guarded
behaviour, and the fixture says so.

#### Landing there is not the same as pinning there (planning#595, second report)

The reset above makes the first pin HAPPEN. It does not make it LAND, and the
report came back: *"I switch to a session, first see the card immediately, and
then the conversation loads, sometimes scrolling to the top."*

The open is a single pin followed by a chain of **conditional** corrections, and
the pin itself is wrong when it is made. Measured in the dogfood instance, two
900-message sessions with a 1,094px card, instrumented per frame:

| Moment | Position / height |
|---|---|
| Loading gap, card alone | 501 / 1,126 |
| Layout effect's pin, rows just committed | 79,714 / 80,339 |
| After the groups paint | 83,450 / 84,075 |

The pin measures a `content-visibility` **estimate** — every group reports its
`contain-intrinsic-size` until Chrome renders it — so the effect finishes about
4,300px above the end, and the corrections arrive 600–760ms later. Everything
that closes that gap can stand down inside it: the settle loop ends after three
stable frames or a 1s cap (in several traces `settle-end` is logged *before* the
correction), the `ResizeObserver` declines for `autoScrollRef`, for a live
gesture and for a text selection, and a single `scroll` read taken while the
content is taller than the pin sets `autoScrollRef` false **and** cancels the
loop. Any one of those firing in that window leaves the reader at the position
the loading gap left — which, with the whole conversation now rendered beneath
it, is its top.

So `useMessageScroll` holds an **open**: `openUntilRef`, armed on mount and at
each displayed-session change, and given a deadline of `OPENING_HOLD_MS` (1.5s,
over the measured 760ms) at the commit that first puts a conversation on screen.
It changes exactly two things. `handleScroll` does not record a position the hook
itself wrote — `pinnedTopRef` — so reading our own pin back against a height that
has since grown no longer latches auto-follow off and cancels the loop. And the
`ResizeObserver`, which is the correction that closes the estimate, answers to
the open rather than to a follow flag describing a conversation that was not on
screen when it was set.

A deadline rather than "the height stopped moving", because the height stopping
is what cannot be trusted here: a group sits at its estimate for a few frames and
then jumps, and an open that ended on that plateau handed the correction straight
back to the paths it was covering for.

**One rule ends it: the view is at a position the hook did not write.** A
scrollbar drag, a PageDown, a wheel and a touch drag all reach it through the
same test, at the moment they take effect — the loading gap included. A gesture
that moves *nothing* — a momentum tick left over from the conversation just
left — is not the reader taking the view, which is why the position decides and
the gesture does not. An earlier cut let a gesture decide the open by a
different route from the scroll it produced, so the same action decided it
differently according to delivery order.

**And one rule brings it back: the commit that first renders the conversation.**
A position taken in the loading gap ends the open like any other, but it does
not survive the rows arriving — that commit re-arms the open and clears the
follow flag and gesture state the gap left behind. The third report of this
defect is what settled it: *"when status cards are long and require scrolling
themselves, if I scroll before the conversation is loaded, it is scrolled to the
top."* The cut before this one kept that position deliberately, on the reasoning
that a card taller than the viewport is worth scrolling and a scroll is a
scroll. It is not the same act: there was no conversation on screen to hold a
position **in**, so the gesture cannot be the reader choosing where in it to be.
Measured in the dogfood instance, Chrome 1440x900, two never-opened sessions
with a 1,476px card and a 317-message transcript, wheel injected the frame the
transcript went empty: before, the history arrived ~1.9s later and the view
finished at 0 of 67,348 — the reported failure exactly; after, the pin landed at
28,749 of the 29,374 estimate and the corrections closed it to the end of
45,455, while a scroll made *after* the rows were up held at 12,000 as the
content grew past 83,000.

**The card scrolling inside itself was the other candidate, and it does not
exist.** Measured on the rendered element rather than assumed: `overflow-y:
visible`, `scrollHeight === clientHeight`, its content laid out inline inside the
transcript's own scroller. A wheel over the card *is* a wheel over the
transcript, so there is nothing to tell apart, and no signal there to use.
Elapsed time was ruled out for a different reason: the gap's length is the
history's length.

What re-arms is the **arrival**, not the absence of rows — the gap is not
exempted from the scroll rule. That distinction is the bound on the whole thing:
exempting it would pin an **empty** session's card to its end for as long as the
session is displayed, since no arrival will ever come to discard the hold, and
every status update would then yank the reader out of the paragraph they were
on. `session-open-settle.test.tsx` holds all four sides: the gap scroll
discarded, the post-arrival scroll kept, the empty session left alone, and a
clear-and-reload not mistaken for a first arrival. Only the first is red against
the previous cut; the rest are non-regression guards, each red against a
particular wrong way of making the change rather than against what shipped.

The latch is set at the arrival **and** wherever a scroll ends the open with
rows already on screen — that position is the reader choosing where in a
conversation to be, which is the thing the latch names. Review found the
arrival alone insufficient: a switch whose commits never leave the transcript
empty reaches no arrival, so a later clear-and-repopulate in that session read
as a first arrival and discarded a position taken with the rows in view. The
client batches the id and the clear into one commit (`session-actions.ts`
`switchSession`), so that switch shape is not the one it produces today; the
latch does not depend on it staying that way.

**Hydration is not an append.** `appendedUserMessage` is the strongest exception
in the hook — it overrides the follow flag *and* clears gesture state — and it
read the arrival of a whole history whose last row happens to be the user's as
"they have just sent something". Opening a session that is mid-turn, before its
first reply, therefore threw a reader who had scrolled the loading card back to
the end, on the strength of a message they sent before they opened it. It now
requires a conversation to have been on screen already. The confusion is older
than this change; the reader promise above is what made it visible.

**A text selection is never suspended and never cleared here.** It stands every
pinning path down during an open exactly as at any other moment — the settle
loop included, which never asked, so a loop already running could walk content
out from under text selected after it started. That is older than this change and
is fixed with it. Only the session *switch* clears a selection, and only because
the conversation it was made in has gone; an earlier cut also cleared one at the
arrival commit, and review caught that the card a selection is usually in is
content that stays on screen.

**This is not the card's defect.** With the setting off the gap position is 0 and
the same failure reads the same way; the card is what makes the gap position
non-zero, which is why it correlates without being the cause.

Guard: `session-open-settle.test.tsx`, which models `scrollHeight` in two stages
— placeholder until the transcript is painted, laid-out afterwards — because the
two stages are the defect. Every part of the change is red on its own under some
case, here or in `useMessageScroll.test.tsx`; nothing is carried as consistency.
Both files say what they cannot fail on: deadline expiry and the settle cap,
which the new fixture's frames never deliberately cross; `CompactLayout`'s
competing writes, which need row rectangles jsdom has none of; scroll anchoring;
Chrome's own choice of when a group paints. Four things were written and then
**removed** for being unfalsifiable — two `CompactLayout` guards (the view is
short of the bottom only between a growth and the resize that corrects it, and
those are the same frame), the layout effect's own bypass of a stale gesture and
the settle loop's (the observer reaches both a frame later), and a `pinnedTopRef`
reset at the switch that the same effect's pin immediately overwrites. The
cases in `useMessageScroll.test.tsx` that scroll away go to `SCROLLED_AWAY`
(300), never 0, for a fixture reason rather than a behavioural one: their
geometry is installed after mount, so the pin records a 0, and a scroll event at
the position the hook wrote is its own echo (req 47, below).

**And `session-open-scroll.test.tsx`'s own claim narrowed, which its preamble now
says.** When the first fix shipped, removing the follow flag or either gesture
ref turned one of its cases red. The observer's opening branch now covers for
those removals a frame later, so only the selection clearing still fails a case
there on its own. The resets stay because the open's invariant rests on them: it
holds only while the follow flag is true across a switch.

### Immediately above the composer on a short conversation (req 43)

The card is the last child of the scrolling content, which puts it just above the
input field only once the content is tall enough to fill the scroller. Below that
it sits wherever the content ends: high up with empty space beneath it on a short
session, and — because the card renders from the session record while the
transcript is empty — at the very TOP of the scroller during the loading gap,
from where it visibly dropped when the rows arrived.

**Solved in CSS, with no measurement and no effect.** The scroller becomes a flex
column and the content element takes `mt-auto`: while the content is shorter than
the viewport the auto margin absorbs the free space and pushes it to the bottom,
and once it overflows there is no free space, the margin resolves to 0, and the
scroller is an ordinary top-anchored one. `justify-end` on the container is the
same idea and is wrong here: with it, overflow above the start edge is
unreachable, so a long transcript could not be scrolled back to. `mt-auto` on the
item has no such edge — which is why it, and not the container property, is the
standard form of this.

The alternative was measuring the content and padding the top of the scroller to
the difference. It reaches the same place a frame later, needs a ResizeObserver
of its own beside the one `useMessageScroll` already runs, and its correction
lands after paint — which is the jump this requirement is about.

Nothing in the scroll path changes. Heights are untouched (a margin is not part
of a border box), so the observer watching the content element reports growth
exactly as before, and the content wrapper keeps its automatic content-based
minimum height, so flex shrinking cannot flatten it to the viewport and hide that
growth. A short conversation had `scrollHeight === clientHeight` before this
change as well — what moves is where in that unscrollable box the content sits,
not whether it scrolls. The turn anchor (req 30) is unaffected: it decides the
card's place in the keyed list, not where that list sits in the scroller, so a
running turn's output and a pending answer card are below the card here exactly
as they are in a long conversation.

**The loading-gap repair (planning#595, PR #2942) is untouched.** A scroll taken
in the gap is still discarded when the rows first render, and a card taller than
the viewport still has the same scroll range to take one in. Re-verified by hand
rather than assumed: traced per frame across a session switch, the card's bottom
was at the scroller's bottom with no rows and unchanged when 40 rows landed, and
a scroll to the top made in the gap was discarded, the session opening at the end
of its conversation.

### In view when the pull request merges (req 47)

`MessageList` reads the displayed session's PR card phase and hands
`useMessageScroll` a `prMerged` flag. A change from `false` to `true` takes the
same path as a sent message: it clears the gesture state, re-arms auto-follow and
pins to the end. Re-arming is what keeps the view there afterwards, because the
composer's reset controls arrive with a later `reset_eligible` and shrink the
scroller, and the observer only corrects that while auto-follow is on. A card
that arrives already merged (`undefined` to `true`) does not count, and a session
switch needs no rule of its own, since opening a session already lands at the
end. A live text selection still stands it down, as for a sent message.

The first version stopped short of the end in the real app, and the unit test
could not see it. The browser reports a `scroll` event a frame after the write,
and `handleScroll` read the position against the layout of THAT moment. When
the reset controls land between the pin and the next frame (a separate task,
so React does not batch them with the phase change), the view is already
shorter, so the pin's own position read as "scrolled away": auto-follow turned
off, and the observer then declined to correct the shrink. Reproduced in the
real app: the view stopped short by exactly the composer's growth. So
`handleScroll` now ignores an event that reports the position the hook last
wrote (`pinnedTopRef`) at every moment, not only while a session is opening. Any
other position is the reader's and resets `pinnedTopRef`, so a reader who
scrolls away and comes back to that exact position still re-arms auto-follow.
Outside the open, a live gesture makes even the written position the reader's:
browser scroll anchoring can move the view and a wheel can bring it back before
the event, which then reports only the written position.

### A card that waits for an answer goes last (req 32)

The status card is not moved for this; the **answer card is lifted out of the
transcript's chunking and appended at the end of the flow**, after the status
card. `pendingAnswerElementIndex`
(`src/client/components/MessageList/pending-answer.ts`) returns the index of the
element that renders it, or `null`:

- It scans `visualElements` from the end, stepping over trailing **card rows** —
  a message element whose message has no text, no images, no files and no tools,
  and carries one of `CARD_MESSAGE_FIELDS`. A voice note is exactly that, which
  is why it stops being the thing the view lands on. It steps over a trailing
  **task panel** and a trailing **sub-agent chip** for a different reason:
  `buildVisualElements` folds both out of a message and emits them *after* the
  element for that message, so an agent that updates its to-do list or spawns a
  sub-agent in the same message as the question leaves one below the question.
  Both move down the transcript by design, so neither is the end of the
  conversation any more than a card row is.
- The first element that is none of those qualifies when it carries an
  **unanswered** `AskUserQuestion` (well-formed: an array of `questions`) or
  `ExitPlanMode` — a tool block with no `toolResults` entry of its own. Those are
  the two that end a turn waiting for the user; a permission or egress prompt
  blocks *inside* a turn, where req 30 already holds the status card above it.
  A row carrying more than one is pending while **any** of them is unanswered,
  and its identity is the first, which does not move when a second arrives.
- A question the agent asked, that the user then replied past, is not lifted:
  the user's own row is not a card row, so the scan stops there.
- A **`message` element with `hideTools`** never claims the card, even when its
  message carries the tool. A question beside a groupable tool is split into a
  prose row with the tools hidden and a standalone element for the question, and
  claiming both would give two siblings the same container key.

**Every answer card gets a container of its own, keyed by its tool** —
`qa-<toolUseId>`, a sibling of the row groups rather than a row inside one —
whether or not it is the pending one, and `answerCardElements` is what finds
them all. That is the load-bearing decision, and it is not decoration. React can
only move a node between parents by unmounting it, and `AskUserQuestion` keeps
the user's selections and their typed "Other" answer in component *state*: an
interrupted question never receives a tool result, and until the answer is a row of
the chat that state is the only record there is of it. Give the pending card a container that appears
when it is pending and disappears when it is not, and answering the question
destroys the answer — `compact-conversation.test.tsx`'s "does not discard an
answer typed into a question when its turn collapses" is the standing contract
for exactly that, and it is what caught the first attempt here. With the
container keyed by the tool, the card's parent never changes: pending, it is the
last entry of the flow; not pending, it is an entry at its own position; and the
move between the two is a reorder among siblings of the scroll content.

**The chunk split generalises, and it happens at EVERY answer card** — the
pending one included, which renders elsewhere. A group is keyed by the chunk of
`ROWS_PER_GROUP` rows it belongs to, and the status card's anchor could already
split one chunk in two (req 30). An answer card splits a chunk the same way, and
a chunk can now be split more than once, so the `openedByCard` flag becomes a
`chunkSplits` counter and the suffix names the piece (`b1`, `b2`, …). It resets
at every real chunk boundary, so removing a split re-parents only the rows in
the pieces after it, inside that one chunk, and leaves every later chunk alone.

Two details there are load-bearing, and both were found by review rather than by
reading the happy path:

- **Splitting only for the NON-pending card would move the boundary as the
  question is answered**, so the rows just under it change group — and one of
  those rows is the transcript's own follow-up action card, which would lose the
  ticks the user had just made (req 19). Splitting unconditionally makes the
  boundary the same in both states.
- **The chunk the open group belongs to is tracked, not recomputed from
  `anchorsSeen`.** A split that lands exactly on a boundary opens the next
  chunk's first piece; a movable row (a task panel) can then sit in it, and
  `anchorsSeen % ROWS_PER_GROUP === 0` stops meaning "no group of this chunk has
  been opened yet". Reading it that way emitted two groups under one key — twice,
  in two different sequences. So `chunkIndex` and `chunkPiece` are carried: a
  non-movable row whose chunk differs closes the group and resets the piece, and
  a split only ever increments the piece.

**Document order stops being row order**, and one place read the two as the same:
`CompactLayout`'s anchor search walked `[data-compact-content]` in the DOM and
indexed the visibility string by that position. With an answer card rendered at
the end whatever its place in the transcript, the rows after it are off by one,
so the search can skip the wrong row. It now reads the row off the node's
`compact-row-N` id, which every row already carries for the re-parent lookup, and
falls back to the position for a node without one.

**The status card's own placement is untouched.** Idle, it is pushed at the end of
the flow exactly as before (req 6), and the pending answer card follows it;
during a turn it sits at the frozen anchor (req 30). The two rules compose
without either knowing about the other: the card leaves the view as the turn
writes, returns to the end when the turn stops, and the answer the user has to
give is still the last thing below it. Its offers are unaffected — a turn can end
with a question while the card offers actions, and both are reachable, the
question last because it is what holds the session up (req 32).

### Collapsed to a single icon (req 42)

A caret at the **bottom-right of the last card in the stack** replaces the whole
stack with one accent-bordered icon button, right-aligned so it lands in the
corner the control it replaced sat in; that button restores it. That
corner is the one nearest the composer, and so nearest the user's hand; which
card is last moves, because "Next steps" is absent with nothing to do and "Last
turn" is absent on a stale card and when the agent had nothing to say, so the
control follows it rather than sitting on a fixed card. On "Next steps" it joins
the row that already carries Submit and "Add comment…". The "Stale" mark keeps
its place in the Status cap. Both directions are the user's press: nothing in the
card's contents collapses or expands it, so a manual step arriving into a
collapsed card is legible the first time without one.

- **Where the state lives.** `shipit-status-card-collapsed-by-session` in
  `localStorage` (`getSavedStatusCardCollapsed` / `saveStatusCardCollapsed`),
  beside the per-session view state the preview target and the changed-docs
  disclosure already keep there. It is what this browser is showing, not
  something the agent or a second viewer decides, and it survives a reload and a
  session switch — which is the point, since the session it quietens is a long
  one. Only the collapsed ids are stored, so the map does not grow with every
  session opened. A card with no `sessionId` collapses per mount.
- **What the icon carries.** A count of the manual steps still outstanding, a
  count of the outstanding offers, and the "Stale" mark (req 14). Outstanding
  means anything about the row is unsent — never sent, ticked again after a send,
  or carrying a note the agent has not been told — not merely `!taken`, which
  concealed the two cases the user is most likely waiting on: a retry after a
  crash, and a note written against a step already reported. A recorded tick
  (req 44) is not one of them: it is the record of a send that happened, so it is
  counted on the selection and the notes exactly as an empty box is. With nothing
  outstanding on a current card it is the bare gauge icon of req 42, and it grows
  only by what collapsing must not conceal. Nothing marks an arrival beyond the
  count: a "new" dot would need a seen/unseen lifetime of its own to clear.
- **Session-scoped interaction state.** `owner` holds the session the sent set,
  reported steps, their recorded ticks (req 44), notes, open notes and step
  selection belong to, and a
  render-phase reset starts them from nothing when the card is handed another
  session without remounting. It is state rather than a ref precisely because the
  reset is a render-phase update: a ref survives a render React discards while
  the updates beside it do not. Those keys are a manual step's TEXT, so two
  sessions with a step worded the same otherwise shared a SENT grey and an unsent
  note — and the collapsed count then reported the second session's step as done.
  The offer selection is deliberately not reset: its keys are server-owned offer
  ids that `useChecklistSelection` already prunes, and clearing it would swallow
  an arriving offer's `defaultChecked` tick.
- **Seeing it.** `scripts/seed-inner-status-card.ts` turns
  `advanced.sessionStatusCard` on in the inner instance, and
  `seed-inner-transcript.ts` writes `SAMPLE_STATUS` onto the session it already
  seeds — markdown with a list, a last-turn line, two manual steps and three
  offers of which one is taken and one recommended, so the whole stack and the
  collapsed counts are on screen without spending a turn. The setting step runs
  **before** the transcript step: turning the setting on marks every stored card
  stale (`onSessionStatusCardEnabled`), so a card seeded first would come up
  stale with its last-turn line hidden. `DOGFOOD_SEED_STATUS_CARD=0` switches the
  setting step off; a hand toggle does not survive a reboot, because the stored
  value reads `false` both when it was never set and when it was turned off.

  The card write is NOT behind the transcript seed's already-present guard.
  That guard exists so a real turn typed into the seeded session survives, and
  the card is not a transcript row: every instance seeded before this change has
  the session and no card, so gating the card on it is how the card fails to
  appear on the one instance anybody is looking at — which is what happened. A
  card that IS there is left alone, because an agent driven in that session owns
  it from then on.
- **Focus.** The two controls live in different DOM subtrees, so the browser
  drops focus to the body on each press; a layout effect hands it to whichever
  control replaced the one pressed, and only a press arms it. A note field is
  focused by the press that opens it rather than by `autoFocus`, so reopening the
  card does not pull focus into a note the user did not ask for. Both verified in
  Chromium, where jsdom cannot see focus ordering.

## Evolving the action card (req 19, 21)

- With the flag on, `propose_actions` is absent from every tool list, so no
  description of it reaches the model (req 21), and its route
  (`api-routes-propose-actions.ts`) answers 409 naming `session_status`, so
  a resident process from before a toggle cannot post a transcript card.
  With the flag off, tool, route, validator and prompt section are untouched.
  No alias: a callable alias would carry the old tool's own instruction to
  call it and end the turn (`propose-actions.ts:87`, advertised by
  `mcp-shipit-bridge.ts:50`), which would end every turn a turn early.
- Old `actionChecklist` rows in history keep rendering and submitting.
- **Acceptance.** `handleSendMessage`'s `checklistAccepted`
  (`send-message.ts:147`) stamps an old card `submittedAt` on every
  acceptance path. It is extended to call `takeOfferedActions` for
  `sessionStatusOfferIds` — and moved, on the busy path, to after the
  `enqueue` succeeds (`send-message.ts:295` calls it before, and a full queue
  can still refuse: `turn-accumulator.ts:26`), so a refused message never
  marks an offer taken. The callback stays synchronous; the serialized write
  is chained, not awaited.

## Prompt (req 5, 20, 25)

A "Session status" section in `src/server/orchestrator/prompts/skeleton.md`
that **replaces** the "Proposing optional follow-up actions" section in the
flag-on variant. It is part of the system prompt ShipIt injects, so the
agent has it on every turn without loading anything (req 25); a skill with
a longer treatment may come later and is not part of this design. It says:
the three fields and the action list; that `lastTurn` is the one line about the
turn, and the one field that is not a delta, so a call that omits it clears it
(req 31); the status describes the session, not
the turn; call it as the last act of a turn, and call it bare when nothing
changed (req 14); a turn ending in a question needs no call; "Needs you" is what only the user
can do by hand, an action is agent work approved with a click; offers
persist — add to them, replace them when no longer relevant or when the user
asks, drop taken ones once done; reviewing or merging the PR is ShipIt's
default workflow and never an offered action — say "ready to merge" in
Status; and, carried over from the old section, no routine command
shortcuts (run the tests, lint) as offers, and a choice that needs discussion
is a question, not an offer (CLAUDE.md §5). The section is the gist; the whole
contract is `src/server/shipit-docs/session-status.md`. The tool description
repeats the rules in brief. Tests assert the section is present in the flag-on variants
and absent in the flag-off ones, never its wording.

## The card reaches the agent every turn (req 35)

The card was asked for and never shown. `agent-instructions.ts` reads the
setting only to choose which section of the injected prompt to render
(`:83`); no path put the stored card's own contents into a turn, and the nudge
carried the offer *labels* and their taken state alone. So the agent was
maintaining state it could not read, and both symptoms Nik reported follow from
that: a bare confirmation is the only honest call available to an agent that
cannot see what it is confirming, and an entry it has forgotten exists cannot be
dropped.

**The channel: the per-turn agent prefix.** Every turn's prompt is composed in
exactly two places — `runAgentWithMessage` (`ws-handlers/agent-execution.ts`)
for an interactive turn and `runDispatchedTurnInner` (`dispatched-turn.ts`) for
a dispatched one — and each joins an `agentPrefix` of notices ahead of the user
text. The card block joins that list, **last**, immediately before the user's
message: the one-shot notices keep their place at the top, and the ambient
state sits nearest the work.

Why this channel and not another, checked against the two properties req 35
names:

- **Every harness.** The prefix is message text. It reaches the CLI through the
  same prompt string on all five adapters, so nothing per-harness is needed and
  nothing can be missed for one of them — unlike `SHIPIT_SESSION_STATUS_CARD`,
  which had to be threaded through five adapter tool lists and two Claude
  allowlists.
- **A resident agent.** A process that outlives its turn is *sent the next
  message* and builds no run params (`turn-executor.ts`, Claude's shortcut in
  `agents/claude/adapter.ts`), which is why the setting itself needs the
  retirement machinery under "Setting". The prompt is the one thing such a turn
  does still carry, so the card rides it with no retirement at all.

**Two turns carry no prompt of ShipIt's, and the next turn that does is what covers
them.** Found by review, and stated here rather than built around:

- A **CLI-started turn** — a resident Claude that starts a turn of its own when a
  background task completes — is *adopted* (`turn-executor.ts`,
  `adoptInFlightTurn`). ShipIt composed no prompt for it, so there is nothing to
  put the card in.
- A **native `/goal` command turn** (docs/297) is delivered verbatim, because the
  harness reads it as a command only when the prompt is exactly the command.
  Every other prefix entry is excluded there for the same reason.

Both are still checked for a status update, and a turn of either kind that does not
write the card records the ask on the card (req 38), where the next turn with a prompt
reads it. The agent is therefore never asked to reconcile the card without being shown
it; on these two paths it is shown it one turn later. That is what req 35's last
sentence covers, and it needs no mechanism of its own.
- **Not the system prompt.** It renders once at module load into a frozen
  per-variant constant and the CLI string must stay byte-stable
  (`prompt-architecture`); per-session content there would cost a cache miss
  every turn.
- **`pendingAgentNotice` is the precedent for the shape, not the mechanism.**
  It is a *take*: consumed by the turn that carries it, so it rides exactly one
  turn. The card is standing state and must ride every turn, so it is read and
  never consumed — which also means no re-parking path (`dispatched-turn.ts`
  keeps one for the notice) and nothing to lose when a dispatch fails setup.

**When nothing is sent.** The block is empty — the prefix is byte-for-byte today's —
when the setting is off, and on the turns the other prefix entries already skip:
compaction, whose prompt is an instruction to summarise, a verbatim goal command, which
the harness reads only when the prompt is exactly the command, and a `postTurn: "none"`
driver-owned turn, which is never checked for an update either. A session with **no
stored card** used to be in that list; since req 38 it carries a one-paragraph block
asking for the first card, because the nudge turn was what asked for it before.

**What it contains, and what it costs.** `formatSessionStatusContext`
(`services/session-status.ts`) renders the status, the manual steps, and every
offer with its `id`, label, description and whether it has been sent — the
whole of what req 35 asks the agent to reconcile.

- **The offer payload is included**, though it is the one long field. Dropping a
  finished offer while keeping the others means sending the others back with
  `replaceActions: true`, and an offer whose payload differs by a byte arrives
  as a *new, untaken* offer. Listing the payload is what makes that a copy
  rather than a reconstruction.
- **`lastTurn` is deliberately absent.** It describes the turn that produced it,
  every write rewrites or clears it (req 31), and showing the previous turn's
  line invites carrying it forward — the one thing req 31 rules out. Freshness
  is absent for the same reason: the agent is being asked to reconcile the
  card's contents, and whether it currently reads stale changes none of them.
- **The cap is 8000 characters** (`MAX_STATUS_CONTEXT_CHARS`), and **it falls on
  the payloads, not on the offers**. The fixed part is bounded by the field
  limits the validator enforces — `status` 2000, ten `needsYou` entries of 1000
  (req 45) — and the offer list, which has no count limit (req 18), is the part
  that grows. Since req 45 the fixed part alone can pass 8000 on a worst-case
  card; the block then lists no offers and forbids `replaceActions`, and runs
  past the cap by what the steps hold, because steps are never dropped. The
  block is rendered at the fullest detail that fits: every payload, then none,
  then no descriptions either, and only when the ids and labels alone will not
  fit does the listing itself shrink. Dropping offers first would be the wrong
  order twice over — req 35 asks that the agent see *each* offer, and an offer it
  cannot see is exactly the one a `replaceActions` would silently drop. So
  whenever the listing is anything less than complete the block says so and sends the
  agent to `shipit session status` (req 48), which prints the card whole: before req 48
  it told the agent not to replace the list that turn, which left a finished offer past
  the cap visible and undroppable. A large card now costs a fetch before a replacement,
  never offers. **No field is ever truncated mid-value**: a half-printed
  payload is one the agent would echo back as a changed offer, which silently
  re-creates the offer it meant to keep.
  A worst-case card therefore costs about 2k tokens a turn; a real one costs a
  few hundred. The cost accumulates in a long conversation — each turn's copy
  stays in the history behind it, as every per-turn notice does — which is the
  other reason the cap is on the block rather than on the stored card.

**The block closes with the reconciliation** (req 39, `prompts/status-card-reconcile.md`).
It used to open with one sentence — "Reconcile it before the turn ends" — with the card's
data after it; the measurement is why it moved. The same words are now the last thing in
the block, ahead of the user's message: go through it line by line, is this manual step
still outstanding, is this offer still worth offering. `prompts/status-card-missed.md`
sits immediately above it when an ask is outstanding (req 38), and
`prompts/status-card-absent.md` is the whole block for a session with no card.

**Each entry carries its age** (req 40). `turnSeq` on the card is the clock: it moves
once per settled turn, in `settleSessionStatusCard`, which is the only place a turn
touches the card and therefore the cheapest honest source there is — no counter, no new
table, one field on a JSON blob that was already being written. An offer records
`offeredSeq` when it is created (and keeps it through a `replaceActions` that repeats it
unchanged, alongside `offerId`), `takenSeq` when the user sends it; a manual step is a
plain string with no identity (the req 37 receipt), so `stepSeq` rides index-aligned
beside `needsYou` and is matched by text on each write. A card or an entry written before
req 40 has no seq and prints "at an unrecorded turn" rather than an age of zero — and
**keeps printing it**: a step already on the card whose turn was never recorded stores
`null` rather than the current one, so a bare confirmation, which reviews nothing, cannot
make the oldest step on the card read as the newest. Only introducing a step gives it a
turn.

**Wiring.** `SystemTurnDeps.sessionStatusContext?: (sessionId) => string` — the
gate and the read together, so a dispatched turn needs neither the session
manager nor the credential store — is wired at the two sites that already supply
`agentCardMode` (`runner-registry-factory.ts`, `ws-handlers/agent-execution.ts`)
from the shared `sessionStatusTurnContext` helper, which `runAgentWithMessage`
calls directly.

### The block belongs to the attempt, not to the turn

A turn is submitted more than once. `executeAgentTurn` is re-entered, with the same
`TurnInput`, by the quota failover (`retryOnNextAccount`) and the auth heal (a third,
lost-conversation recovery, was removed by docs/007) — and both can fire
*after* the attempt has done real work, because the provider refuses on a later request
in the same turn. The prompt was composed once, at the top of the turn, so the retried
attempt read the card as it stood before any of that work: the `session_status` write
whose tool call had answered "The status card above the input field is up to date" was
gone from the block, and an offer the user's submit had already taken was printed as
still outstanding, payload and all. Reported from a session where the agent then redid a
finished investigation and told the user about it twice.

The stored card was never wrong — `sessions.session_status` held the newer write and the
`takenAt` throughout. Every write that *merges* anything runs inside `runStatusExclusive`
against a row it reads under the lock, with no await between the read and the write; the
two writes outside that chain lose nothing — `markRewound` reads the row itself to
flip one flag, and the fork copy writes the **new** session's row. Only what reached the
agent had rewound. So the durability the tool promises is not a property of the store
alone: it is a property of what the *next submission* shows, and a frozen prompt breaks it
without touching a byte of the record.

So the composition site now hands the executor the block it inserted **and the offset it
put it at** (`TurnInput.statusContext`), and `executeAgentTurn` swaps its own rendering in
for it on entry — once per attempt, before the closures that capture the prompt, so the
echo check that identifies a CLI replay still compares what was submitted. Both halves are
load-bearing, and review found the second. Without the text, a prompt composed **without**
a block — a compaction, a verbatim command, a driver-owned turn — could be given one.
Without the offset, a search would rewrite the FIRST copy of that text in the prompt, and
the prompt can hold more than one: a parked rebase follow-up carries arbitrary agent prose
ahead of the block (`services/rebase-followup.ts`), and the user's own message follows it.
The offset comes from `locateStatusContext`, which takes the *last* occurrence in the agent
prefix — the block is that prefix's last entry, and the prefix heads the prompt — and the
swap happens only where that text still sits at that offset. An empty current rendering —
the setting turned off mid-turn — leaves the prompt alone, since with the card off it is
not ShipIt's to edit (req 21).

Re-delivering the user's own message to a retried attempt is intended and unchanged: the
attempt that failed produced no result, and that message is the turn. What stops the
agent redoing finished work is the block, which now says the offer was already sent and
what the last attempt wrote — so the record and the prompt agree again.

## Fetching the card in full (req 48)

The per-turn block withholds the payloads before it drops an offer, by design
(req 35: an offer the agent cannot see is the one a replacement would silently
drop) — so the usual shape past the cap is every offer listed and no payload
printed, and only a card whose ids and labels alone will not fit loses offers from
the listing too. `replaceActions` requires every kept offer to be repeated
**byte-exactly** (req 17: `id` is a name, the server owns identity, so an offer
whose payload differs by a byte arrives as a new untaken one). Those two correct
decisions met and made a dead end: past the cap the agent could see
a finished offer and had no call that removed it — the payloads it would have to
repeat were the part not printed — and the notice sent it to `actions` *without*
`replaceActions`, which is the one path that can only add. The card then filled
with finished offers, reported by the agent it happened to:

> Three done follow-ups still show on the card … I could not remove them,
> because the card did not print the other offers in full.

**The mechanism: a read of its own.** `shipit session status [--json]`, backed by
`GET /api/sessions/:sessionId/session-status` (`containerAccessible: true`, the
same path as the write, beside it in `api-routes-session-status.ts`), relayed by
the worker as `GET /agent-ops/session/status`, rendered by
`formatSessionStatusCardFull` (`services/session-status.ts`) — which shares
`offerBlock` and `turnsAgo` with the block, so the fetched copy and the per-turn
copy read the same and an offer can be copied from either.

It is **uncapped and withholds nothing**: the status, the last-turn line, every
manual step with its age, and every offer with its description, `defaultChecked`,
payload, sent state and both ages. `--json` adds the same thing structured, with
the ages as numbers (`turnsAgoCount`).

**And it ends with the offers as a copyable JSON array** — exactly the `actions`
items the tool takes, nothing server-owned beside them (`copyableOffer`). Found by
the independent review, and the reason the readable listing is not enough on its
own: `offerBlock` interpolates each value into a line of its own, so a payload
holding a line like `  payload: …` is indistinguishable from the field boundary and
two different offers can render **identically** — reproduced against the real
formatter and the real validator. A replacement built from that re-creates the offer
it meant to keep, which is the harm req 48 exists to remove, so the fetch tells the
agent to copy from the JSON and not from the lines above it.

The payload is therefore printed twice — once in the readable listing, once in the
JSON — which doubles the biggest field. Kept on purpose: the readable listing is what
the per-turn block looks like, so the fetched copy reads the same as the one the agent
already knows, and the cost is a rarely-run deliberate read whose size the card bounds.
Printing it only as JSON would save that, and would make the agent read escaped strings
to decide which offer is finished.

**It is a read.** The route writes nothing: no `writeSeq`, no `fresh`, no
`nudgePending`, and it does **not** set the turn's `statusUpdated`, so fetching
the card never answers the update the turn owes. It needs no runner either —
unlike the write, whose 409 exists to pin the credit on a turn. Guarded by
`integration_tests/session-status-route.test.ts` → "is a read".

**Why not the three cheaper shapes.**

- **Widening the `session_status` reply.** A bare call *is* the "nothing moved"
  confirmation (req 14), and it is a write: it bumps `writeSeq`, marks the card
  current and credits the turn. Reading through it would cost a write every time
  and would mark the card current *before* the agent had reconciled it — and the
  reconciliation needs the payloads *first*, so the read has to precede the
  write it informs. The reply therefore keeps naming ids and labels only.
- **Raising `MAX_STATUS_CONTEXT_CHARS`.** A card can grow past any cap, so this
  moves the dead end rather than removing it, and it pays per turn in a cost that
  accumulates down the conversation. The cap stays where it is.
- **An id-based `removeActions: ["id"]`.** It would remove the symptom by routing
  around req 17's identity rule, and req 48 asks for the fetch. Left as a question
  for the user rather than shipped beside it.

**`lastTurn` is in the fetch and absent from the block.** The block omits it
because showing the previous turn's line invites carrying it forward, which req 31
rules out; the fetch is a deliberate read of the whole stored card, and its label
("not a delta: your next call rewrites this line or clears it") turns the same
risk into the reminder.

**What the fetch cannot carry: a manual step's reported state.** Nothing stores it
— a tick and a note ride one message and are gone (the req 37 and req 44
receipts), and the record of a tick is per-browser React state in
`SessionStatusCard.tsx`. So the fetch lists the steps as the agent wrote them,
with their ages, exactly as the block does; a step the user has done is learned
from the submit message, as before. The fetch claims nothing about it.

**The notice at the cap now names the way out** rather than forbidding the only
call that could tidy the card: `REPLACE_UNSAFE` sends the agent to
`shipit session status`, still refusing a replacement composed from the
incomplete listing alone. `prompts/status-card-reconcile.md`, the injected
`prompts/session-status.md`, the tool description and
`src/server/shipit-docs/sessions.md` say the same thing in their own words.

## Tests

Names below are the design's; where the build put a test somewhere else, the
built file is named in brackets. Every one of them exists.

- `session-status-validation.test.ts` — `lastTurn` trimmed, an empty one read as
  no line, its cap below the status's; limits; a bare call is valid;
  `needsYou: []` is a clear; empty list only with `replaceActions`; items
  through `validateActionItems`.
- `services/session-status.test.ts` — reconciliation (unchanged item keeps
  `offerId` and `takenAt`; changed payload → new untaken offer; replace;
  clear); `takeOfferedActions` with an unknown id marks nothing; `writeSeq`
  moves only on agent writes; `settleSessionStatusCard` with an old `writeSeq`
  touches nothing, counts a turn that wrote as well as one that missed,
  and is cleared by the next call; writes serialize per session; `lastTurn` rewritten by each write and
  dropped by one that omits it, the bare confirmation included (req 31); the ask
  decision table on a snapshot (each "no" condition; plain turn → ask); the block
  closing with the instruction (req 39), carrying the miss notice only while one
  is outstanding, and printing each step's and each offer's age, with an entry
  stored before req 40 saying it has none.
- `api-routes-session-status.test.ts`
  [`integration_tests/session-status-route.test.ts`] — validate → persist →
  `statusUpdated`; a bare call with a stored card → current, `writeSeq`
  moved, nothing else changed; a bare call with no stored card → 400
  naming `status`; 409 without a runner; the reply lists offers; the last-turn
  line carried through and dropped by the next write, the bare one included
  (req 31).
- `api-routes-propose-actions.test.ts`
  [`integration_tests/propose-actions-route.test.ts`] — 409 under the flag;
  unchanged otherwise.
- Delivery — `sessions.test.ts`: list rows leave out the card, the goal, the
  replay and the notice, and equal `toListRow` of the full session;
  `onDetailsChanged` names the session on each card write, shown goal change and
  conversation clear, and survives a throwing listener.
  `integration_tests/sse-snapshot.test.ts`: the card and the goal are not on the
  `session_list` frame, and reach the open session's socket at attach and on each
  change, and only its own. Client: `session-details.test.ts` (kept by session
  id, dropped on a switch), `session-rows.test.ts` and `useServerEvents.test.ts`
  (unchanged rows keep their objects), `MessageList.test.tsx` (another session's
  card is not shown).
- `prepared-dispatch.test.ts`, `queue-drain.test.ts` — `silent` survives
  `toQueuedMessage` → `queuedMessageToDispatchOptions`.
- `integration_tests/dispatched-turn-race.test.ts` — a dispatched turn retires a
  resident spawned with the other value of the setting.
- `integration_tests/restart-turn-adoption.test.ts` — the adoption paths an
  in-flight turn takes across a restart. The nudge marker it used to carry went
  with the nudge turn (req 38): the ask now lives on the card, so it survives a
  restart without travelling through the worker at all.
- `turn-status-settlement.test.ts` — the settlement driven through the real
  executor: stale at once and the ask in the NEXT turn's prompt, with no turn of
  ShipIt's own; no stale mark and no ask after a compaction the user asked for or
  one ShipIt started, while a wrapped compaction command and a turn the CLI
  starts after a compaction are both checked (req 36); no ask after a question or
  a plan (`awaitingUserAnswer`), a crash, a `postTurn: "none"` driver turn, or
  with the setting off; one ask however many turns miss in a row; a predecessor
  settling after its successor wrote leaving the card current; a streaming
  `agent_result` + `done` counting the turn once. And req 38's three recovered
  shapes, each the reproduction of a gate that used to drop the miss silently: a
  turn that used **no tool at all**, a **steered** turn, and one whose resident
  agent holds **background work**.
- `turn-retry-status-context.test.ts` — the reproduction of the frozen prompt on a
  dispatched turn: an attempt that takes the user's offer and writes the card, then a
  quota refusal, and the retried attempt reading the write and the taken offer rather than
  the card from before them. Beside it, the two shapes the swap must not change — a prompt
  composed without a block stays without one however often it is retried, and the setting
  going off mid-turn leaves the prompt byte for byte — and the helper's own unit cases,
  which cover the same text appearing in a notice BEFORE the block and in the user's
  message AFTER it, and a prompt whose block has moved.
- `integration_tests/session-status-retry-prompt.test.ts` — the same guard on the OTHER
  composition site, through `buildApp`: an ordinary composer message carrying an offer
  submission, a `session_status` call, a quota refusal, and the retried attempt's prompt.
  The unit-level guard drives the runner's dispatch and so cannot see this path — found by
  review, after dropping the interactive site's handoff left it green.
- `sessions.test.ts` — `lastTurn` through the column and back, and a card
  stored before the field existed read as one with no line (req 31);
  `integration_tests/rewind-fork.test.ts`,
  `services/session-fork-merge.test.ts` — the lifecycle marks.
- `send-message.test.ts` — offers taken after admission on each path, not
  on a refused enqueue; old cards still get `submittedAt`.
- `settings.test.ts` [`integration_tests/settings-derivation.test.ts`] — the
  save hook fires on false → true, and the toggle hook in both directions;
  the sweep itself is `services/session-status.test.ts`
  (`markAllSessionStatusesStale`) and the resident retirement is
  `resident-spawn-guard.test.ts`.
- Integration (`integration_tests/session-status-settlement.test.ts`, FakeClaude):
  the whole path in one tree, asserted as the outcomes a viewer can see — a turn
  without the call → stale at once, no turn of ShipIt's own and no `[ShipIt]` row,
  and the next turn's prompt carrying the miss notice; that turn calls the tool →
  fresh, ask dropped; a turn that ignores it → no third turn and the ask still
  outstanding; a session with no card → asked for its first one (req 22, 38); a
  question turn → no ask; a compaction → neither; a queued successor → runs next
  with nothing queued behind it; a steered turn → the ask recorded with the
  resident process untouched (req 34); a resident agent spanning a toggle →
  retired and respawned with the other prompt and no spawn flag; flag off → no
  card, no mark, no ask, and a card stored before the toggle left untouched. The
  races underneath those outcomes — the settlement snapshot, the `writeSeq`
  guard, a predecessor exiting long after a later turn wrote — are pinned where
  they are decided, in `turn-status-settlement.test.ts`
  and `services/session-status.test.ts`; this file demonstrates the outcome, not
  the mechanism. The per-harness flag-off tool lists are byte-for-byte in
  `mcp-tool-spec.test.ts` and each adapter's `mcp-writer.test.ts`, which is where
  the spec is chosen.
- `MessageList.test.tsx` [`src/client/components/MessageList.test.tsx`] — the card renders after the last transcript row
  inside the scroll content, and not at all without a stored status. Req 30:
  while a turn runs the card keeps its place and the turn's rows — the user's
  own message included — render below it; the turn stopping puts it last again;
  the move does not remount it, so an offer ticked before the turn is still
  ticked after and a submitted one stays greyed and tagged through the move and
  back; a viewer joining mid-turn anchors at the end of what it has; the empty
  transcript a session switch leaves behind is not an anchor; a streaming reply
  renders below the card; a tool group straddling the boundary falls below it;
  and a group past the card's own keeps its DOM node when the anchor moves.
  Req 32: a turn ending with a question puts the voice note and the status card
  above it and the question last; the same with offers on the card, and the same
  with no card stored at all; the question is not remounted when the voice note
  lands after it, nor when the conversation moves past it, so a typed answer
  survives both; a trailing follow-up action card keeps its ticks when the
  question is answered; every group keeps a distinct key when an answer card
  splits a chunk exactly on a boundary; a question the user replied past is left
  where it is.
- `MessageList/CompactLayout.test.tsx` — a row's visibility is read off its id
  rather than its place in the DOM, which req 32 separates; the reading anchor is restored when
  the card's anchor moves with the visibility string unchanged, under the
  card's own guard rather than the auto-follow one; and the anchor row is
  re-found when the reflow remounted it.
- `MessageList/hooks/useMessageScroll.test.tsx` — `canPreserveAcrossCardMove`
  asks the container, so a dispatched turn's user row arming auto-follow does
  not suppress it, and a reader at the bottom is left alone.
- `MessageList/pending-answer.test.ts` — the question the conversation ends
  with, found past a trailing voice note, a trailing task panel and a trailing
  sub-agent chip, and inside a message that also carries the agent's prose;
  claimed exactly once when that message also carries a grouped tool; pending
  while any of two questions on one row is unanswered; a plan waiting for
  approval; and `null` for an answered question, one the user replied past, a
  malformed one, and an ordinary conversation (req 32).
- `SessionStatusCard.test.tsx` — the last-turn line above the status with both
  labelled, and hidden on a stale card (req 31); the markdown status; the two subtitles; the
  manual-step toggles and their "I've done this" names; "Stale" only when
  stale; selection keyed by `offerId` survives a replacement as a new
  unselected item; a sent row greyed, unticked, tagged SENT and still tickable;
  stale card's offers selectable; submit carries `sessionStatusOfferIds` and
  per-offer provenance, and rides with the reported steps; a step submitted
  alone carries no offer ids. Req 37, one guard per state the row can be in:
  the field absent until the control is pressed and opening it ticking nothing;
  a note on an unticked step sent as an answer and on a ticked one as a detail;
  each note under its own step when several go at once; an answered step greyed
  and its note cleared; a refused submit keeping the note AND the retry sending
  the same message; the field surviving a blur, empty or not, and a Submit
  pressed with an empty one open still submitting; the control closing the field
  and dropping the note; a note of whitespace marking and sending nothing; a new
  note on a sent row reading ANSWERED beside SENT; the note carried into "Add
  comment…"; two identical steps each carrying their own note through to the
  message; the control outside the label, which is where the browser's rule can
  be seen (jsdom forwards no label activation); and no note control on an offer.
- `ActionChecklist.test.tsx` — `renderTrailing` and `renderBelow` rendered
  outside the label and inside the row's tint, neither present when the caller
  supplies neither, and `tag` shown beside the label on a taken row as well.
- `action-checklist-message.test.ts` — the done/answered split, a step that is
  neither dropped, the marker leading whichever block is first and appearing
  once, plural headings, and the two boundaries: every line of a multi-line note
  indented, a step's own text folded onto one line, and "Add comment…" composing
  by the same rule.
- `SessionStatusCard.test.tsx` (req 42) — the collapse and the reopen; the
  state kept per session across a remount and a rerender into another session;
  the counts, including an offer ticked again after a send and a note written
  against a step already reported, which are what a `!taken` count concealed;
  the stale mark while collapsed; ticks and notes surviving a collapse; no
  reported step or note carried into another session; and focus handed to the
  control that replaced the one pressed. Each was reproduced red by mutating the
  fix it guards.
- `ActionChecklistCard.test.tsx` — unchanged behavior after the split.
- `agent-instructions.test.ts` — section present in flag-on variants, absent
  in flag-off ones.

**What the dogfood instance cannot show.** Local mode has no session worker, so
`LOCAL_SHIPIT_BRIDGE` is `null` (`local-agent-mcp.ts`) and **no** shipit MCP tool
reaches an inner agent — `session_status` and `propose_actions` alike. So an
inner turn can never satisfy the ask (it answers that the tool is unavailable),
so an inner session's card stays stale and every inner prompt carries the notice.
Everything around the tool is observable there — the mark, the block in the
prompt, the card, submission, the toggle — and the call itself is the route's own
tests.

## Key files

- `src/server/shared/settings-catalogue/global-settings.ts` — the declaration; `src/server/orchestrator/services/settings.ts` — the save hook.
- `src/server/session/mcp-tools/session-status.ts`, `src/server/session/mcp-shipit-bridge.ts` — the tool and its registry entry.
- `src/server/session/agents/*/adapter.ts`, `src/server/session/agents/claude/process.ts`, `src/server/session/mcp-config-controller.ts`, `src/server/shared/types/agent-types.ts` — tool lists, allowlists and the flag in the config context and spawn env.
- `src/server/session/mcp-tool-spec.ts` — `shipitToolSpec`, the one place the offer tool id is chosen, so each harness keeps its own order and the flag-off spec stays byte for byte.
- `src/server/orchestrator/ws-handlers/agent-execution.ts`, `src/server/orchestrator/dispatched-turn.ts` — resident reuse check against the flag, one helper for both.
- `src/server/orchestrator/resident-spawn-guard.ts` — `releaseResidentOnStatusCardChange` and the per-process record of the value it was spawned with.
- `src/server/session/agent-ops-routes.ts` — worker relay.
- `src/server/orchestrator/api-routes-session-status.ts` — the write route and the req 48 read beside it; `api-routes-propose-actions.ts` — refuses under the flag.
- `src/server/session/agent-shim/shipit-session.ts` (`handleSessionStatus`), `agent-shim/shipit.ts` — `shipit session status`, the agent's fetch (req 48).
- `src/server/shared/session-status-validation.ts`, `src/server/shared/propose-actions-validation.ts` — envelope; shared `validateActionItems`.
- `src/server/orchestrator/services/session-status.ts` — record, settle, take, the block (`formatSessionStatusContext`), the uncapped fetch rendering (`formatSessionStatusCardFull`, req 48), `shouldCarryStatusNudge`, the seq bookkeeping behind req 40.
- `src/server/orchestrator/prompts/status-card-reconcile.md`, `status-card-missed.md`, `status-card-absent.md` — the block's three pieces of prose.
- `src/server/orchestrator/turn-executor.ts` — `settleTurnFacts` and the one card write it makes; `harnessCommand` and `statusContext` on `TurnInput`, the latter swapped for the current rendering on every attempt.
- `src/server/orchestrator/turn-accumulator.ts` — `statusUpdated` and `awaitingUserAnswer`; `ws-handlers/agent-listeners.ts` sets the second from the turn's tool blocks.
- `src/server/orchestrator/ws-handlers/send-message.ts` — acceptance after admission.
- `src/server/orchestrator/ws-handlers/rollback-handlers.ts`, `src/server/orchestrator/services/session-fork-merge.ts` — stale on rewind, copy-as-stale on fork.
- `src/server/orchestrator/sessions.ts`, `src/server/shared/database.ts`, `src/server/shared/types/domain-types/session.ts` — column and type.
- `src/server/orchestrator/route-registry.ts` (`sendSessionDetails`), `SessionManager.onDetailsChanged`, `SessionListRow` / `toListRow`, `src/client/hooks/message-handlers/session-details.ts`, `sessionDetails` in `src/client/stores/session-store.ts` — Delivery: the card on the open session's socket, off the session lists.
- `src/server/orchestrator/prompts/skeleton.md` (the `{{FOLLOW_UP_ACTIONS}}` slot), `prompts/propose-actions.md`, `prompts/session-status.md`, `src/server/orchestrator/agent-instructions.ts` — the two variants.
- `src/client/components/SessionStatusCard.tsx`, `src/client/components/ActionChecklistCard.tsx`, `src/client/utils/action-checklist-message.ts`, `src/client/components/MessageList/MessageList.tsx`, `src/client/components/message-markdown.tsx` — the element, the shared checklist, the wrappers, the render slot at the end of the conversation, and the markdown every field renders through.
- `src/client/utils/local-storage.ts` — `getSavedStatusCardCollapsed` / `saveStatusCardCollapsed`, the per-session collapsed state (req 42).
- `src/client/components/MessageList/pending-answer.ts` — which elements render a card the user answers, and which one the conversation ends with (req 32).
- `src/client/components/MessageList/hooks/useMessageScroll.ts` — follow-the-bottom state, reset on the displayed session (planning#595) and re-armed when its PR merges (req 47).

## Rejected alternatives

- **Claude Stop hook** for the nudge — Claude only; one universal mechanism
  was chosen.
- **`pendingAgentNotice` on the next user turn** — the card stays stale until
  the user acts (req 11).
- **Deriving the card from `runner.turnSummary` or a small-model call** — the
  last message is already on screen; a summarizer is not the agent's own
  knowledge.
- **A runner-level "nudge pending" flag** — consumed by a compaction turn or a
  racing user turn, and gone with the process. Req 38's flag is not that one: it
  is on the stored card, it is read rather than consumed, and only a
  `session_status` call clears it.
- **An `idle` listener for the decision** — `idle` fires twice on the
  streaming path and once from worker reconciliation with no turn behind it.
- **An alias for `propose_actions` under the flag** — see "Evolving".
- **The card on every session list row** — what shipped first. Every tab got every
  sidebar session's card again on each `session_list`, two or more times per turn of
  any session. See "Delivery".
- **Change notices over SSE, the first value on the socket** — two channels have no
  shared order, so an attach-time read could land after a newer notice and show an
  older card. One socket carries both.
- **A second MCP tool for the req 48 fetch** — a tool's schema rides every turn on every harness and would need the five adapter tool lists and the two Claude allowlists the setting already threads through, for a read the agent needs rarely. The shim subcommand costs nothing per turn and is reached identically from every harness.
- **Opacity, colored rails, state words in a header, a transcript notice**
  for freshness — the label in the corner is what the user chose.

## Agent decisions

Choices the human did not state, made to close gaps the reviews named.
Each is reversible without touching a numbered requirement.

- The update flag is sticky within a turn: an agent that writes the card and
  then keeps working still counts as updated; ordering is not verified.
- Rewind and conversation reset mark the card stale rather than clearing it.
- A fork copies the parent's card, marked stale.
- Offer identity is server-owned; an unchanged item keeps its identity and
  taken state across a replacement, a changed one does not.
- Provenance (`offeredAt`, `headSha`) is per offer.
- A successor turn running or queued defers the check to that turn's end;
  `postTurn: "none"` driver-owned turns are not checked.
- The setting is global scope on the advanced tab.
- The status card has no single-button variant. (Its earlier "one Send, no
  comment shortcut" is withdrawn — Nik ruled the card extends the action card
  rather than reducing it, req 26.)
- A per-step note is client-side only: nothing stores it, so `needsYou` keeps
  its shape (a list of strings) and a step keeps its text as its identity.
- An answered step greys as a reported one: the agent has been told either way.
- Every tool field is a delta on the stored card: omitted means unchanged,
  `needsYou: []` clears; a bare call with no stored card is refused. `lastTurn`
  is the exception, for the reason req 31 gives.
- The last-turn line is hidden on a stale card rather than cleared from the
  record, so turning the card current again does not need a second write.
- The rule that a card waiting for an answer goes last is stated for the two
  cards that END a turn that way (question, plan approval), not for every
  blocking prompt: a permission or egress prompt blocks inside a turn, where the
  card is already held above it by req 30.
- A `session_status` call whose awaits straddle a turn reset still writes the
  card but does not set `statusUpdated`: the write is right either way, and a
  successor inheriting the credit would escape the ask it is owed. Since req 38 a
  stopped turn is asked rather than exempt, so the cost of the skipped flag is
  one notice on a card the agent did write — a notice, not a turn.
