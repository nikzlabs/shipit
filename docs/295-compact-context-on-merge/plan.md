---
issue: planning#522
title: Compact the context when a merged session continues
description: A merged session compacts its context before the next turn — offered as a second composer checkbox, on typed and programmatic continuations alike — so it starts the next slice with a clean context as well as a clean tree.
---

# 295 — Compact the context when a merged session continues

> **Changed 2026-10-17:** the compaction untick is kept for the session, not spent by one message (req 5), the PR card menu shows and changes it (req 16), and it also stops a continuation that has no checkbox (req 17) — see [The compaction choice is kept for the session](#the-compaction-choice-is-kept-for-the-session-req-5-req-16-req-17). Where the sections below say an untick applies to one message, that now holds for the reset control only.

> **Changed 2026-10-12 by [docs/329-user-steers-every-turn](../329-user-steers-every-turn/plan.md) part 3.** The compaction ahead of a turn is no longer a system turn and holds no flag: it runs on the process a typed turn would use, the claim on `running` keeps other turns out from the decision to the compaction, and the rule of docs/329 part 2 keeps messages out of it.

Implements [requirements.md](./requirements.md). Extends
[docs/218 — Auto-update a merged session's branch to latest base](../218-auto-reset-merged-branch-on-continue/plan.md)
and reuses the compaction primitive from
[docs/178 — Context Compaction](../178-context-compaction/plan.md), which
[docs/276](../276-headless-compaction-triggers/plan.md) extended to all four
harnesses.

## Shape

**Two ordinary turns, in order** — what a user already gets by pressing compact
and then sending their message:

```
message arrives on an eligible merged session
   → the message goes on the QUEUE
   → a `/compact` turn runs                          (an ordinary turn)
   → its post-turn drain starts the user's message   (an ordinary turn)
      → which runs the docs/218 reset and carries the merge prefix
```

No new lifecycle state: at every instant the session is running exactly one
ordinary turn and the message is in the queue. `executeAgentTurn` owns both
turns' `running`, delivery, readiness, cancellation, transcript accumulators and
persistence, as it owns every other turn's.

Both transports make the same decision (req 13), for the planning#333 reason:
docs/218 scoped its reset to the interactive path, and an Agent Interface SDK
click, a `shipit session message` and a notify-on-merge wake then all continued
on a branch still sitting on merged commits. The composer checkbox is the
per-send intent for a message the user sends from the ShipIt view — typed, a
card button, or a message from an agent-built page (req 14). A continuation
with no view has no checkbox and follows the global setting, exactly as the
reset does.

## The pieces

- **The decision** — `compact-before-turn.ts`, `shouldCompactBeforeTurn`. Gates,
  in order: the per-send untick (req 5), the shared setting (req 11), the
  harness capability (req 10), an armed conversation replay (the next spawn
  starts a conversation from it, which a compaction turn would pre-empt), a
  resident holding background work (docs/260 req 13), the docs/282 merge
  recheck's `unsettled` answer (the reset stands down on it, and a compaction
  without the reset's prefix loses req 7), and finally `isResetEligible` — the
  same predicate that offers the reset checkbox (reqs 1, 3, 13). Fail-safe
  false throughout (req 9).
- **Two takeovers** — `ws-handlers/send-message.ts` for a typed send (and,
  through the same `runCompactionAhead` helper, the WS queue drain for a
  message that queued behind another turn), `dispatched-turn.ts` for a
  continuation the user did not type. Each puts the message at the **front** of
  the queue — it was next and stays next, so an entry queued earlier cannot
  overtake it — with `compactContext: false`, which says the true thing that
  stops a loop: the compaction for this message has already happened, while the
  *session* stays eligible. Then it runs the `/compact` turn as a **system
  turn**: a send arriving meanwhile queues behind it instead of being steered
  into the compaction process (which would run it before the message it
  overtook, without that message's reset). `systemTurnInProgress` is held from
  the moment the decision starts — an idle resident streaming process would
  otherwise take a send arriving mid-decision — and released if the answer is
  no. The compaction's own drain is the one interactive drain allowed to run
  under the flag, and it is also what **clears** it: a streaming compaction
  reuses the resident process, and the turn that follows strips its listeners
  before the `done` that would have cleared it in `finishTurn`. The dispatched
  takeover runs before attachment resolution (the drain redoes it) and excludes
  `postTurn: "none"` for the reset's reason: a rebase-resolution turn is a step
  inside a git operation, and compacting there would summarise away the
  conflict context.
- **`silent`** — the one new field on the dispatch shape (and, because the
  queue narrows nothing, on the queue shape). ShipIt started the compaction
  turn, so it gets no user bubble and no user row; the compaction card is the
  record. A value, not a mechanism: the executor already
  takes `emitUserEcho` and `persistUserMessage` as inputs.

## Ordering, and why the merge notice survives (req 4, req 7)

The docs/218 reset runs on the **user's** turn, after the compaction. Its
`[System] …PR was merged…` prefix is built after the summary exists and is
handed only to the turn that carries the user's message, so it cannot be
absorbed into the summary. Reversed, the agent would start holding a paraphrase
of the warning instead of the warning. The compaction turn is a `/compact`, so
it skips the reset and every prefix, as a typed `/compact` already did.

The user's turn resumes the right agent session: `buildRunParams` reads
`agentSessionId` fresh from the database at spawn time, not from the id captured
when the handler started.

## Custom compaction instructions

The `/compact` carries a short post-merge brief: keep the durable context (user
preferences, repo conventions, unresolved questions), reduce the shipped work to
a statement of what it changed. Claude passes instructions through to `/compact
<instructions>`; Grok lifts them into `user_context` (probed 2026-09-07 at grok
1.0.12, [docs/276](../276-headless-compaction-triggers/plan.md)). Codex's
`thread/compact/start` and OpenCode's `summarize` have no slot and ignore them.
On those two the docs/218 prefix is the only thing stopping the agent continuing
the shipped work — which is why req 7 is a requirement, not a nicety.

## The per-send intent (req 5, req 6)

The wire path mirrors `resetMergedBranch` field for field:
`WsSendMessage.compactContext?: boolean`, non-sticky, never persisted, read
independently of its sibling. Both flags ride the queue (`QueuedMessage`,
`AgentDispatchOptions`), so an untick made while a turn was running still
applies when the entry drains — including on the `/review` frame, which composes
its own prompt.

**The untick belongs to the message, and only that message leaving clears it.**
It shipped as two `useState(true)` flags re-armed by an effect keyed on the
control becoming visible, and carried on the wire only while the control was
visible. Both halves discarded a deliberate untick, silently and in the
compacting direction, because an **omitted** `compactContext` means "follow the
global setting" and the setting is on:

- Eligibility is recomputed between turns by several server paths — the
  activation, post-turn and merge-detected emitters, the debounced file-change
  recompute in `reset-eligible-watch.ts` (which requires `mergedAt` and skips
  while a turn runs), the dispatched post-turn path in
  `runner-registry-factory.ts`, and the direct emitters in
  `pre-turn-reset-hook.ts` and `api-routes-git.ts`. `computeResetEligibility`
  **fails closed**: a git read that throws answers `false` for a session that is
  perfectly eligible. One such `false`, for a reason that never reaches the
  user, re-ticks the box on the way back to `true`; and a send made while the
  control is still away carries no intent at all, which falls back to the global
  setting.
- **Component state does not outlive the composer, and the untick was the only
  thing on it that did not.** `AppLayout` renders the chat panel into a Fragment
  on mobile and a `div` on desktop, so any `isMobile` flip destroys and rebuilds
  the subtree; App's `{(showHarnessOnboarding || !showHomeScreen ||
  showNewSessionView) && …}` wrapper drops the composer whenever `showHomeScreen`
  turns true; and a page reload remounts it outright. (A WebSocket reconnect does
  **not** — `App.tsx` keeps the composer mounted and only changes its `disabled`
  prop.) Through all of those the draft text and the attachment chips came back
  from their own stores, so the composer looked untouched while a checkbox had
  quietly gone back to blue, with no signal at all.

**The root cause: a `send_message` frame that carried neither flag.** The user's
report was that it only happened when they pressed a button on an **action
card**; a typed message respected the tick. `App.tsx`'s `handleSendFollowUp` —
the `onSubmit` behind `ActionChecklistCard` — builds its own frame and never
read the composer's controls, so it reached `handleSendMessage` with
`compactContext: undefined`, which falls back to the global setting. Four
siblings had the identical omission: both release-card buttons, the
review-comments submit, and "ask the agent to review this file". `runSend` was
the only producer that carried the flags, and docs/293 had already closed
exactly this omission for the `/review` branch *inside* it — closing the class
one site at a time is what let the rest drift.

It fits every fact: **zero** `false` intents on the wire (matching the LFS
evidence that the reset ran and the compaction ran, since neither intent was
ever expressed); the send reaching `handleSendMessage` (matching the
`(activation)` echo 8 ms before the turn); and the user's untick still visibly
unticked, because the composer was never submitted and so never cleared.

**Reading the intent and spending it are one act, in one place.** A shared
*builder* was the first fix and it was not enough: the action-card path then
carried the untick and never consumed it, so one untick governed every later
message — req 5 says it applies to that one message. So `sendUserTurn`
(`client/utils/send-user-turn.ts`) owns the frame, the intent and its
consumption together, and is the **only** place a `send_message` frame is built;
a guard test fails the build if that literal appears in any other client file.
A producer that starts no turn calls `sendGoalControlFrame` — a named export a
reviewer can enumerate, not a comment anyone can copy. The consumption happens
only on a send that reached the wire, so a refused one leaves the user's choice
where they can still see it. Only an opt-out is carried: absent and `true` both
mean "do it".

**The transport does not decide it; the interaction does.** The same omission
existed on the HTTP dispatch (`POST /agent/dispatch`), which four ShipIt buttons
use — preview errors, Create PR, and the two compose-error actions. They now
pass `userInitiated`, which carries the intent and spends it; a CI auto-fix does
not, and keeps req 13. The server route and `services/agent.ts` forward the two
fields onto the dispatch shape, which already carried them.

**One snapshot for display and wire.** The composer memoises what it read while
a send reads afresh, so another tab could display an unticked box and send
nothing. `syncMergeContinueOptOutAcrossTabs` pulls a `storage` write into the
store, which both sides read.

**A click is not a programmatic continuation** (req 13 vs req 5). Req 13 sends a
continuation "the user did not type" to the setting alone, and its stated reason
is that such a continuation "has no checkbox, so the setting alone decides". A
card button is pressed by the user, in the view the checkbox is in, often in the
same breath as unticking it — the checkbox is right there, and req 5 says an
untick applies to the user's next message. These frames therefore honour it. A
continuation with genuinely no checkbox — a wake turn, a `shipit session
message` — never reaches that builder and is unaffected. This is a requirements
judgement, recorded here rather than as a new numbered requirement.

**A message from an agent-built page obeys the controls (req 14).** It first
shipped on the other side of that line: the page is in the Preview or Present
tab, beside the composer, and its message compacted while the user's untick sat
on screen. `dispatchAgentMessage` now carries and spends the intent whenever the
dispatch has `agentInterface` provenance — decided inside the helper, so its one
caller cannot omit it. The SDK also lets a page send from a timer, and the
client does not tell that from a click: an opt-out can only skip an action, and
the message that carries it is the first one after the merge, which is the
message the untick was made for.

**The other four defects.** Each is real, each is fixed here, and the host log
rules each out for the observed incident. The remount is what the log positively
supported before the action-card path was known. A remount
is the one candidate that predicts **zero** `false` intents on the wire — both
tick states re-initialise to `true` — and zero is what the server received on a
turn where the user had unticked a box. The pre-turn LFS restore fired on both
post-merge turns, which only `autoResetMergedBranchOnContinue`'s `moved: true`
path can produce, and no `opted-out` skip line exists anywhere in the retained
log; so the branch reset ran and `resetMergedBranch` was not `false` either.

The eligibility-flicker mechanism above is a real defect of the same class and is
fixed here, but it did not fire in that incident: the log holds only
`reset_eligible=true` across both merge windows, and `emitResetEligible` logs on
every path where `merged` is true, so a `false` could not have been silent. The
same goes for the control's hit target — the two buttons abutted and the compact
row had no top padding, so the apparent breathing room above its checkbox was a
live hit target for the reset control; a near-miss would have shown as exactly
one `false` on the wire, and none was sent. Both are fixed; neither is the cause.

So the reset's tick state is `mergeContinueOptOutBySession` in the PR store
(until 2026-10-17 the compaction's too), mirrored to
`shipit-merge-continue-optout:{sessionId}` in localStorage — the third durable
half of a draft, beside its text and its upload chips — and it holds only what
the user turned **off**. Nothing keys on a visibility transition. The payload
carries the intent whenever the control is shown **or** an opt-out is
outstanding; an opt-out can only say `false`, and `false` can only skip an
action, so carrying it is safe whatever the server thinks eligibility is by the
time the frame lands. The sibling `resetMergedBranch` control had the identical
shape and the identical defect, and takes the same fix.

**A send does not echo eligibility back at the composer.** `handleSendMessage`
activates the session on every send, and activation pushed a freshly computed
`reset_eligible`. That answer is a pre-turn one the same message is about to
invalidate, and it landed ~10 ms after the send — cancelling the composer's
optimistic hide and putting both controls back on screen, re-ticked, while the
turn they belonged to ran. The send now passes
`skipResetEligibleSignal`; a viewer arriving still gets the signal, and the
post-turn recompute is the authoritative answer for the turn.

## A typed `/compact` is still one compaction (req 12)

`send-message.ts` classifies an immediate `/compact`. One that had to queue
drains elsewhere — `runQueuedInteractiveMessage` or `runDispatchedTurn` — and
both re-derive the command from the text with the same parse and capability
check, so it skips the reset and the prefixes and reaches the adapter with the
compaction flag. Re-derived rather than carried on the entry, because it is
derived: the same parse against the agent that will run it.

## Visibility and failure (req 8, req 9)

Mostly inherited. The compaction turn emits `agent_compaction_started` and the
persisted compaction card (docs/178) through the ordinary turn listeners; the
user's message shows as queued while it runs. A failed compaction is a failed
turn: its error persists like any other, and every terminal path of a turn
drains the queue — including the ones where the agent process dies (CLAUDE.md
post-turn invariant 2) — so the message is never lost. Two cases needed a line
each:

- **Stop during the compaction** stops the compaction, and the message it ran
  ahead of goes back into the input box
  (`docs/330-stop-returns-queued-messages`, changed 2026-10-12: before, that
  message still ran). The message waits in the queue while the compaction
  runs, and a Stop empties the queue. The same holds when the Stop comes while
  the turn still sets up, before the compaction starts. Requirement 9 is about
  a compaction that fails, and is not changed: there the message runs.
- **A compaction turn that ends with no compaction card** — stopped before any
  output, or a backend that accepted the trigger, exited 0 and compacted
  nothing — gets a persisted `warn` notice from the turn's drain,
  `noteMissedCompaction`, so the failure is never silent on reload either.

**A dispatch's settlement is its own.** A continuation dispatched onto an
eligible session has the compaction run inside its dispatch's lifetime, so the
dispatch's `turn_result` latch (which tells *interrupted* — do not redeliver —
from *dropped* — redeliver) ignores a compaction's result unless the dispatch
asked for one, and for a delivery counts a result only while `activeDeliveryId`
is its own. Without that, a runner disposed after the compaction but before the
continuation ran reported it delivered.

**The runner stays reserved through the handoff.** `tryDrain` clears `running`
before the compaction's drain dequeues the continuation, whose own setup (the
decision, attachments, the branch reset) then runs for a while. `runDispatchedTurn`
publishes `running`, `systemTurnInProgress` and `activeDeliveryId` at entry —
`dispatchOnRunner` already did for a turn started from idle; the drains did not
— and restores them on a setup throw. One residual, of the class the executor
already accepts for the WS drain: a one-shot predecessor's `done` landing while
the reserved successor is still before its spawn finds an empty agent slot and
reads `running` as its own stale flag. It cannot be told from the docs/287
phantom adoption by state alone, and it self-heals at the successor's executor
entry. And `systemTurnInProgress` describes the
*current* turn: the executor assigns it for every turn at start, and a turn's
`finishTurn` clears it only while that turn is still current. Before that, a
one-shot compaction's `done` — landing while its drain awaited the commit, so
the successor's spawn superseded nothing — cleared the flag a queued wake had
just published.

**Known trades.** A worker probe (`verifyRunningState`, run when a second send
arrives) that finds no agent on the worker while a turn is still in its pre-spawn
setup reads that turn as stuck and abandons it; the setup window has always
included the branch reset, and the decision adds to it — a general property of
the probe, not of this feature. An orchestrator restart mid-compaction adopts
the surviving compaction process without its system-turn marker, as adoption
does for every turn. The takeover queues the send's raw inputs (the drain resolves
uploads, so queuing the resolved copies too handed the file to the agent twice —
main's merge-hold re-check did the same and is fixed alongside). The queued
message lives in the in-memory queue for the length of the compaction, as any
queued message does; an orchestrator restart in that
window loses it — the same window a user who presses compact and then sends has
today. And the queue has never carried `userReview` (review-card metadata), so
a review submitted on an eligible session runs as its prompt but persists
without the card — the same loss a review queued behind a merge hold has today.

## The composer control (req 1, req 2, req 3, req 10)

```
showResetControl   = resetEligible && autoResetMergedBranch && !isLoading
showCompactControl = showResetControl && supportsCompaction && !compactionSpent
```

Offered whenever the reset control is, so req 11's single setting governs both
with no second gate. Nothing gates on context size (req 3). Placed as a
subordinate second line inside the existing control block — one line, no
description — so the block that appears at the moment the user wants to type
does not double in weight. Both tick states are keyed by session, so an untick
never reaches another session. The reset re-ticks on send; the compaction keeps
the user's choice (below).

**`!isLoading` — the controls are hidden while a turn runs.** The intent is
read and spent when a frame goes (`sendUserTurn`), so a tick changed after that
governs nothing in flight. Left on screen they read as live switches over work
already happening — the reported shape was the ticked pair sitting under a
"Compacting context..." status and a queued message.

The optimistic hide on submit (`setResetEligible(sessionId, false)`) was meant
to cover that and does not, because **a truthful server answer lands in the
middle of the sequence.** `postTurnReArmReset` recomputes and emits
`reset_eligible` after *every* turn (`ws-handlers/agent-execution.ts`), and the
compaction is its own turn — so between it and the user's turn the session is
still genuinely eligible (the reset runs on the user's turn, not the
compaction's) and `true` goes out, re-showing both controls, re-ticked. Nothing
is wrong with that answer; it is simply not an answer the composer should act on
mid-sequence. `!isLoading` covers the whole window rather than racing it, and
covers the send with the reset **unticked**, for which the optimistic hide never
fired at all.

Hiding them keeps every choice already made: the untick lives in the store, and
`mergeContinueFrameFields` carries it whether or not the control is shown.

**There is nothing left to opt out of.** Review raised a real cost of the hide:
untick both, send a message that changes nothing, and the session used to still
be eligible when that turn ended — so a second message queued behind it was
reset and compacted at drain (`runQueuedInteractiveMessage` re-decides from the
queued entry's own flags, and an absent flag follows the setting), with no
control on screen to stop it. That was a genuine lost affordance, and the fix
was not to restore the control but to stop the second message triggering
anything: [docs/218 req 6](../218-auto-reset-merged-branch-on-continue/requirements.md)
now ends the offer at the first answer, and `shouldCompactBeforeTurn` reads the
same `isResetEligible` predicate, so the compaction stands down with the reset.
One merge, one offer, one compaction.

**The compaction is offered once for each merge, also when the reset did not
happen.** That closed the offer for an *unticked reset* only. A first message
that compacted and whose reset then did not happen — a fetch error, a blocker
that appeared during the compaction — left the session merged, clean and on
`mergedHeadSha`, so the next message compacted again; the user reported exactly
that from an agent-built page. `shouldCompactBeforeTurn` now records the merge's
anchor (`merge_continue_compacted_anchor`, the same identity the decline uses)
when it finds the offer live, and answers false for that merge from then on. It
records on a true answer — at the decision, not at the compaction's result, so a
compaction that fails is not tried again either — and on an untick, which is an
answer to the same offer (req 5 and docs/218 req 6 together).

**The reset is not touched by that** (docs/218-auto-reset-merged-branch-on-continue
req 7). It stays offered until it moves the branch or the user unticks it,
which is what it did before. A stricter version shipped
for one review round: it also ended the *reset* offer whenever the first message
did not move the branch. A second review found that rule incomplete in four
places (a branch already at the base, a throw in the first checks, a blocker
that appears during the fetch, a queued message cancelled during its own
compaction), each leaving a later message to reset with no control on screen,
and each needing one more rule. The hazard in all of them was a reset with no
control, not a reset that is retried — so the control is what stays. The
`reset_eligible` signal carries `compactionSpent`, and the composer then shows
"Start from the latest base" alone:

```
showCompactControl = showResetControl && supportsCompaction && !compactionSpent
```

A ticked "Compact the context" that compacts nothing would be the defect class
this feature keeps hitting; `compactRunsBeforeTurn` reads the same flag, so the
prediction and the control cannot disagree.

**A reset that fails says so.** `autoResetMergedBranchOnContinue` used to answer
a throw with a log line and "not moved", so the turn ran on already-merged
commits with no notice and no agent prefix. A throw before the branch moved —
in the first checks, the fetch or the reset — now returns a `reset-failed` skip:
the transcript carries the notice with the first line of the error, and the
agent gets the "NOT reset" prefix. The notice says the reset is re-evaluated on
the next turn, which is true, because nothing ended the offer. Neither text says
where the branch is or what the push guard will do with later commits — a failed
reset proves neither. A
throw after the branch moved keeps the old path, where the post-turn re-arm
finishes the bookkeeping.

## The send opens queued, not running

A compacted-ahead message does not start a turn: it goes to the front of the
queue and waits (above). The composer did not know that at send time, so it
rendered the ordinary optimistic bubble and the bubble collapsed into the queue
strip once `message_queued` arrived — a visible hiccup, because the decision
costs a git read and a PR re-verification. Nothing about the message changed in
that window; only what the browser knew. The bubble was the UI guessing "no
compaction" by default, and guessing loudly.

So the browser guesses the other way, from the only evidence the user has:
`compactRunsBeforeTurn` is true exactly when the composer is offering the
compaction control with its box still ticked, reading the tick through
`mergeContinueFrameFields` so the prediction and the frame cannot disagree. The
send then opens as a queue row (`utils/predicted-queue.ts`) carrying the
`clientRequestId` and the composed bubble.

**`!isLoading` is part of the condition, not just inherited from
`showCompactControl`.** A send made while a turn runs never reaches the
compaction decision: the handler queues it behind the running turn, or — with
live steering — feeds it into the running process and answers `message_steered`,
which puts the message in the transcript. Predicting there would put it in both
places. The sequence is reachable with the offer still standing, because a
manual `/compact` leaves the session eligible.

**A predicted row has exactly two exits, and both are server-driven.** It
becomes a server row, or it becomes a transcript bubble:

| Server says | Row becomes | Why |
|---|---|---|
| `message_queued` | a server row | Confirmed. Its bubble goes to `queuedMessageStash`, which is where a queued message's bubble has always waited, so the dequeue restores attachments. |
| a queue snapshot naming it | a server row | Same, for the reconnect that misses `message_queued` — `runCompactionAhead` emits it before the compaction, and the executor then clears the event buffer. A snapshot that does **not** name the row leaves it standing: a snapshot can predate the send. |
| `system_user_message` with this `clientRequestId` | a bubble | The server ran the message. The same handler appends the bubble. |
| `message_steered` with this text | a bubble | Fed into the running turn. Restoring first is what lets that handler's own dedupe recognise it. |
| `error` | a bubble, above the error | Most refusals carry no request id, so every unacknowledged row is restored. `repository_untrusted` is the one refusal that deletes the message instead. |
| nothing — the frame never left | dropped | Neither presentation is owed. |

Restoring is safe even when it is the wrong guess: a later `message_queued`
finds the bubble by text and takes it out of the transcript again, which is the
path every un-predicted send already takes.

The server's own extra clauses — a replay seed, background work the resident
process would lose, a merge that will not settle, an eligibility gone stale —
are invisible to the browser, and are exactly what the echo row above corrects.

**An unacknowledged row carries no cancel control.** Cancelling is by position
in the *server's* queue, so a cancel aimed at a row the server does not hold yet
would clear it while the message went on to run.

## A small context is left alone (req 15)

A wake turn after the session's own merge compacted under the setting alone
(req 13), and nobody could untick it — also when the session had just been
compacted and held almost nothing. The first fix was a 50,000-token floor for
turns with nobody at the composer. Since 2026-10-24 (requirements.md) the floor
is `AUTOMATIC_COMPACTION_MIN_CONTEXT_TOKENS` (200,000,
`shared/compaction-threshold.ts`), the one minimum that docs/324 and docs/333
read as well, and `shouldCompactBeforeTurn` applies it to every turn: a typed
message with the box ticked, a card button, a page message, a wake. So the
decision no longer asks who started the turn, and the `unattended` argument it
took for that is gone. The dispatch mark stays: the one-shot turn note of
docs/235 reads it. The reset is not touched, and nothing is recorded against the
merge: nothing was compacted, so nothing is spent.

The client reads the size with the server's own function: `latestContextTokens`
moved from `UsageManager` to `shared/compaction-threshold.ts`, and
`contextUnderCompactionMinimum` (`client/stores/session-store.ts`) gives it the
session's `turnUsage` and the newest compaction card of the transcript on
screen. Two readers use it:

- `compactRunsBeforeTurn` predicts no compaction under the minimum, so such a
  message is shown as a bubble and not as a queue row.
- The composer shows a hint under **Compact the context** (req 18): the context
  is under 200K tokens, so no compaction runs, and `/compact` still compacts.
  The box stays (req 3). An unknown size shows no hint, because it compacts.

**Which size.** `UsageManager.latestContextTokens`: the last turn that read a
context size, the number the context dial shows. Right after a compaction that
number is wrong in a different way on each harness, and that is the case the
floor is for: the compaction turn reports zero usage on Claude and Grok and no
usage at all on OpenCode, so a plain "last turn" reads 0, or the size from
*before* the compaction. So a compaction card newer than the last reading
answers instead, with its `postTokens` (Claude, Codex), and with 0 where the
harness gives none: just compacted is small. A zero-usage turn with no card —
a `/compact` that failed — is not taken for a small context. An unknown size (no
turn recorded yet) compacts as before.

The floor does not gate the composer control. Req 3 forbids that, so the box is
shown whatever the size; under the minimum a ticked box compacts nothing, and
the user's `/compact` is the one way to compact.

## The compaction choice is kept for the session (req 5, req 16, req 17)

The user unticked "Compact the context", the PR merged, and on the next merge
the box was ticked again. They asked for the choice to stay with the session
and to be changeable from the PR card's menu as well.

**One record, on the session row, sent to the open session.**
`sessions.compact_after_merge_off` (`SessionInfo.compactAfterMergeOff`), the same
column shape as the docs/186 `auto_fix_ci_paused` pause beside it.
`POST /api/sessions/:id/pr/compact-after-merge { enabled }` writes it. The value
reaches the browser on `session_details`, not on the session list:
`filterVisibleInSidebar` caps the list, so an older merged session opened
directly can be missing from it, and a choice read from the list then showed
ticked while the server had it off. `session_details` reaches every viewer of
the open session, on attach and after each write (`SessionManager.detailsChanged`).
The route is not on the container allowlist
(docs/201-container-api-trust-boundary), so the agent cannot change the user's
choice.

**What the controls show.** The composer box and the menu's **Compact after
merge** switch read `compactAfterMergeEnabled`: the user's last click while its
write is still in flight (`pendingCompactAfterMerge`), and the server's value
after. Both call `setCompactAfterMerge`, which sends one session's writes one
after another, so the saved choice is always the last click, and an older
`session_details` that lands mid-write cannot show the old value. A refused
write puts the server's value back and shows a toast.

**The server reads it for every turn.** `shouldCompactBeforeTurn` treats the
saved off as an untick: no compaction, and the merge's offer is recorded as
answered, as an untick records it. Both callers — the interactive takeover and
the dispatched one in `runner-registry-factory.ts` — build their deps from
`sessionManager.get`, so a wake turn and a message from another session stand
down too (req 17). The req 15 floor needs no change: an off session compacts
nothing whatever the size.

**The frame carries only a click that is not saved yet.**
`mergeContinueFrameFields` puts `compactContext` on the frame — `true` or
`false` — only while a write is in flight, and the server lets that value win
over the saved one. Without it, a send made right after a click (in either
direction) could reach the server before the write. Otherwise the field is
absent and the server reads the saved choice at decision time, so a message
that waits in the queue follows a change made in the PR card menu meanwhile.
`consumeMergeContinueIntent` never spends it. One trade: a message sent inside
that window while the session is busy keeps the value it was sent with until it
drains, so a change made in the PR card menu while it waits does not reach it.
It follows the box as it stood when the user sent it.

**Not migrated.** A compaction untick saved in the old per-message localStorage
record is dropped on read, so a draft that had one outstanding when this
shipped comes back ticked once.

## The shared setting (req 11)

No new setting. `autoResetMergedBranch` governs both actions; the Settings →
Advanced description names both. The per-session choice above is not a
setting in Settings: it is shown only where the composer control could show —
the menu switch is hidden while the global setting is off or the harness cannot
compact (reqs 10, 11).

## Key files

| File | Role |
|---|---|
| `orchestrator/compact-before-turn.ts` | The decision, which also records that this merge's compaction offer is spent; the post-merge `/compact` prompt; `noteMissedCompaction`. |
| `orchestrator/services/pre-turn-reset.ts` | `compactedThisMerge`, `compactionSpent` on the eligibility signal; the `reset-failed` skip. |
| `orchestrator/usage.ts`, `orchestrator/chat-history.ts` | `latestContextTokens` and `latestCompactionCard`: the size req 15's floor reads. |
| `shared/compaction-threshold.ts` | `AUTOMATIC_COMPACTION_MIN_CONTEXT_TOKENS`, req 15's floor, shared with docs/324 and docs/333; `latestContextTokens`, the size it is compared to, for the server and the client. |
| `client/stores/session-store.ts` | `contextUnderCompactionMinimum`: the client's reading of req 15. |
| `client/utils/merge-continue-intent.ts` | `compactRunsBeforeTurn`: the client's prediction, which reads the floor too. |
| `client/components/MessageInput/MessageInput.tsx` | The control, and req 18's hint under it. |
| `client/stores/pr-store.ts`, `client/hooks/message-handlers/reset-eligible.ts` | `compactionSpentBySession`, set from the signal. |
| `orchestrator/integration_tests/pre-turn-compaction-dispatched.test.ts` | The dispatched path against a real `origin`: reset, req 14's untick, a failed reset. |
| `orchestrator/ws-handlers/send-message.ts` | The interactive takeover. |
| `orchestrator/dispatched-turn.ts` | The dispatched takeover (req 13); `/compact` re-derived on the drain (req 12). |
| `orchestrator/ws-handlers/agent-execution.ts` | `decideCompactBeforeTurn` + `runCompactionAhead` (shared by the send handler and the WS drain); `silent`, `systemTurn`; the compaction turn's drain exemptions and `noteMissedCompaction`; `/compact` re-derived on the WS drain (req 12). |
| `orchestrator/session-runner.ts`, `prepared-dispatch.ts` | `shouldCompactBeforeTurn` dep; `compactContext` / `resetMergedBranch` on the queue shape, `silent` on the dispatch shape; the delivery-aware `turn_result` latch. |
| `orchestrator/turn-executor.ts` | `TurnInput.compact`, passed to `buildRunParams` for the dispatched path. |
| `shared/types/ws-client-messages.ts` | `compactContext?: boolean`. |
| `client/components/MessageInput/MessageInput.tsx` | The control, its tick state, the payload flag. |
| `client/stores/pr-store.ts`, `client/utils/local-storage.ts` | `mergeContinueOptOutBySession` and its durable mirror: the reset untick outlives the composer. |
| `orchestrator/sessions.ts`, `shared/database.ts`, `api-routes-github.ts`, `route-registry.ts` | `compact_after_merge_off`, `POST /pr/compact-after-merge`, and the value on `session_details`: the compaction choice, kept for the session (reqs 5, 16). |
| `client/stores/session-store.ts`, `client/components/PrStatusControls.tsx`, `PrActionsMenu.tsx` | `compactAfterMergeEnabled`, `pendingCompactAfterMerge`, the ordered `setCompactAfterMerge`, and the menu's **Compact after merge** switch (req 16). |
| `client/utils/send-user-turn.ts` | `sendUserTurn` / `sendGoalControlFrame` — the ONLY place a `send_message` frame is built. |
| `client/utils/merge-continue-intent.ts` | Read, consume, the cross-tab sync, and `compactRunsBeforeTurn`. |
| `client/utils/predicted-queue.ts` | The predicted queue row and every exit from it; `send-user-message.ts` writes it, and `message-queued` / `queue-updated` / `system-user-message` / `message-steered` / `error` reconcile it. |
| `client/components/QueueIndicator.tsx` | Cancel controls only for rows the server has acknowledged. |
| `client/utils/dispatch-agent-message.ts`, `orchestrator/services/agent.ts`, `api-routes-agent.ts` | The HTTP dispatch carries it for a user-clicked send. |
| `client/utils/send-handler.ts`, `client/App.tsx` | Every producer, through that one boundary. |
| `client/components/Settings/tabs/AdvancedTab.tsx` | Description names both actions. |

## Risks

- **The wait is visible.** Compaction measured 27.7 s on a 22k-token context
  (docs/178) and grows with the context; the user pays it before their turn
  starts, with the agent status bar reading "Compacting context..." — but not
  with the checkbox there to untick, which is the trade above. Req 3 rules out
  shortening the wait with a size gate.
- **No mid-turn opt-out for a queued message.** A later message on the same
  merge compacts nothing, so the compaction needs none. The reset can: when the
  first message's reset failed and a second message is sent while that turn
  still runs, the controls are hidden (`!isLoading`), and the second message
  tries the reset at its drain with no box to untick. Showing the reset box
  mid-turn was weighed and left out: it is the shape the user reported against,
  a ticked control sitting over work already under way.
- **A second tab can show a spent compaction box for a moment.** The anchor is
  recorded with no broadcast, so a tab that did not send the message learns of
  it from the next eligibility signal. In that window its box can be ticked and
  do nothing; the server's answer does not change.
- **Stop reaches the compaction, not the send.** Interrupting during the
  compaction stops that turn; the queued message then runs. Cancelling the
  whole send from inside the compaction is not something a requirement asks for.
- **A reset that did not happen is offered again.** docs/218 req 6 gives the
  offer to the first message after the merge;
  [docs/218 req 7](../218-auto-reset-merged-branch-on-continue/requirements.md)
  is the user's exception for a reset that was accepted and did not happen: it
  is offered on the next message, with its control. The cost is a branch that
  can stay on the merged commits for one more turn; the notice and the agent
  prefix say so.
- **A branch already at the base keeps its offer.** After a fast-forward merge
  `HEAD` is the merged head and the base tip at once, so the reset has nothing
  to do and nothing retires the merge. The control stays; the compaction does
  not repeat. Older than this change, and not changed by it.
- **Why the reported reset did not happen is not known.** Three integration
  probes — an idle session, a resident streaming process, and one whose old
  process exits while the compaction starts — all reset the branch. The
  `reset-failed` notice is what will name the cause when it happens again.
