---
issue: planning#727
title: Session timers and the list of armed wakes — plan
description: A timer table and runner in the orchestrator that starts a turn when the session is free, and one read-side list of everything armed, each with a Disarm.
---

# Session timers and the list of armed wakes: plan

Implements [requirements.md](requirements.md). Where it depends on an open
question it follows the recommended answer and says so. Visual reference:
[`mockup.html`](./mockup.html).

## What exists today

| Fact | Where |
|---|---|
| ShipIt gets no event for an armed timer of Claude's own. In a probe on 2026-12-24 a one-shot `CronCreate` fired on time in the flags ShipIt uses, with no `background_tasks_changed` before it. Its tool result says "Session-only (not written to disk, dies when Claude exits)". | probe |
| The box is `SubagentLines`. It reads only the transcript. | `client/components/SubagentLines.tsx` |
| A self merge watch has a card with Cancel. A parent's watch on a child has no card, and nothing cancels it. | `services/self-merge-watch.ts`, `services/child-sessions.ts:registerMergeWatch` |
| The user cannot cancel one armed merge, only withdraw the repository's permission. | `agent-merge-claims.ts` |
| A wake can be sent so that it starts now or is refused. After that, a compaction or a turn of the CLI's own can still put its prompt back in the queue. | `wake-session.ts` → `startOrRefuse`, `dispatched-turn.ts`, `turn-settlement.ts:TurnHandle` |
| A notice can ride a prompt: its text is read from the database when the prompt is built, and written off only when the agent has answered that prompt. The inbox and the card outcomes use it. | `turn-settlement.ts:NoticeDelivery` |

## The command (req 1, 2)

```
shipit timer set --in 45m --note-file -
shipit timer set --at "2026-12-25 09:00" [--time-zone Europe/Zurich] --note-file -
shipit timer list [--json]
shipit timer cancel <id>
```

- **The note is required**, as it is for `shipit session restart`. A merge wake can
  name its pull request; a timer has nothing to say but the note, and the
  conversation can be compacted before it fires.
- `--in` takes minutes, hours and days (`90m`, `2h`, `1d12h`).
- `--at` without a zone or an offset is in **the user's** time zone. The container
  runs in UTC and an agent has no source for the user's zone, so "at 9" would silently
  be wrong. The browser sends its zone when it opens the global event stream, and
  ShipIt keeps the last one. With none known, the command refuses and asks for a zone.
  The reply names the zone it used, and the card shows the time in the viewer's own
  zone, so a wrong one is visible at once.
- A time in the past is refused.
- `cancel` and `list` are for the fallback timer: "wake me in 30 minutes if the build
  has not come back", and the build comes back in five.

## The timer and its wake (req 1, 2)

Table `session_timers`: `id`, `session_id`, `due_at`, `note`, `created_at`, `told_at`,
`told_count`, `retry_at`. A row lives until the agent has the note, or until somebody disarms it.

**The note never travels in a wake.** It is a notice, built from the due rows in the last
step before a prompt goes out. A wake only makes that prompt exist. So no copy of a note can
wait in a queue and outlive its row.

1. `TimerRunner` in the orchestrator looks for due rows every 30 seconds, as
   `ScheduleRunner` does, and when a session goes idle. There is no timer per session. It
   starts after the turns that survived a restart are adopted.
2. It starts a turn with `wakeSessionWithTurn` and `startOrRefuse`. The text of that turn is
   fixed: "A timer that you set is due." While a turn runs, its commit is open, or a question
   waits (docs/322-question-holds-automatic-turns), the start is refused, and the end of the
   turn is the next chance. `stillWanted` drops the start if no row is due any more after the
   container has booted.
3. When the prompt is built, all due rows go in: "Your timer for 14:30 (set at 13:45). Your
   note: …". A late one says how late. If the user writes first, their message carries the
   notes, and no extra turn starts. Both places that build prompts do this
   (`dispatched-turn.ts` and `ws-handlers/agent-execution.ts`). In that step each row gets
   `told_at` and a `retry_at` after a growing pause, a minute up to an hour. So nothing has to
   report a failure: a row that is still there at `retry_at`, with no turn running, is due again.
4. The receipt deletes the rows it was built from.

**Which prompts carry the notes.** Those that carry the card outcomes, so not a native
command, a compaction or a step of a rebase: they drop the text or cannot act on it. Also not
a turn that passes a waiting question, such as the inbox turn: the note would be spent on a
turn that must not do the work. These neither read nor mark the rows.

**What counts as a receipt.** The agent's own answer to that prompt, as for the other notices,
and in addition a turn that is not empty. The general receipt accepts a result with no model
call (`turn-executor.ts:emptyTurnReason`), which for a timer means a lost wake. The disarm
notice asks for the same.

**Stop.** When the user stops a turn that carried timers, the stop itself deletes the rows it
told. A stopped turn can end with no result and no exit (`services/agent-interrupt.ts`), and
without this the timer would come back a minute later. `wasInterrupted` is not the signal: a
question sets it too.

**When it goes wrong:**

| Case | What happens |
|---|---|
| No receipt: a crash, a failed setup, an empty turn | the row is still there. When the turn has ended, its line is back in the box, and it is due again at `retry_at`. It is never given up |
| The container does not start | no prompt was built, so the runner itself sets `retry_at`, with the same pause |
| No account has quota | the same as no receipt, and the pause lasts until the reset when the provider names one (`quota-wait.ts`). ShipIt can see such a turn as completed (`turn-settlement.ts:NoticeDelivery`); the receipt is what tells them apart |
| ShipIt restarts during the turn | the receipt is lost with the process, so the agent is told a second time when that turn has ended. The notice then says when it was told first. A repeat is cheaper than a wake that never comes |
| The user disarms after the start was accepted but before the prompt is built | the note is not in the prompt. If the start was put back in the queue in that moment, a short turn still runs, and it says that nothing is due |
| The session is archived | its rows are deleted |

**A background job that still runs does not hold the timer back.** The wake normally goes to
the resident process, and the job lives on (`dispatched-turn.ts`, `runOnce`). It does not
when that process must be replaced first: a changed model or account, a rewind, a changed MCP
set or status-card setting. Then the job ends, as it does for a message from the user.

### Compared

The goal: the agent has the note at the time, whatever happened to the container, to ShipIt
or to a job it left running, and the user can stop it until then.

| Option | Restart, stopped container | A background job hangs | Disarm | Cost |
|---|---|---|---|---|
| **Own rows, told as a notice** (chosen) | fires late | wakes | complete | a store and a small runner |
| The note as the wake's prompt, as the self merge watch does | fires late | wakes | incomplete: a queued or held prompt outlives its row (`held-turns.ts`) | delivery ids, settlement rules, and a way to pull prompts out of queues |
| Post the note to the session inbox | fires late | **does not wake**: the inbox starts no turn while background work is tracked, up to an hour (`session-inbox.ts:hasLiveWork`) | until it is posted | least code |
| A one-time schedule | fires late | not applicable | complete | starts a new session without this conversation |
| The harness's own timer | lost | wakes | no | none, but invisible, and only some harnesses have one |

**Due during a running turn** (open question 3; recommended: right after it). This is what
step 2 does.

## The list of armed things (req 3 to 7)

The list itself is not stored. `services/armed-items.ts` reads each source and gives one
shape: `id`, `kind`, `title`, `detail`, and `dueAt`, `note` or `pr` where there is one.

| Kind | Source | Listed while | Disarm |
|---|---|---|---|
| Timer | `session_timers` | not told, or told in a turn that ended without a receipt | delete the row; the card ends as disarmed |
| Own pull request | `selfMergeWatch` | `armed` | `cancelSelfMergeWatch`, as the card's button |
| Child's pull request | the child's `mergeWatch`; shown in the **parent's** box | `armed` | new state `cancelled` |
| Merge when checks pass | `agent_merge_claims` | `pending` | `releasePending` |

- **One route disarms all kinds**: `POST /api/sessions/:id/armed/:kind/:itemId/disarm`,
  browser only. It acts only on that item in the state "listed while" names, and
  otherwise answers "no longer armed". The agent cancels its own timers by command.
- **An armed merge needs an id of its own.** Today a claim is matched by pull request,
  commit and method, so a new request with the same three would be cancelled by a click on
  the old line. Each arming gets an `arm_id`, and the delete names it.
- **A child's watch is not set to null.** It carries which pull request the parent was
  already told about, and docs/196-session-notify-on-merge req 4 needs that at the next arm.
  `cancelled` is terminal and keeps that. The user said not to tell the parent, so when it arms
  again, a pull request that ended before that arm counts as told. This must cover all three
  places that remember one: the watch itself, the child's previous merge and its saved status
  (`merge-watch.ts:unreportedPrFor`).
- **What the user disarmed, the agent is told** with its next prompt. Otherwise it goes on
  to plan with a wake that will not come. The disarm stores this in its own transaction, and
  it is a notice with a receipt, as the outcome of a card is (`card-outcome-notice.ts`). The
  ordinary pending notice will not do: a branch sync overwrites it.

**Transport.** A WS message `armed_items` carries the session's whole list on every change,
and `GET /history` carries the same list, so a reload and a session switch need no replay.
The stores report their own writes to one feed that sends it; no caller has to remember. The
feed also sends when a turn ends: a timer that was told without a receipt returns to the box
then, and no store is written for that.
docs/235-agent-self-wake-liveness §5h learned this for background work. The list is state
and is not persisted as transcript; the cards are.

## The box (req 3, 6)

`SubagentLines` gets a second kind of line, between the running sub-agents and "Finished
subagents": icon, name, grey detail, time, **Disarm**. The time is a countdown for a timer,
and absent for the others. Timers come first, the next due on top. There is no label, as in
docs/339-subagent-lines-above-input req 4.

- **Disarm is a visible word, not an ✕.** An ✕ reads as "hide this line".
- A click on the line opens a small dialog with the full note, when it was set, the due time
  and the pull request.
- The box shows when anything is armed, also in a session that never ran a sub-agent.
- An ended item leaves the box. For a timer and the session's own watch, the card in the chat
  says how it ended.

## The chat card (req 8, 9)

`TimerCard`: the note, the due time in the viewer's zone, and **Disarm**. Its ends: fired,
fired late, disarmed by the user, cancelled by the agent. It is persisted
through `emitChatCard`, and one helper writes the ends, as `endSelfMergeWatchCard` does. The
self-watch card stays, and its button says **Disarm** too, so that one act has one name
(req 6). A watch on a child and an armed merge have no arm card today, and get none.

## What "done" and "idle" mean with an armed timer

The session row carries `timerDueAt`, the next due time. A change of it sends
`session_list`, so that other tabs follow.

`session-resolution.ts:isOwnWorkFinished` answers "not done" while it is set. These ask it,
so they all change:

| Reader | Effect of an armed timer |
|---|---|
| Sidebar group and cap (`sessions.ts:filterVisibleInSidebar`) | the session stays in the active list |
| `idle-enforcer.ts` | the container is no longer stopped just because the session is done. Memory pressure can still take it, and that is harmless: the timer is not in it |
| `data-retention-sweep.ts` | `/persist` is kept |
| `services/child-sessions.ts` | a child with a timer still takes messages from its parent, and counts against the limit of live children |
| `services/idle-compaction.ts` | the conversation can be compacted while the timer waits; the note is why that is safe |

And these are changed on their own:

- `run-finished.ts`: a scheduled run with an armed timer is not finished. Disarming decides
  again. A run that the user stopped is finished all the same, and its timer waits until the
  user writes in it. The schedule's next run still starts, because the overlap rule asks whether a run
  works, not whether it is finished (`schedule-runner.ts:sessionBusy`).
- `useAttentionInfo.ts`: only the last line, "Waiting for your input", is left out. A
  question, a failed CI run, a conflict and a manual step still show.

Merge watches change none of this: such a session does wait for the user, who merges.

## The harnesses' own timers (open question 2; recommended: switch them off)

Off means that every timer is one the user can see and disarm. For Claude that is
`CronCreate` and `ScheduleWakeup` in the `deny` list of
`docker/agent-hooks/managed-settings.json`. Its `/loop` command uses them and stops working.
`Monitor` stays: it watches a process. Grok has `scheduler_create` and Antigravity
`schedule`; the implementation checks what each can switch off, and says which cannot.

## Agent guidance

`/shipit-docs/timers.md`, one line in the system prompt, and the pages that today say a timer
does not survive (`environment.md`, the wiki). The rule: **wait for the event when there is
one** (a background command's end, `notify-on-merge`, a consult), and use a timer when there is
none, or as a fallback. Each wake sends the whole conversation to the model again, so a short
polling loop is the expensive way.

## Risk that stays

An agent can set a new timer in every wake and so run on, with nobody there, on the user's
quota. A schedule needs a confirmation for that; a timer does not. The box, the card and the
place in the active list make it visible, and one click stops it. Nothing else limits it.

## Order of work

1. The list, the box and Disarm, for the watches and the armed merge.
2. Timers: table, runner, command, card, "done" and attention.
3. The harness timers, and the docs.

## Key files

- `orchestrator/session-timer-store.ts`, `orchestrator/timer-runner.ts` (new)
- `orchestrator/services/session-timers.ts`, `orchestrator/services/armed-items.ts` (new)
- `orchestrator/merge-watch.ts`, `orchestrator/agent-merge-claims.ts`
- `orchestrator/dispatched-turn.ts`, `orchestrator/ws-handlers/agent-execution.ts`: the notice
- `session/agent-shim/shipit-timer.ts` (new), `session/agent-ops-routes.ts`
- `client/components/SubagentLines.tsx`, `client/components/TimerCard.tsx` (new)
- `shared/session-resolution.ts`, `client/hooks/useAttentionInfo.ts`, `orchestrator/run-finished.ts`

## Rejected

- **One table for everything armed.** Each source has rules of its own that a shared row
  would have to carry (the pull requests a parent was told about, the commit a merge is
  bound to). Reading them together costs one function.
- **Moving the wake code out of `merge-watch.ts` to share it.** It queues its wake, and it
  drops the wake when another turn ran during a quota wait.
- **Always asking for a time zone.** The agent would have to guess it.
- **A confirmation card for each timer.** The user asked for a card like the ones that arm at
  once.
- **Repeating timers.** Work on a rhythm is a schedule, which the user confirms.
