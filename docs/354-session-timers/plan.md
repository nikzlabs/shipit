---
issue: planning#727
title: Session timers and the list of armed wakes — plan
description: A timer table and runner in the orchestrator that starts a turn when the session is free, and one read-side list of everything armed, each with a Disarm.
---

# Session timers and the list of armed wakes: plan

Implements [requirements.md](requirements.md). Visual reference:
[`mockup.html`](./mockup.html).

## What existed before

| Fact | Where |
|---|---|
| ShipIt gets no event for an armed timer of Claude's own. In a probe on 2026-12-24 a one-shot `CronCreate` fired on time in the flags ShipIt uses, with no `background_tasks_changed` before it. Its tool result says "Session-only (not written to disk, dies when Claude exits)". | probe |
| The box is `SubagentLines`. It reads only the transcript. | `client/components/SubagentLines.tsx` |
| A self merge watch has a card with Cancel. A parent's watch on a child has no card, and nothing cancels it. | `services/self-merge-watch.ts`, `services/child-sessions.ts:registerMergeWatch` |
| The user cannot cancel one armed merge, only withdraw the repository's permission. | `agent-merge-claims.ts` |
| A wake can be sent so that it starts now or is refused. After that, a compaction or a turn of the CLI's own can still put its prompt back in the queue. | `wake-session.ts` → `startOrRefuse`, `dispatched-turn.ts`, `turn-settlement.ts:TurnHandle` |
| The session inbox tells an agent only that messages wait, also in a running turn. The agent reads them with a command, and only that read clears them. | `services/session-inbox.ts`, docs/328-session-message-inbox |

## The command (req 1, 2)

```
shipit timer set --in 45m --note-file -
shipit timer set --at "2026-12-25 09:00" [--time-zone Europe/Zurich] --note-file -
shipit timer read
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
- `read` prints the notes of all due timers and ends them (below).
- `cancel` and `list` are for the fallback timer: "wake me in 30 minutes if the build
  has not come back", and the build comes back in five.

## The timer and its wake (req 1, 2, 11 to 17)

Table `session_timers`: `id`, `session_id`, `due_at`, `note`, `created_at`, `retry_at`,
`told_count`, `told_at`, `read_at`. **A timer can wake the session until the agent has read its note, or until
somebody disarms it.**

ShipIt tells the agent only that a timer is due. The agent reads the note with
`shipit timer read`, which returns every due note of the session and marks them read in one
transaction. A reply that gets lost on the way loses nothing: `shipit timer read --all` prints the
read ones again, as the inbox has it. The read is the proof of delivery, so nothing has to be concluded from how a turn
ended, and no copy of a note can wait in a queue and outlive a disarm. The cost is one command
for each wake.

`TimerRunner` in the orchestrator looks for due rows every 30 seconds, as `ScheduleRunner`
does, at the time of the next one that is due, and when a session goes idle. There is no timer
per session: one timeout serves all. It starts when the server
listens, after the turns that survived a restart are adopted, and stops before the server closes:
the agent that it wakes calls back at once. A start that is under way then is dropped. Sessions
with no container are started one after the other.

| The session | What the runner does |
|---|---|
| A turn runs | steers one line into it, as automatic work, as the inbox does (`steer-or-refuse`, `bestEffortSteer`): "[ShipIt] Your timer for 14:30 is due. Run `shipit timer read` to read your note." Each timer is told once in a turn (req 11), and a turn is known by its own identity (`turn-stop-request.ts:currentTurnPhase`), because a queued one can follow with no idle moment between. A lost steer is dropped, and the end of the turn is the next chance |
| ShipIt rebases, or compacts the conversation | nothing until that is over: the process of such a turn ends with it, and it must do no other work (`runner.sessionHold`) |
| A turn runs, and the harness takes no message mid-turn or `advanced.liveSteering` is off | nothing; the end of the turn is the next chance |
| Idle | starts a turn with `wakeSessionWithTurn` and `startOrRefuse`, with the same line as its text. The container is started if there is none. One turn serves all due timers (req 15) |
| A question waits, or a scheduled run was stopped | nothing: the start is refused (docs/322-question-holds-automatic-turns), because the wake is automatic and does not ask to pass the hold as the inbox does. `read` answers that the notes wait too, so that an inbox turn in between cannot use them up. The user's reply starts a turn, and the line goes into that (req 17) |

`read` says how late the agent was told (`told_at`, req 16), and "nothing is due" when the user disarmed the timer
in the meantime. `stillWanted` drops a start when none of the timers that asked for it is due any
more after the container has booted; one that only waits its pause does not carry a start. When
another turn took the session during the boot, the line goes into that turn. A session has at most
one start under way, and none while it is archived (`sessions.ts:whileArchiving`): the container
and the checkout go before the archive is recorded.

**When the note is not read** — a crash, no container, no quota, an agent that ignores the
line — the timer is still due. With each start `retry_at` is stored first, before anything else can
start one; it moves on by a pause
that grows from a minute to an hour, as the inbox spaces its turns; after a refusal for quota it is the
reset, when the provider names one (`quota-wait.ts`), and nothing shortens that. A timer is never given up. A ShipIt
restart changes nothing: the row holds all that matters. Stop does not end a due timer either; its
line is in the box with Disarm until it is read.

One small window stays: an accepted start can be put back in the queue by a compaction. If the
user disarms in that moment, a short turn still runs and finds nothing due. The turn after such a
compaction can also get the line a second time, which changes nothing: a note is read once.

**A background job that still runs does not hold the timer back.** The wake normally goes to
the resident process, and the job lives on (`dispatched-turn.ts`, `runOnce`). It does not
when that process must be replaced first: a changed model or account, a rewind, a changed MCP
set or status-card setting. Then the job ends, as it does for a message from the user.

### Compared

The goal: the agent has the note at the time, whatever happened to the container, to ShipIt
or to a job it left running, and the user can stop it until then.

| Option | Restart, stopped container | A background job hangs | Disarm | Cost |
|---|---|---|---|---|
| **Own rows, read by command** (chosen) | fires late | wakes | complete, but for the window above | a store, a small runner, one command for each wake |
| The note in the wake's prompt, as the self merge watch does | fires late | wakes | incomplete: a queued or held prompt outlives its row (`held-turns.ts`), and a steered one has no receipt | rules for when a turn counts as delivery |
| Post the note to the session inbox | fires late | **does not wake**: the inbox starts no turn while background work is tracked, up to an hour (`session-inbox.ts:hasLiveWork`) | until it is posted | least code |
| A one-time schedule | fires late | not applicable | complete | starts a new session without this conversation |
| The harness's own timer | lost | wakes | no | none, but invisible, and only some harnesses have one |

## The list of armed things (req 3 to 7)

The list itself is not stored. `services/armed-items.ts` reads each source and gives one
shape: `id`, `kind`, `title`, `detail`, and `dueAt`, `note`, `pr` or `session` where there is one.

| Kind | Source | Listed while | Disarm |
|---|---|---|---|
| Timer | `session_timers` | not read, so also when it is due | delete the row; the card ends as disarmed |
| Own pull request | `selfMergeWatch` | `armed` | `cancelSelfMergeWatch`, as the card's button |
| Child's pull request | the child's `mergeWatch`; shown in the **parent's** box | `armed` | new state `cancelled` |

**A child's line says what it waits for** (req 22). With an open pull request it reads
`PR #N of “title”` · `merges or closes`. Without one it reads `Next PR of “title”` · `no PR
yet` and carries `nextPr`; the browser adds `child idle` or `child working` from its lists of
running sessions and of sessions with background work (`activeRunnerSessions`,
`backgroundTaskSessions`), so the line follows the child without a server
event. Idle is in the warning colour, and the tooltip and the dialog say that nothing fires
until the child gets more work.
| Merge when checks pass | `agent_merge_claims`, only `origin = 'auto'` | `pending` | `releasePending`, without the inbox message that its other ends send (req 20). The notice in the transcript stays (docs/343-agent-merge-cancel-notice req 4) |

- **One route disarms all kinds**: `POST /api/sessions/:id/armed/:kind/:itemId/disarm`,
  browser only. The cards use it too; the self watch's own cancel route is gone. It acts only on that item in the state "listed while" names, and
  otherwise answers "no longer armed". The agent cancels its own timers by command.
- **An armed merge needs an id of its own.** Today a claim is matched by pull request,
  commit and method, so a new request with the same three would be cancelled by a click on
  the old line. Each arming gets an `arm_id`, and the delete names it.
- **A sandbox's `gh pr merge --auto` is not listed.** ShipIt hands it to GitHub and keeps no
  record of it (`services/github.ts`), so there is nothing to read. To list it, ShipIt has to
  store the request and ask GitHub how it ended.
- **A child's watch is not set to null.** It carries which pull request the parent was
  already told about, and docs/196-session-notify-on-merge req 4 needs that at the next arm.
  `cancelled` is terminal and keeps that. The user said not to tell the parent, so when it arms
  again, a pull request that ended before that arm counts as told. This must cover all three
  places that remember one: the watch itself, the child's previous merge and its saved status
  (`merge-watch.ts:unreportedPrFor`). ShipIt can also learn of
  such an end after the arm, so the new watch keeps the time of the arm (`ignoresPrsEndedBefore`)
  and compares GitHub's own time of the end with it. The saved status keeps that time too
  (`prEndedAt`), for a restart in between.
- **What the user disarmed, the agent is told** with its next prompt (req 20). Otherwise it goes on
  to plan with a wake that will not come. The disarm stores this in its own transaction, and
  it is a notice with a receipt, as the outcome of a card is (`card-outcome-notice.ts`). The
  ordinary pending notice will not do: a branch sync overwrites it. An empty turn, with no model
  call, does not count as the receipt (`turn-executor.ts:emptyTurnReason`).

**Transport.** A WS message `armed_items` carries the session's whole list on every change,
and `GET /history` carries the same list, so a reload and a session switch need no replay. A
list that the socket brings during a history load is the newer one and stays. The socket sends
the list again when it attaches, because a restored session attaches long after its history was read.
The stores report their own writes to one feed that sends it; no caller has to remember.
docs/235-agent-self-wake-liveness §5h learned this for background work. The list is state
and is not persisted as transcript; the cards are.

## The box (req 3, 6)

`SubagentLines` gets a second kind of line, between the running sub-agents and "Finished
subagents": icon, name, grey detail, time, **Disarm**. The time is a countdown for a timer,
then "due" until the note is read, and absent for the others. Timers come first, the next due on top. There is no label, as in
docs/339-subagent-lines-above-input req 4.

- **Disarm is a visible word, not an ✕.** An ✕ reads as "hide this line".
- A click on the line opens a small dialog with the full note, when it was set, the due time
  and the pull request. The pull request and a child session are links (req 21): a pull request
  opens in the PR tab of its session, and Ctrl/Cmd-click opens GitHub (`PrLink.tsx`, `SessionLink.tsx`). The pull requests that a notice names are links as well.
- The box shows when anything is armed, also in a session that never ran a sub-agent.
- An ended item leaves the box. For a timer and the session's own watch, the card in the chat
  says how it ended.

## The chat card (req 8, 9)

`TimerCard`: the note, the due time in the viewer's zone, and **Disarm**. Its ends: fired,
fired late, disarmed by the user, cancelled by the agent. A fork does not copy the card of an armed
timer, which stays with the session that set it. It is persisted
through `emitChatCard`, and one helper writes the ends, as `endSelfMergeWatchCard` does. The
self-watch card stays, and its button says **Disarm** too, so that one act has one name
(req 6). A watch on a child and an armed merge have no arm card today, and get none.

## What "done" and "idle" mean with an armed timer

The session row carries `timerDueAt`, the next due time (req 19). A change of it sends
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

## The harnesses' own timers (req 10)

They stay as they are: Claude's `CronCreate` and `ScheduleWakeup`, Grok's `scheduler_create`,
Antigravity's `schedule`. ShipIt can neither show nor disarm one, and it ends with the agent
process. The guidance below tells agents to use `shipit timer` for their own waits. A command
of the harness that brings its own timer, such as Claude's `/loop`, keeps using that.

## Agent guidance

`/shipit-docs/timers.md`, one line in the system prompt, and the pages that today say a timer
does not survive (`environment.md`, the wiki). It says why ShipIt's timer is the one to use: it survives a stopped container, and
the user can see and disarm it. The rule: **wait for the event when there is
one** (a background command's end, `notify-on-merge`, a consult), and use a timer when there is
none, or as a fallback. Each wake sends the whole conversation to the model again, so a short
polling loop is the expensive way.

## Risk that stays

An agent can set a new timer in every wake and so run on, with nobody there, on the user's
quota. A schedule needs a confirmation for that; a timer does not. The box, the card and the
place in the active list make it visible, and one click stops it. The user was offered a limit
and did not take it (req 13).

## Order of work

1. The list, the box and Disarm, for the watches and the armed merge.
2. Timers: table, runner, command, card, "done" and attention.
3. The docs and the system prompt line.

## Key files

- `orchestrator/session-timer-store.ts`, `orchestrator/timer-runner.ts`, `orchestrator/timer-card.ts`
- `orchestrator/services/session-timers.ts`, `orchestrator/services/timer-time.ts`
- `orchestrator/services/armed-items.ts`, `orchestrator/disarm-notice.ts`, `orchestrator/api-routes-armed.ts`
- `orchestrator/merge-watch.ts`, `orchestrator/agent-merge-claims.ts`
- `orchestrator/dispatched-turn.ts`, `orchestrator/ws-handlers/agent-execution.ts`: the disarm notice
- `session/agent-shim/shipit-timer.ts`, `session/agent-ops-routes.ts`
- `client/components/SubagentLines.tsx`, `client/components/ArmedLine.tsx`, `client/components/TimerCard.tsx`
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
- **Repeating timers** (req 12). Work on a rhythm is a schedule, which the user confirms.
