---
issue: planning#263
title: Unlosable turn dispatch — make a dispatched turn's semantics impossible to drop
description: Brand dispatch options so hand-construction can't compile, and make turn completion a settlement object rather than an unowned callback.
---

# Unlosable turn dispatch

> **Changed 2026-10-12 by [docs/329-user-steers-every-turn](../329-user-steers-every-turn/plan.md) part 3.** `systemTurn` and `systemTurnInProgress`, named below, are deleted. The lock for ShipIt's own branch and container operations is `runner.sessionHold` (`session-hold.ts`), owned by a flow and never by a turn.

## Problem

Five defects in quick succession are all the same bug: **a dispatched turn loses its
semantics somewhere between "dispatch requested" and "the turn ran and signalled
completion."**

| Issue | What was lost | How |
|---|---|---|
| planning#256 | `onTurnComplete` | The steering path returned before any enqueue, so the callback went with it |
| planning#257 | `execution`, `systemTurn`, `onTurnComplete` | The interactive drain rebuilt `AgentDispatchOptions` by hand; a third drain in `bootstrap-managers.ts` did the same |
| planning#261 | `execution`, `systemTurn`, `onTurnComplete`, `postTurn` | Turn adoption added a **fourth** hand-rolled drain — *after* planning#257 was fixed |
| planning#262 | `onTurnComplete` (fires zero times) | Passed only to attempt zero; a no-result retry re-enters and the guard against firing twice means it never fires at all |

planning#260 belongs to the same story from the other end: a retry supervisor built
because deliveries strand, with an in-memory `inFlight` set to tell "pending" from
"failed."

The tell is planning#261. It was introduced by unrelated work, by an author reasonably
following the code around them, days after planning#257's write-up claimed "a third drain
added later cannot re-narrow an entry without deliberately bypassing that module."
Nobody bypassed anything deliberately. **Convention is not holding, so the fix has to
be something the compiler enforces.**

## Two distinct root causes

Conflating them is why each fix keeps missing the next instance.

**A — the option set is reconstructed by hand at every drain site.**
`AgentDispatchOptions` is a wide bag of optional fields. Every place that turns a
queued entry into a running turn re-derives it field by field, and TypeScript cannot
catch a *missing optional*: an object literal with four of nine fields is a perfectly
valid `AgentDispatchOptions`. So each new drain silently narrows. planning#257
centralized two call sites; it did nothing to prevent a third from being written.

**B — completion is an unowned callback on a fire-and-forget call.**
`dispatch(opts): void` returns nothing, and `onTurnComplete` rides along as one more
optional field. Nothing owns the invariant "this dispatch settles exactly once," so
the callback can be dropped in transit (254, 255, 259), or guarded so carefully
against firing twice that it fires zero times (260). Worse, the *consumer* cannot
distinguish **pending** from **lost** — which is why every instance manifests as
silent stranding rather than an error, and why planning#260's supervisor was needed to
paper over it.

## Fix A — brand the prepared options so hand-construction doesn't compile

Implemented in `src/server/orchestrator/prepared-dispatch.ts`, which owns the
module-private brand key and is therefore the only file that can mint one:

```ts
declare const PREPARED: unique symbol;
export type PreparedDispatch = AgentDispatchOptions & { readonly [PREPARED]: true };
```

`runner.dispatch` / `runner.runDispatchedTurn` accept **only** `PreparedDispatch`,
on both runner implementations. The only producers are:

- `queuedMessageToDispatchOptions(next: QueuedMessage): PreparedDispatch` — the
  full drain conversion (re-exported from `queue-drain.ts`, whose historical
  import path every drain still uses), and
- `prepareDispatch(init: AgentDispatchInit): PreparedDispatch` — the explicit
  entry point for a dispatch that does **not** come off the queue (the wake turn,
  the CI auto-fix loop, the rebase driver, `sendChildMessage`, quick sessions,
  the WS handler's not-steering fall-through).

`toQueuedMessage` was narrowed to `PreparedDispatch` too, so
`enqueue(toQueuedMessage(…))` is not a back door: every path *into* the queue
starts at a producer, exactly like every path out of it.

A drain site that builds an object literal now fails to typecheck.
`turn-adoption.ts`'s hand-rolled `drainNext` was a **compile error** after this
change and is now routed through `startQueuedMessage`.

**Plus an exhaustive field mapping**, so adding a field to `AgentDispatchOptions`
breaks the producer until it is handled. Three independent checks, all in
`prepared-dispatch.ts`:

1. `AgentDispatchInit` — a *complete* init interface (every field required,
   `undefined` allowed) whose key set is asserted equal to
   `keyof AgentDispatchOptions` via `AssertNever<Exclude<…>>` in both directions.
   A new field errors with `Type '"yourNewField"' does not satisfy the constraint
   'never'`, naming it.
2. `DISPATCH_FIELDS: Record<keyof AgentDispatchOptions, true>` — the runtime copy
   iterates exactly this, so the mapping cannot go stale.
3. Because the init is complete, **every `prepareDispatch` call site** also fails
   to compile until the new field is considered there.

(The init is deliberately *not* a `Partial` with defaults: that would re-open the
identical hole one level up — a drain could call `prepareDispatch({ text })` and
lose the rest with the compiler's blessing. Tests use a test-only
`testDispatch()` shim under `integration_tests/`, never importable in anger from
production without it reading as exactly what it is.)

planning#257's round-trip test is kept: it guards a different surface (a field dropped
*inside* the converter) than the brand does (the converter bypassed entirely).

## Fix B — settlement as an object, not a callback

Implemented in `src/server/orchestrator/turn-settlement.ts`. `dispatch` returns a
handle:

```ts
interface TurnHandle {

  readonly settled: Promise<TurnOutcome>;
}

type TurnOutcomeStatus = "completed" | "errored" | "no-result" | "steered" | "dropped";
interface TurnOutcome { status: TurnOutcomeStatus; errored: boolean; detail?: string }
```

`completed` is the only success. `steered` covers a message injected into an
already-running turn (there is no separate turn to wait for); `dropped` covers a
queue entry discarded by `clearQueue` / runner disposal, which used to eat the
signal silently. `errored` keeps its pre-docs/240 meaning — "ended via an agent
process error" — so the existing `{ errored }` consumers (the rebase driver, the
CI auto-fix loop) are behaviourally untouched; `status` is the axis new consumers
branch on.

Where the settlement is resolved, and why it can't be skipped:

- `executeAgentTurn`'s `done` handler wraps its whole body in `try { … } finally {
  settleTurn(…) }`. Every terminal branch already calls `finishTurn()` (which
  computes the real outcome), so the `finally` is a no-op on the healthy paths —
  it exists to catch the branches that `return` early, which is exactly how
  planning#262 fired zero times. A branch added later that forgets to finish the turn
  still settles it. (The `finally` deliberately does *not* clear
  `systemTurnInProgress`: on the retry path the superseded attempt unwinds
  **after** the retry has re-armed that flag.)
- `runDispatchedTurn` owns "exactly once across attempts": one `settled` latch
  plus a `currentAttempt` filter, so a retry supersedes its predecessor and the
  outcome the caller sees is the LAST attempt's.

Consequences that fall out:

- **planning#262 dissolves.** The "fire only on attempt zero" guard is **deleted**;
  every attempt reports, and the double fire it was protecting against is no
  longer expressible.
- **Dropping completion stops being silent.** A discarded queue entry settles as
  `dropped` instead of stranding its consumer at "pending forever".
- **The consumer can tell pending from lost.** Which is what planning#260's `inFlight`
  set was approximating — `merge-watch` now releases the marker and re-attempts
  on any non-`completed` outcome.

### Migration

The ~15 dispatch call sites don't move at once: `onTurnComplete` stays as a thin
adapter over the settlement. `dispatch` chains the handle's `settle` onto it
(`withSettlement`), and because `onTurnComplete` already rides the in-memory
queue, a turn enqueued behind a running turn still settles its handle when it
later drains.

`wakeSessionWithTurn` is migrated in the sense that matters — it passes the whole
`TurnOutcome` through (`onSettled`) instead of flattening it to "delivered",
which is the defect docs/239 flagged. It reads that outcome via the
`onTurnComplete` adapter rather than `await handle.settled`, on purpose: the
handle resolves a microtask later, and the notify-on-merge state machine (plus
its regression suite) is written against a synchronous "the turn finished" edge.
Nothing is lost by that choice — a wake is never steered into another turn, and the
`dropped` case reaches `onTurnComplete` too. When this was written `systemTurn: true`
kept a wake out of a running turn; since `docs/329-user-steers-every-turn` its
admission does (`whenBusy: "queue"`), and its turn settles at its own result.

## Why not just more tests

Every one of these bugs shipped *with* tests, and planning#257 even shipped a guard test
for the exact field-carrying property that planning#261 then broke. The tests were
correct; they covered the drains that existed. A test cannot fail for a call site
nobody has written yet, which is precisely the failure mode. A type error can.

## Fix C — durable `deliveryId` (planning#266)

The third layer, deferred until docs/239 shipped and now built. Fix B made
completion an **owned** signal; it is still an **in-memory** one, so it dies with
the orchestrator process. This makes the same signal **durable**.

### The gap it closes

Turn adoption reconnects a restarted orchestrator to a turn that outlived it, but
the worker's reported turn identity carried only agent id, run token and
streaming state — no delivery metadata — so the adopted `executeAgentTurn`
reconstructed **no completion settlement**. For a turn dispatched on behalf of a
notify-on-merge watch (either `kind`), after a restart: the turn kept running,
the watch stayed non-terminal because nothing could settle it, and
`reconcilePending` queued a **second** wake behind the still-running first one.
planning#261's startup ordering (adopt before reconcile) stopped them colliding; it
never stopped the duplicate.

For a self-merge wake (docs/239) the duplicate's first act is a branch reset,
which that command's safety gate makes *refuse* rather than destroy — bounded,
but leaning on a downstream gate to absorb a duplicate is not a fix.

### Derive liveness rather than track it

Every watch-originated turn is stamped `watchId:attempt` and the id is persisted
**with** the attempt (`SessionMergeWatch.deliveryId`, same write as
`deliveryAttempts`). It rides the dispatch to the worker on `/agent/start`, the
worker records it **against the turn** (not the spawn — a resident streaming
process outlives its turn, and a delivery held there would keep reading as live
and leak onto the next turn `/agent/message` starts), and `/agent/status` reports
it back.

Liveness is then a question with a ground-truth answer, asked of the runner that
actually owns the turn:

```ts
runner.hasDelivery(id)
```

- **Running** — `runner.activeDeliveryId`, set synchronously by `dispatch` in the
  same tick as `running` (the async gap before `executeAgentTurn` would otherwise
  read as "not in flight", at exactly the slowest sessions), re-published by the
  executor at turn start, and by **adoption** from the worker's report.
- **Queued** — the id rides `QueuedMessage` exactly as `onTurnComplete` does, so
  a wake waiting behind a busy parent answers truthfully for the whole wait.

Nothing here can drift the way planning#260's `inFlight` set did: a disposed runner is
gone from the registry, a replacement runner has an empty queue, and after a
restart the answer came from the worker itself. **No runner, no delivery.**

### Adoption re-settles; reconcile stands down

`SystemTurnDeps.rebindDelivery(deliveryId)` hands adoption the settlement for a
delivery whose original callback died. `MergeWatchManager.rebindDelivery` matches
the id against the persisted watch rows and rebuilds the **identical** callback
`attemptDelivery` attaches — same helper, `buildDeliverySettlement`, so the two
cannot drift (two hand-written copies is precisely the pattern this doc exists to
end). A miss (cancelled, re-armed, already terminal) returns `undefined` and the
adopted turn runs unsettled, exactly like a user turn.

`attemptDelivery` then gains one guard, at the single funnel every delivery path
goes through (poller, register-time check, retry supervisor, startup reconcile):
if the delivery is live, return. So reconcile redispatches **only** when no live
worker reports it.

### What's left of `inFlight`

A `dispatching` set holding one `await` — the window between recording the
attempt and `runner.dispatch` actually enqueueing it, which can span a container
boot. Released in a `finally`, so it cannot outlive the operation it guards. It
is a re-entrancy lock, not liveness, and a restart correctly empties it.

### Settlement contract, unchanged

Exactly-once, resolved in a `finally`, `errored` preserved. The delivery id is
carried *alongside* the settlement, never instead of it: `settleTurn` clears the
published delivery **before** invoking the consumer (whose first act on a
non-`completed` outcome is to decide whether to retry — a delivery still reading
as in-flight would suppress that forever), guarded on identity so a settling turn
can't clear a successor's, and on `!runner.running` so a no-result retry that has
already re-armed the id isn't clobbered by its superseded predecessor.

## planning#261's second half — startup ordering

Startup used to launch watch reconciliation and the turn-adoption sweep as two
independent fire-and-forget calls, reconciliation **first**. So `reconcilePending`
could redispatch a wake-turn for a watch still at `merge-observed` while the
original turn was still running inside a worker that outlived the restart: the
fresh `/agent/start` meets the live agent, retries, and can ultimately kill it as
stale.

`bootstrap-managers.ts` now runs both inside one `void (async () => …)()`, with
the adoption sweep **awaited first**. Adopting first makes those runners report
`running`, so a reconcile-issued wake-turn enqueues behind the surviving turn —
or is skipped entirely, because the adopted turn's own completion advanced the
watch. Still off the boot path; each half keeps its own `try/catch` so one
failing doesn't skip the other.

## Risks — and how each was handled

- **This is the orchestrator's hottest path.** Fix A is mechanical: it moved the
  entire dispatch caller set in one pass, but every change is "wrap the literal
  in `prepareDispatch`" and the compiler found all of them. Fix B changes
  behavior only inside the turn executor, and `onTurnComplete` stayed as the
  adapter so no caller had to move at once.
- **A brand is only as good as its producers.** `prepareDispatch` takes a
  **complete** `AgentDispatchInit` (every field required, `undefined` allowed) —
  never a partial with defaults, which would re-open the hole one level up. The
  test-only `testDispatch()` shim that does accept a partial lives under
  `integration_tests/` and is documented as unusable from production.
- **`TurnOutcome` must carry the error case.** `wakeSessionWithTurn`'s
  `onExecuted(): void` became `onSettled(outcome: TurnOutcome)`, and
  `merge-watch` now stamps `delivered` **only** on `status === "completed"`.
  Anything else (`errored`, `no-result`, `dropped`) records a failed attempt —
  and (Fix C) the turn's delivery stops reading as in-flight as it settles — so
  the retry supervisor re-attempts on a backoff instead of the watch looking
  healthy while stranded.

## Fix D — the stuck-running recovery is a terminal path (planning#282)

Production, 2026-08-04 ~06:28 UTC. A parent session sat wedged for 40+ minutes
with one message frozen in its queue (`Child PR #1939 merged: …`) and no agent
running anywhere.

The turn that was "running" had every one of its events dropped — the relay
logged `dropped (no _agent)` from `agent_init` all the way through
`agent_result`, so the slot was empty from the start of the turn, not displaced
mid-turn. `running` therefore stayed `true`, the merge wake dispatched seven
minutes later was enqueued behind it, and 14 seconds after that the reconciler
did its job: `Detected stuck running=true (worker reports no agent). Resetting.`

Then nothing. The reset restored `running` and emitted `idle`, but two things
were still hanging off the phantom turn:

1. **The queue.** Every drain in the system is reached *from a turn that
   actually ran* — the executor's post-turn drain, the WS drain,
   `dispatchOnRunner`'s setup-failure release, `drainQueueForSession` after an
   auto-resolve attempt. None of them can fire for a turn whose events never
   arrived, so the entry sat there until a human happened to send a new message
   (which ran immediately, and whose own post-turn drain then picked it up).
2. **The settlement.** The turn never reached the executor's settling `finally`,
   so `onTurnComplete` never fired and `activeDeliveryId` stayed published —
   which is exactly the "indefinitely in flight" reading that suppresses every
   retry. Same stranding class as planning#265 / planning#266, reached through the one
   path Fix B and Fix C did not cover: a turn that loses its ability to settle
   itself while its runner stays perfectly alive.

So the reset is treated as what it is — the turn's real terminal moment:

- `verifyRunningState` clears `activeDeliveryId`, emits a new runner event
  `turn_abandoned`, and then releases the queue. `dispatchOnRunner` listens for
  `turn_abandoned` alongside `disposed` and settles the handle as `dropped`
  through the same chained-callback path, so the pre-docs/240 consumers hear it
  too. Ordering matches `settleTurn`: the delivery stops being live *before* its
  consumer is told, or the consumer's retry check reads a stale `true`.
- The release goes through `releaseQueuedTurn` (`queue-drain.ts`), which is
  `drainQueueForSession`'s body lifted into the module that owns the drain rule.
  Both callers are the same shape — a path with no turn of its own to drain from
  — so there is one implementation rather than a fifth hand-rolled one, and the
  entry keeps `systemTurn` / `postTurn` / `onTurnComplete` / `deliveryId` by
  construction. `idle` is emitted only when nothing was released: a released
  turn means the runner is *not* idle, and that turn's own post-turn flow
  signals idle when it finishes.
- `send-message.ts` re-reads `runner.running` after `verifyRunningState` instead
  of trusting the return value. The release claims the runner synchronously, and
  without the re-read the user message that triggered the recovery would fall
  through and spawn a second agent against the one the released turn is already
  starting — two paths racing for the `_agent` slot, which is how the phantom
  turn came about in the first place. Re-entering the queue branch puts the user
  message behind the entry that was there first.

**The rebase banner is a symptom of the same bug, not a second one.** The
incident also reported a "Rebasing onto `main`…" spinner with nothing behind it.
`runRebaseFlow` emits `rebase_started` and then *awaits*
`runRebaseResolutionTurn`, whose promise resolves from `onTurnComplete`. A
resolution turn stranded this way never settles, so the flow never reaches
`rebase_complete` / `rebase_aborted`, and the buffered `rebase_started` replays
on every viewer attach. (Start and terminal are both buffered via
`emitMessage`, so a lone start can *only* mean the flow itself never finished —
replay filtering would have hidden the symptom, not fixed it.) With Fix D the
abandoned resolution turn settles as `dropped`, which is `errored: true`, so the
driver rejects, the route's `flowPromise.catch` emits `rebase_aborted`, and the
banner clears.

Separately, the rebase lifecycle messages now carry `sessionId` and their
handlers drop foreign ones — `useGitStore` is a global client store fed by a
per-session socket, and `auto_resolve_started`, which interleaves with them,
already had that guard.

## Fix E — a dispatch that cannot survive the queue refuses it (planning#297)

Production, 2026-09-12 12:42 UTC. A user clicked "Sync with main" on an idle
session; the session then accepted messages and ran none for ten minutes, until
they clicked Abort.

Same family, reached from the other side. Fix B made completion an owned signal
and Fix D made an abandoned turn settle — but an **enqueued** dispatch is not
abandoned. It is pending, correctly, for ever: `runRebaseFlow` holds
`runner.systemTurnInProgress` across the whole rebase, and every queue-drain path
(`queue-drain.ts`, `ws-handlers/agent-execution.ts`, `turn-adoption.ts`) returns
early while that flag is set. So the resolution turn's queued entry could only
drain after the hold the turn itself must release. The driver's promise never
settled, the flag stayed true, and the session froze.

The driver did guard this — `if (runner.running) reject(409)`, with a comment
naming the exact hazard. `dispatchOnRunner` had **four more** enqueue paths it
did not know about, and the one that fired was the newest: the session had opened
its PR "while the suite and review finish", so a system turn met a resident agent
with background work in flight. That is the docs/240 pattern exactly — a guard
enumerating the call sites that existed when it was written.

So the property moves to the dispatch itself:

- `DispatchAdmission` (`{ whenBusy: "queue" | "refuse" }`), an optional second
  argument to `dispatch` / `dispatchOnRunner`. A `"refuse"` caller cannot be
  queued by **any** gate, including one added later: every path that does not
  start a turn now returns through one `enqueueOrRefuse(reason)` helper, and
  refusal settles synchronously as a new outcome status, `"refused"`.
- The reason names the gate, and refusal logs. A stranded dispatch was invisible
  in the orchestrator log — the incident had to be proved from *missing* lines.
- `runRebaseResolutionTurn` passes `{ whenBusy: "refuse" }` and its ad-hoc
  `runner.running` pre-check is **deleted**. Refusal rejects as `ServiceError`
  409, which the flow's existing catch turns into a rebase abort plus a persisted
  notice, and which `runAutoResolveAttempt` already reads as "deferred" — every
  refusal condition is transient, so the automatic retry costs no attempt.
- Refusal also skips steering: a caller that wants its own turn or nothing must
  not be delivered into someone else's.

Admission is all it covers. A refusing caller must also carry `postTurn: "none"`,
or pre-turn compaction re-queues it *after* admission (`dispatched-turn.ts`); the
rebase driver does, for its own reasons, and the constraint is documented on
`DispatchAdmission` for whoever refuses next.

Nothing enters the queue on refusal, which is the point beyond settling: a
stranded resolution prompt would drain later and ask the agent to resolve
conflicts that the abort had already removed.

**A restart strands the same flow durably**, and that half is only reported, not
fixed. `abandoned-rebase-sweep.ts` runs at boot, after turn adoption, and records
a `pendingAgentNotice` for every checkout that is mid-rebase with no turn driving
it. Three details are load-bearing: it walks `allIds()`, not `list()`, because
that is sidebar-filtered and a stuck session whose PR merged long ago — the shape
this exists for — is exactly what the filter drops; it **appends** the notice
(`appendPendingAgentNotice`, which dedupes on the stored text inside one
transaction) rather than overwriting an unrelated pending notice; and it claims
only what git's rebase state proves, since an agent-driven rebase looks identical
on disk and adoption can leave one legitimately in flight. Resuming the rebase,
and a Resume/Abort card, are planning#531.

Guards: `services/rebase-driver.test.ts` drives the real flow into each gate
(`!deps`, `mergeHold`, resident agent with background work) and asserts it fails
fast with the rebase aborted, `systemTurnInProgress` cleared and an empty queue.
Each one hangs to the test timeout without the fix. One existing test's fixture
was corrected in the same change: the auto-resolve timeout test never wired
system-turn deps, so its "hanging agent" never ran and the deadline it asserted
was a deadline on a queued prompt.

## Fix F — the drain re-reads admission (planning#562)

Fix E moved every non-starting gate behind one exit so a refusing caller could not
be queued by a gate added later. It did nothing for the other end: **what happens to
an entry the gates already queued.** Two drains run their entry by calling
`runDispatchedTurn` directly — `startQueuedMessage` (`queue-drain.ts`) and `drainNext`
(`dispatched-turn.ts`) — so they never re-enter `dispatchOnRunner` and read no gate at
all. `releaseQueuedTurn` is the counter-example that hid it: it goes back through
`runner.dispatch`, so it re-runs everything.

One gate is not an invariant of the queue, only of the moment: a system turn replaces
the resident process, so it may not start while that process has background work in
flight. `dispatchOnRunner` enqueues for that reason; the drain then ran the entry with
the condition unchanged, and the dispatched executor retired the resident CLI —
destroying exactly the work the gate exists to protect. docs/236 records an 18-minute
cross-agent review lost to a neighbouring mechanism; this is the same loss.

The fix is not "check the gate at both drain sites":

- `takeRunnableQueuedTurn` (`queue-drain.ts`) **gates and takes in one act**. A drain
  site that has already shifted the entry, emitted `queue_updated` and set
  `runner.running = true` — which `ws-handlers/agent-execution.ts` had — has no cheap
  way to put it back, so a gate it reads separately is a gate it eventually will not
  read. Nothing is claimed until the entry may run; a deferred entry is simply still
  queued, and every client-visible emit stays at the caller because the interactive
  path's `queue_updated.dequeued` restores a bubble the dispatched path echoes itself.
- The gate itself moves to `turn-admission.ts` and `dispatchOnRunner` reads the same
  function, so the two answers cannot drift — `residentBackgroundWork`'s docstring
  already asked for this and only the pre-flight callers obeyed it.
- **Deferring, not refusing**, matches what the dispatch would have done: enqueue is
  already an indefinite defer. But deferring is only safe if something comes back for the
  entry, and **the obvious release is not enough**. When the predecessor is itself a system
  turn, its CLI exits — clearing the background work, and firing the `background_work`
  listener in `runner-registry-factory.ts` — while that turn still holds
  `systemTurnInProgress`. The listener hand-rolled a dequeue + dispatch, so it took the
  entry, met the hold, and re-queued it at the **tail**; `finishTurn` then released the
  hold with no drain behind it, and the entry sat there for ever. That is an ordinary path,
  not a race: an independent review found it, and a guard reproduces it. So:
  - `releaseQueuedTurn` takes through `takeRunnableQueuedTurn` too, and the listener calls
    it instead of hand-rolling. A gate that still holds now leaves the entry where it is.
  - `finishTurn` releases the queue after clearing the system hold. Its own drain ran
    *before* the hold came off, so nothing else would have revisited that entry.
  - **Only once that drain has SETTLED**, which is a different fact from `drainFired`. The
    flag is set *before* the commit the drain awaits, so while the drain is parked there the
    release would start a queued turn that can `git reset --hard` over work still being
    committed (invariant 1) — and once the drain resumes, the two would each start a
    successor, so a turn that errors with two entries queued runs both at once. Both were
    reproduced and both are now guards. `drainSettled` says the local commit has happened
    *and* no drain of this turn's is still to come.
  - **Synchronously, and in a `finally`.** Awaiting anything between the decision and the
    claim reopens the same race from the other side: a newer turn can start, finish and
    begin its own commit inside that gap, and the stale release then starts a queued turn
    ahead of it. And `withSettlement` rethrows a consumer's exception, so a completion
    callback that throws would otherwise skip the release and strand the entry with every
    gate clear — invariant 3's shape exactly.
  - The rule this leaves behind: **a site that clears one of these gates calls
    `releaseQueuedTurn`** (the rebase driver and the merge executor already did).
  Two accepted consequences. The tracker's 1-hour **TTL** expires tasks without an event,
  so that entry waits for the next turn to end — the same is true of `dispatchOnRunner`'s
  own enqueue, so no timer was added for it. And an entry deferred behind a **system**
  predecessor now resumes only after that turn's network post-turn work, because the
  system hold deliberately spans it; releasing earlier would put a turn inside the window
  the hold exists to protect.

`releaseQueuedTurn` deliberately keeps re-entering `dispatch` rather than pre-checking:
the gates it would duplicate are the ones it owns the answer to.

Producers that reach this: merge-watch wake turns (docs/196, docs/239) and the
post-rebase follow-up turn (docs/303), which dispatches `{ whenBusy: "queue" }` so a
message typed during the rebase is answered first.

## Fix G — admission waits for the finished turn's commit

Found by reading, 2026-10-11, and reproduced before any change. Post-turn invariant 1
("the queue never drains before the finished turn's work is committed") lived inside
`tryDrain`, so it covered the queue and nothing else. A turn that ends with an **empty**
queue clears `runner.running` first and commits afterwards — in `runCommitAndPr` on the
streaming and adapter-`error` paths, and as late as the `done` handler on the one-shot
path, which opens the interval at `agent_result`. Every gate in `dispatchOnRunner` read
false in that interval, so a dispatch from outside the queue — a merge-watch wake, a
consult result, a session report, a quota continuation, an agent-requested restart —
started a turn on a tree whose last turn was not in git. The reproduction ends each of the
three paths with an edit and a held-open commit, dispatches a turn whose first act is
`git reset --hard`, and reads the file back as its pre-turn content.

Same family as Fix E and Fix F: a guard that covered the entry point that existed when it
was written. `runner.turnCommitPending` already described the interval exactly — the
executor takes that hold with the lease and drops it when the local commit settles — and
its only reader was the rewind handler (planning#636).

- **The gate.** `turnBlockedByPendingCommit` (`turn-admission.ts`) is read by
  `dispatchOnRunner`, which exits through `enqueueOrRefuse` like every other gate, and by
  `takeRunnableQueuedTurn`, so a release or a drain that runs while the hold is open leaves
  the entry at the head instead of moving it to the tail (Fix F's rule). A refusing caller
  is refused, with the commit named as the reason.
- **The exemption.** A driver-owned step (`systemTurn` with `postTurn: "none"`) passes, as
  it passes the system-hold gate. Such a turn commits nothing, but it still takes the hold
  from its result to its exit, and the rebase driver dispatches its next resolution step
  with `whenBusy: "refuse"`: without the exemption a step could be refused by the hold of
  the step before it.
- **The release.** `releaseTurnCommit` (`turn-executor.ts`) calls `releaseQueuedTurn` when
  the hold comes off, synchronously, from the commit's own `finally` — so the successor
  starts after the LOCAL commit and before the network half, which is where a queued turn
  has always started. **Not while a drain of this turn's is in flight**: `tryDrain` parks on
  the same commit when the queue was not empty, and it starts the successor itself; a
  release there would start a second one. `drainSettled` is what tells the two apart, and it
  is now cleared when a drain begins, because an adopted CLI turn re-arms the drain and
  would otherwise read the previous turn's settled flag. A system turn's own hold still
  wins: `releaseQueuedTurn` declines while `systemTurnInProgress` is set, and `finishTurn`
  releases after the network half, as before.
- **The backstop.** `PostTurnHold` expires on a deadline and says nothing when it does, so
  an entry queued behind a commit that never settles — or behind a one-shot exit that never
  arrives — would have no trigger. The executor that took the hold arms one unreferenced
  timer for that deadline (`onCommitHoldExpired`) and clears it when it releases. The
  deadline belongs to the runner and not to one hold, so a timer that finds the hold still
  open — another executor's hold moved the deadline, and that executor's timer went when it
  released — arms itself again instead of giving up. It arms for a full deadline, not for
  what is left of the extended one, so that release can come up to one deadline late.
- **A parked drain stands down for whoever claimed the runner.** A release can start a
  successor while a drain is still parked on its commit: the expiry does, and so does the
  late commit of the turn before the draining one. That successor is in setup when the
  commit settles — it moves the turn epoch only when it enters the executor — so the epoch
  check alone let the drain start a second turn beside it. `tryDrain` clears `running`
  before it awaits the commit, so `running` set again afterwards means exactly that another
  turn claimed the runner, and the drain returns on it. The first version of this used a
  flag that the expiry set; two reviews each found a release the flag did not see, and the
  claim itself covers them all.
- **An expired holder ends nothing.** `PostTurnHold` counts depth with no owner and writes
  expired depth off at the next `begin`. A turn whose commit settled after its hold expired
  therefore took its `end` out of the hold of the turn the expiry had started, and then
  released the queue over that turn's unfinished commit. `begin` now returns the hold's
  generation and `end` ignores one that was written off; the commit hold passes it
  (`beginTurnCommit` / `endTurnCommit`), and so does the post-turn lease
  (`beginPostTurnWork` / `endPostTurnWork`), where an expired holder ended the idle
  protection of a newer turn.
- **A late exit leaves a successor's claim alone.** The streaming branch of the `done`
  handler cleared `running` whenever the turn epoch had not moved, and a successor does not
  move it before it enters the executor. A process that exits long after its result — while the turn
  the expiry or a drain started is still in setup — cleared that turn's claim, and the next
  release started a second turn beside it. The branch now carries the `turnInSetup` guard
  that the one-shot branch has had since planning#644.
- **A dispatched crash kept no hold at all.** A dispatched turn that dies with partial work
  reaches its commit through the no-result hook, which ends the turn on the adapter-`error`
  path. `onError` found the hold already taken by the `done` handler that called the hook,
  and that handler released it on its way out — so the commit ran with neither the commit
  hold nor the post-turn lease (invariant 5), and the gate above read nothing. The `done`
  handler now leaves the release to the error path when the hook started one
  (`errorPathOwnsHold`). The same review found this; it is older than Fix G.
- **A typed message waits; it is not queued.** `send_message` starts its turn itself, so it
  never reached the gate, and the same reproduction through a real WebSocket started the
  turn inside the interval. Routing it through `dispatch` was tried first and rejected: a
  released entry runs on the dispatched executor, which runs pre-turn compaction as a
  system turn and so replaces a resident streaming process the interactive path would have
  reused (two `pre-turn-compaction` tests caught it). `decideAndRunSend` instead awaits
  `turnCommitSettled` before its last read of turn state. The wait is bounded by the hold's
  own deadline, sits inside the send gate so later messages keep their order, and returns
  as soon as another turn has claimed the runner, at which point the existing check queues
  the message behind that turn.
- **An answer is queued.** `answer_question` claims the runner with no gate around it and
  treats whatever agent it finds as stale, so a turn that started while it waited would be
  refused, taken for a duplicate, or killed. It takes the branch it already had for a merge
  hold instead: the answer is dispatched as the user's next message and waits in the queue.
- **An answer that comes before the asking turn's result ends that turn.** Without live
  steering the asking process does not stay for the answer, and it can outlive the question's
  interrupt, so it is killed. The handler used to clear the slot as well, and a container
  runner drops the exit of a process that left its slot, so the asking turn never committed.
  The answer now goes to the head of the queue, and `endAskingTurn` (`send-message.ts`)
  gives the turn its exit: the terminal sequence commits, and its drain starts the answer.
  Nothing waits for the real exit.
- **A one-shot turn whose drain committed does not wait for its exit.** The pull request and
  release steps used to, and a container runner drops the exit once the process leaves its slot:
  to the turn that the drain started, or to a kill. `handleResult` now runs them after the drain,
  under the turn's lease, and arms the push last, as the streaming path does. With an empty queue
  nothing is committed at the result, and the turn still ends at its exit.
- **A steer that lost its turn.** The steer branch reads attachments before it writes to the
  agent. A turn that ended during those reads left the write going to an idle resident
  process, which starts a turn of its own on the uncommitted tree. The branch now decides
  the steer again after the reads. A turn that ended, or one that cannot take a steer (a
  system turn that started meanwhile), sends the message through `dispatch`. A turn that can
  take it gets it there and then, on the agent that holds the slot now, with the attachments
  just read. Comparing the turn epoch instead was tried and reverted: the epoch also moves on
  a retry of the same turn, and the dispatch it fell back to steered the text alone.
- **A dispatch with attachments is never steered.** `trySteerDispatch` sends the text and
  nothing else, and `dispatchOnRunner` tries it for a running turn before it reads any hold.
  So the fallback above could still lose the attachments — under a merge hold that arrived
  during the reads, for one. `isSteerableDispatch` now refuses a dispatch that carries
  images, files or uploads; behind a running turn it queues, and the drain resolves them.

- **A self-started turn that ends early holds the next one.** A turn the CLI starts for itself
  can end while the turn before it is still in its pull request step, and its commit waits for
  that step. The first turn's hold is gone by then, so nothing said that work was uncommitted: a
  next turn started, and the self-started turn's commit took the edits of both. The executor now
  takes a hold and a lease of its own at that result or process error (`holdForHandover`), and
  ends them when the turn takes its regular ones. The turn before does not signal idle meanwhile,
  because conflict repair starts on idle and does not pass admission. If its step hangs, the hold
  expires and the queue starts; as for every expired hold, the late commit can then take edits of
  a turn that runs by that time. Standing down instead was tried and rejected: a newer turn is no
  proof of a later commit, and the ended turn's release step was lost. The cost: the next message can wait for that step's GitHub calls.
  Guard: `self-started-turn-commit-hold.test.ts`.

What this does not cover:

- **A turn the CLI starts for itself** (a self-wake, `agent-listeners.ts`) is already
  running when ShipIt hears of it; nothing can hold its start. On the streaming path its own
  post-turn flow waits for the finished turn's (docs/235-agent-self-wake-liveness §7).
- **`runRebaseFlow`** is not a turn and does not pass admission. It saves uncommitted work
  itself before it rebases, so the work is not lost, but it can race the turn's commit for
  the same edits.
- **Before the hold is taken.** On the adapter-`error` path `agent-listeners.ts` clears
  `running` before `onError` reaches `holdPostTurn`, with `settleHandovers` in between. That
  is a few microtasks, which no timer or I/O callback fits in. A quota refusal carried in a
  result likewise takes the hold only after its stand-down, a microtask later.
- **Work that no commit covers.** The gate waits for a commit that is pending, not for one
  that will never run. A one-shot process that another turn displaced with an empty queue
  committed nothing (its `superseded` handler releases the hold without a commit), and a
  displacing turn that then fails in setup, before the executor takes a hold, commits
  nothing either; the next queued turn starts on that work. The stopped-background-jobs
  report keeps its wake off a displacement for this reason
  (docs/235-agent-self-wake-liveness §9).
- **A one-shot system turn whose exit never arrives** keeps `systemTurnInProgress`, which
  `finishTurn` alone releases. The expiry's release is refused by that hold, as every other
  release is; the stranded hold is the older problem of docs/304-stranded-system-turn-hold.

One behaviour change for callers: `releaseQueuedTurn` now returns `false` while a commit
hold is open, where it used to start the entry. The executor's release follows it.

## Fix H — a failed setup reaches the user

A setup that threw settled its sender and wrote a log line, and no viewer heard of it: the chat
kept its working state until a reload. `runDispatchedTurn` now reports the failure through
`reportTurnSetupFailure`, so every way into it is covered, and the typed drain does the same.

- **An error row, saved and emitted**, with the reason and the start of the message, which has
  no row of its own yet. The `error` event ends a page's working state, so while another turn
  holds `running` the report is a notice instead.
- **No report** for a turn that went back in the queue, a silent turn, or a driver's
  `postTurn: "none"` step. The last two have a sender that reports the failure itself.
- **`session_agent_finished` comes after the queue.** `dispatchOnRunner` sends it only when it
  still owned the claim and no queued turn started. A drain's failure needs none: the executor
  that ran the drain sends its own.
- **A drain that fails is repeated.** The executor drains once, and a resident process sends no
  `done`, so `tryDrain` goes on to the next entry until one starts or none is left.

## Key files

| Area | File | Change |
|---|---|---|
| Brand + producers | `src/server/orchestrator/prepared-dispatch.ts` *(new)* | Module-private `PREPARED` symbol, `PreparedDispatch`, `AgentDispatchInit`, `prepareDispatch`, `queuedMessageToDispatchOptions`, `withSettlement`, the exhaustiveness assertions |
| Settlement primitive | `src/server/orchestrator/turn-settlement.ts` *(new)* | `TurnHandle` / `TurnOutcome` / `createTurnSettlement` / `settleDroppedQueueEntries` |
| Runner contract | `src/server/orchestrator/session-runner.ts` | `dispatch(PreparedDispatch): TurnHandle`; `runDispatchedTurn(PreparedDispatch)`; `toQueuedMessage` narrowed; ONE shared `dispatchOnRunner` both runners delegate to; `clearQueue` / `dispose` settle dropped entries |
| Converter home | `src/server/orchestrator/queue-drain.ts` | Re-exports the converter (historical import path); `startQueuedMessage` unchanged |
| The regression | `src/server/orchestrator/turn-adoption.ts` | Hand-rolled `drainNext` deleted — it no longer compiles; routed through `startQueuedMessage` |
| Settlement wiring | `src/server/orchestrator/dispatched-turn.ts`, `turn-executor.ts` | One settlement per logical turn across retries; attempt-zero guard **deleted**; `done` handler settles from a `finally` |
| Runner impls | `src/server/orchestrator/container-session-runner.ts`, `turn-accumulator.ts` | Same narrowed signatures; queue teardown settles what it discards |
| Callers | `wake-session.ts`, `merge-watch.ts`, `app-lifecycle.ts` (CI auto-fix), `services/rebase-driver.ts`, `services/child-sessions.ts`, `services/github-ci-fix.ts`, `services/headless-sessions.ts`, `services/agent.ts`, `ws-handlers/send-message.ts` | Migrated to `prepareDispatch`; merge-watch consumes the OUTCOME instead of assuming delivery |
| Ordering | `src/server/orchestrator/bootstrap-managers.ts` | The adoption sweep is awaited before watch reconciliation (planning#261's second half); `mergeWatchManagerRef` forward-ref feeds `rebindDelivery` into every runner |
| **Fix C** — worker report | `src/server/session/agent-controller.ts` | `/agent/start` accepts `deliveryId`; `turnDeliveryId` is keyed to the TURN (cleared by `endTurn`) and published on `/agent/status` |
| Fix C — wire | `src/server/orchestrator/proxy-agent-process.ts`, `container-session-runner.ts` | `ProxyAgentProcess.deliveryId` / `setDeliveryId`, forwarded on `/agent/start`; `adoptWorkerTurn` reads `status.deliveryId` |
| Fix C — runner contract | `src/server/orchestrator/session-runner.ts` | `activeDeliveryId` + `hasDelivery()` on both runners; `deliveryId` on `AgentDispatchOptions` / `QueuedMessage`; `dispatch` publishes it synchronously and clears it on setup failure |
| Fix C — turn lifecycle | `src/server/orchestrator/turn-executor.ts`, `dispatched-turn.ts`, `turn-adoption.ts` | Publish at turn start, stamp on the spawn, clear in `settleTurn` before reporting; adoption rebinds via `deps.rebindDelivery` |
| Fix C — the owner | `src/server/orchestrator/merge-watch.ts` | Mints + persists `watchId:attempt`; `buildDeliverySettlement` shared by dispatch and rebind; `rebindDelivery`; derived `isDeliveryInFlight`; `inFlight` reduced to a `dispatching` lock |
| Fix C — persistence | `src/server/shared/types/domain-types/session.ts`, `agent-types.ts` | `SessionMergeWatch.deliveryId` (JSON column — no migration), `WorkerAgentStatus.deliveryId`, `AgentProcess.setDeliveryId?` |
| **Fix D** — recovery | `src/server/orchestrator/container-session-runner.ts` | `verifyRunningState` clears `activeDeliveryId`, emits `turn_abandoned`, releases the queue, and emits `idle` only when nothing was released |
| Fix D — settlement | `src/server/orchestrator/session-runner.ts` | `turn_abandoned` on `SessionRunnerEvents`; `dispatchOnRunner` settles it as `dropped` via the same `settleAsDropped` path as `disposed` |
| Fix D — one drain | `src/server/orchestrator/queue-drain.ts`, `bootstrap-managers.ts` | `releaseQueuedTurn` — `drainQueueForSession`'s body lifted into the module that owns the drain rule, shared by both no-turn-of-its-own paths |
| **Fix E** — admission | `src/server/orchestrator/session-runner.ts` | `DispatchAdmission`; one `enqueueOrRefuse(reason)` exit for every non-starting gate; `dispatch` takes it on both runners |
| Fix E — outcome | `src/server/orchestrator/turn-settlement.ts` | `"refused"` status + `turnRefused()` |
| Fix E — the caller | `src/server/orchestrator/services/rebase-driver.ts` | Resolution turn dispatches `{ whenBusy: "refuse" }`; the `runner.running` pre-check deleted; refusal rejects as 409 |
| Fix E — the log | `src/server/shared/git.ts` | `rebase` / `rebaseContinue` log the conflict stop and its file count |
| Fix E — restart half | `src/server/orchestrator/abandoned-rebase-sweep.ts` *(new)*, `bootstrap-managers.ts` | Boot sweep for checkouts left mid-rebase; records a pending agent notice |
| **Fix F** — the shared gate | `src/server/orchestrator/turn-admission.ts` *(new)* | `residentBackgroundWork` (moved from `session-runner.ts`) + `systemTurnBlockedByResidentWork`, the one reason string `dispatchOnRunner` and the drain both read |
| Fix F — gate the take | `src/server/orchestrator/queue-drain.ts` | `takeRunnableQueuedTurn` — the single entry point for taking a queue entry that will be run WITHOUT re-entering `dispatch` |
| Fix F — the drains | `src/server/orchestrator/ws-handlers/agent-execution.ts`, `dispatched-turn.ts`, `turn-adoption.ts` | Take the head through it; the interactive drain's shift moves *before* its `queue_updated` + `running = true` claim |
| Fix F — the release | `src/server/orchestrator/queue-drain.ts`, `runner-registry-factory.ts`, `turn-executor.ts` | `releaseQueuedTurn` takes through the same gate (no tail re-queue); the `background_work` listener calls it instead of hand-rolling a drain; `finishTurn` calls it synchronously in a `finally` once `drainSettled` |
| **Fix G** — the gate | `src/server/orchestrator/turn-admission.ts`, `session-runner.ts`, `queue-drain.ts` | `turnBlockedByPendingCommit`, read by `dispatchOnRunner` and by `takeRunnableQueuedTurn` |
| Fix G — the release | `src/server/orchestrator/turn-executor.ts` | `releaseTurnCommit` releases the queue once no drain of the turn's is in flight; `onCommitHoldExpired` is the backstop; `tryDrain` returns when the runner was claimed during its commit; `drainSettled` cleared when a drain begins; the `done` handler leaves the hold to an error path its hook started, and leaves `running` to a successor in setup |
| Fix G — the hold | `src/server/orchestrator/post-turn-hold.ts`, `session-runner.ts`, `container-session-runner.ts` | `begin` returns a generation and `end` ignores one that expired and was written off; `beginTurnCommit` / `endTurnCommit` carry it |
| Fix G — typed messages | `src/server/orchestrator/ws-handlers/send-message.ts`, `turn-admission.ts`, `dispatch-steering.ts` | `send_message` awaits `turnCommitSettled`; `answer_question` queues; a steer is decided again after its attachment reads; a dispatch that carries attachments is not steered |
| Fix D — the race | `src/server/orchestrator/ws-handlers/send-message.ts` | Re-reads `runner.running` after `verifyRunningState`, so a released entry isn't raced for the `_agent` slot |
| Fix D — banner scope | `src/server/shared/types/ws-server-messages/git.ts`, `services/rebase-driver.ts`, `api-routes-git.ts`, `client/hooks/message-handlers/rebase-*.ts` | `sessionId` on the four rebase lifecycle messages; handlers drop foreign ones (the guard `auto_resolve_started` already had) |
| **Fix H** — the report | `src/server/orchestrator/turn-setup-failure.ts`, `dispatched-turn.ts`, `session-runner.ts`, `ws-handlers/agent-execution.ts` | `reportTurnSetupFailure`; a no-result retry that cannot start is reported and leaves the turn to its own teardown; `tryDrain` (`turn-executor.ts`) goes on to the next entry |

## Testing

- `prepared-dispatch.test.ts` — **type-level** (`@ts-expect-error`, compiled by
  `npm run typecheck`, which fails on an *unused* directive, so the guard bites
  the moment the brand is removed): a hand-built `AgentDispatchOptions` and an
  inline literal cannot be passed to `dispatch` or `runDispatchedTurn`, and an
  incomplete `prepareDispatch` init does not compile. Plus the converter's
  runtime field coverage and `withSettlement`'s settle-even-if-the-consumer-throws
  behavior.
- `queue-drain.test.ts` — planning#257's round-trip guard, kept: it covers a field
  dropped *inside* the converter, which the brand does not.
- Exhaustiveness — adding a field to `AgentDispatchOptions` without updating
  `AgentDispatchInit` / `DISPATCH_FIELDS` fails to compile, naming the field.
- `integration_tests/turn-settlement.test.ts` — driven through the real
  `dispatch → runDispatchedTurn → executeAgentTurn` path with a fake agent:
  a no-result retry that **succeeds** settles once with success; one whose
  retries are **exhausted** settles once with failure (planning#262); an **errored**
  turn settles with the error outcome, not a success; a discarded queue entry
  settles as `dropped`; and a callback-bearing system turn queued behind an
  **ADOPTED** turn runs as a system turn and settles (planning#261).
- The existing planning#256 / planning#257 / planning#260 regressions pass unchanged — only the
  outcome literal in two assertions grew a `status` field.
- `integration_tests/restart-delivery-identity.test.ts` (planning#266) — the honest
  harness: a REAL `SessionWorker` over HTTP + SSE, a REAL `ContainerSessionRunner`
  and a REAL `MergeWatchManager`, run in the bootstrap order (adopt, then
  reconcile), for **both** `kind: "child"` and `kind: "self"`. A restart during a
  watch-originated turn yields ONE turn and the watch settles from the ADOPTED
  turn; a restart where the worker turn genuinely died redispatches exactly once
  (with a fresh id) and a second reconcile stands down; a manager instance that
  has never dispatched anything reaches the same verdict, which is the property
  "`inFlight` is no longer load-bearing for liveness" stated as a test. Nothing
  is faked at the orchestrator boundary — the id makes the round trip through the
  worker, so `/agent/status` reporting it is part of what's under test.
- `merge-watch.test.ts` — the manager-side half: an id is minted per attempt and
  persisted WITH it, a retry mints a distinct one, a queued delivery is
  recognized by a fresh manager, and `rebindDelivery` matches only a live
  non-terminal watch. Its `FakeRunner` models `hasDelivery` + a `simulateRestart`
  that drops the in-memory queue, so the fake tracks the contract rather than
  the old marker.
- `integration_tests/turn-settlement.test.ts` — when the published delivery flips:
  live in the same tick as `running`, live across the queued wait and through its
  own turn, and cleared BEFORE the consumer is told (a stale `true` reads as
  "never retry").

- `queue-drain.test.ts` / `integration_tests/system-turn-queue.test.ts` /
  `integration_tests/turn-settlement.test.ts` (planning#562) — the unit half covers
  `takeRunnableQueuedTurn` directly (a system turn is held while the resident has
  background work, a user turn never is, a system turn with no resident is not, and
  the held entry is handed over intact afterwards); the integration half drives all
  three drain sites through a real dispatch — the interactive drain, the drain inside
  a dispatched turn, and the adoption drain — asserting the resident CLI is not
  killed, the entry is still queued, and it runs once the background work ends. Each
  fails alone when its own drain site is reverted to a bare `dequeue()`. A fourth
  integration case is the release half: a system turn deferred behind a **system** turn
  runs when the hold clears and is queued exactly once — it hangs to the timeout without
  `finishTurn`'s release, and counts two `message_queued` without the listener's. Two more
  in `turn-drain-commit-ordering.test.ts` pin the release against this turn's own drain: a
  system turn that **errors** still commits first, and an error arriving while the commit is
  **still in flight** (a blocked `autoCommit`) starts nothing — which is where gating on
  `drainFired` rather than `drainSettled` resets the tree. A third queues **two** entries
  behind an errored system turn and asserts exactly one successor starts, which is what an
  awaited release gets wrong. One more in `turn-settlement.test.ts`: a completion callback
  that **throws** does not strand the deferred entry.

- `turn-admission-commit-pending.test.ts` (Fix G) — a real repository, a real commit
  held open, and a dispatched turn that begins with `git reset --hard`: after a streaming
  result, between a one-shot result and its exit, after an adapter error, and after a
  dispatched crash with partial work, the dispatch is queued and the finished turn's edit is
  in git before the turn starts. Two dispatches in the interval start one successor and
  commit once; a refusing caller is refused; a driver-owned step is admitted. Six more run
  the expiry on fake timers: an entry behind a one-shot turn whose exit never arrives starts
  when the hold expires; it still starts when a second hold extended the deadline and was
  released; a turn whose drain is parked on its commit starts one successor, not two, when
  that commit settles after the expiry — the successor is held in setup so the turn epoch
  cannot hide a missing guard — and the same when the successor was started by the late
  commit of the turn before it; a commit that settles after its hold expired leaves the
  hold of the turn the expiry started in place; and a streaming process that exits while that
  turn is in setup leaves its claim on the runner. `post-turn-hold.test.ts` has the owned
  `end` on its own.
  `integration_tests/system-turn-queue.test.ts` has the typed half through a real WebSocket:
  a `send_message` sent in the interval starts only after the commit, an `answer_question`
  is queued and then starts, and a wake that arrives while a message waits runs first.
  `integration_tests/steer-after-turn-end.test.ts` holds an attachment read open across the
  end of a turn and asserts that nothing is written to the idle agent until the commit lands,
  that nothing is written to a system turn that started in the meantime, that a turn which
  can take the steer receives it once, with the content of the file, and that a merge hold
  which arrived during the read queues the message with its attachment.

## Resolved decisions

- **Compiler enforcement over convention.** planning#261 was introduced by unrelated work
  following surrounding patterns; a documented rule and a converter module were not
  enough.
- **Brand the options rather than lint for object literals.** A lint rule is
  bypassable and lives outside the type system; the brand makes the invalid state
  unrepresentable.
- **Keep the converter round-trip test.** It guards a different surface (fields
  dropped *inside* the converter) than the brand does (converter bypassed entirely).
- **Settlement resolved in `finally`, retries inside one settlement.** Deletes
  planning#262's guard rather than fixing it.
- **Incremental migration via a callback adapter**, not a fifteen-caller rewrite.
- **`deliveryId` keyed to the TURN on the worker, not the spawn.** A resident
  streaming process outlives its turn, so a delivery held on `residentSpawn`
  would keep reporting as live after the turn ended — permanently suppressing a
  legitimate redispatch — and would leak onto the next turn `/agent/message`
  starts on the same process.
- **The liveness guard lives in `attemptDelivery`, not at each caller.** It is the
  one funnel every delivery path goes through, which is the same reason the
  settlement lives in the executor rather than at each dispatch site.
- **`rebindDelivery` rebuilds the settlement from the persisted row** rather than
  the manager keeping an in-memory map of deliveries. A map would be the same
  tracked-state mistake one layer up; the row already holds everything the
  callback needs (attempt number, `watchId`, `observedAt`).
- **The old `inFlight` set is reduced, not renamed.** What survives guards one
  `await` and is released in a `finally` — it cannot answer a liveness question
  it is not asked.
