---
issue: planning#727
title: Session timers and the list of armed wakes — plan
description: A timer table and scheduler in the orchestrator, one wake engine shared with the self merge watch, and one read-side list of everything armed.
---

# Session timers and the list of armed wakes: plan

Implements [requirements.md](requirements.md). Where it depends on an open
question it follows the recommended answer and says so. Visual reference:
[`mockup.html`](./mockup.html).

## What exists today

| Fact | Where |
|---|---|
| Claude's own timers are not on the wire as background work, so ShipIt cannot see one that is armed. In a probe on 2026-12-24 a one-shot `CronCreate` produced no `background_tasks_changed` event. Its tool result says "Session-only (not written to disk, dies when Claude exits)". | probe, `StreamingClaudeProcess` flags |
| The box is `SubagentLines`. It reads only the transcript. | `client/components/SubagentLines.tsx` |
| A self merge watch has a card with Cancel. A parent's watch on a child has no card and nothing cancels it. | `services/self-merge-watch.ts`, `services/child-sessions.ts:registerMergeWatch` |
| An armed merge ends by a merge, a refusal, a moved branch, or withdrawal of the repository's permission. The user cannot cancel one request. | `agent-merge-claims.ts` |
| Automatic wakes are held while a question waits, and saved. | `wake-session.ts`, `held-turns.ts` |

## The command (req 1, 2)

```
shipit timer set --in 45m            --note-file -
shipit timer set --at "2026-12-25 09:00" [--time-zone Europe/Zurich] --note-file -
shipit timer list [--json]
shipit timer cancel <id>
```

- **The note is required**, as it is for `shipit session restart`. A merge wake can
  name its pull request; a timer has nothing to say but the note, and the
  conversation can be compacted before it fires.
- `--in` takes minutes, hours and days (`90m`, `2h`, `1d12h`).
- `--at` without a zone or an offset is in **the user's** time zone. The container
  runs in UTC and an agent does not know better, so "at 9" would silently be wrong.
  The browser sends its zone when it opens the global event stream, and ShipIt keeps
  the last one. With none known, the command refuses and asks for a zone.
- A time in the past is refused. The reply prints the due time in the zone used and
  in UTC, so that the agent can check it.

## The timer (req 1, 2)

Table `session_timers`: `id`, `session_id`, `due_at`, `note`, `created_at`, and the
delivery fields of the wake engine below. A row exists while the timer is armed or its
wake is in delivery. The chat card is the record of what became of it.

`TimerRunner` in the orchestrator reads the rows that are due. It sets one
`setTimeout` for the earliest due row of all sessions, and also passes every 30
seconds, so a clock change or a restart loses nothing. There is no timer per session.
Archiving a session deletes its rows, through the listener that issue attachments use.

When rows are due, all due rows of one session go into one wake prompt:

> Your timer for 14:30 is due (set at 13:45). Your note: …

A late one adds how late it is, and why if ShipIt knows.

## The wake: one engine, shared with the self merge watch

The self merge watch already has what a timer needs: a durable delivery id that a
restart can bind again, a retry with backoff that gives up after five attempts and says
so, the wait for a quota reset, the check for a turn that the worker still runs, and the
hold while a question waits. It is part of `MergeWatchManager`.

That part moves into `wake-delivery.ts`, and both use it. The merge watch keeps its
storage and its rules about pull requests. The move is a change of its own, first, with
the existing merge-watch tests as the proof that nothing changed.

Compared on the goal, "the agent is awake at the time, once, whatever happened to the
container, ShipIt or a job it left running":

| Option | Restart, stopped container | A background job hangs | Cost |
|---|---|---|---|
| **Shared wake engine** (chosen) | fires late, once | wakes: the turn reuses the resident process (`dispatched-turn.ts:runOnce`) | the move out of `merge-watch.ts` |
| The session inbox | fires late, once | **does not wake**: the inbox starts no turn while background work is outstanding (`session-inbox.ts:hasLiveWork`) | least code; one more command for the agent to read the note |
| A one-time schedule | fires late, once | not applicable | starts a new session, which has none of this conversation |
| The harness's own timer | lost | wakes | none, but invisible, and only some harnesses have one |

The second column decides it. "Wake me in 20 minutes if the build has not come back"
is an obvious use of a timer, and the inbox is silent in exactly that case.

One limit stays. If the session's model or account changed since the resident process
started, the wake needs a new process and ends the background job, as a message from the
user does.

**Due during a running turn** (open question 3; recommended: right after it): the wake
queues as a turn of its own. It is never steered into the running turn, as a merge wake
is not.

## The list of armed things (req 3 to 7)

Nothing new is stored. `services/armed-items.ts` reads each source and gives one shape:

```ts
interface ArmedItem {
  id: string;            // the source's own id: timer id, watchId, claim
  kind: "timer" | "self-merge" | "child-merge" | "merge-request";
  title: string;         // first line of the note, "PR #3501 merges", …
  detail: string;
  dueAt?: string;        // timers
  armedAt?: string;
  note?: string;
  pr?: { number: number; url: string };
}
```

| Kind | Source | Owner | Disarm |
|---|---|---|---|
| Timer | `session_timers` | the session | delete the row; the card ends as disarmed |
| Own pull request | `selfMergeWatch` | the session | `cancelSelfMergeWatch`, as the card's button |
| Child's pull request | the child's `mergeWatch` | **the parent**, so it shows in the parent's box | new state `cancelled` |
| Merge when checks pass | `agent_merge_claims`, `pending` | the session | `releasePending` with the agent notice |

- **A child's watch is not set to null.** It carries which pull request the parent was
  already told about, and docs/196-session-notify-on-merge req 4 needs that at the next
  arm. The new state is terminal and keeps those fields.
- **Only what can still be stopped is listed.** A merge that is in flight, or a wake
  that was dispatched, is gone from the box.
- **One route disarms all kinds**: `POST /api/sessions/:id/armed/:kind/:itemId/disarm`,
  browser only. The id must match, so a stale line cannot disarm a newer watch. A line
  that is gone answers "no longer armed". The agent cancels its own timers with
  `shipit timer cancel`.
- **What the user disarmed, the agent is told** with its next prompt
  (`appendPendingAgentNotice`). Otherwise it goes on to plan with a wake that will not
  come.

**Transport.** A WS message `armed_items` carries the session's whole list, sent on every
change, and `GET /history` carries the same list, so a reload and a session switch need no
replay. The stores report their own writes to one feed, and the feed sends: callers cannot
forget it. docs/235-agent-self-wake-liveness §5h learned this for background work. It is
state and not transcript content, so it is not persisted; the cards are.

## The box (req 3, 6)

`SubagentLines` gets a second kind of line, under the running sub-agents and above
"Finished subagents": icon, name, grey detail, time, and a **Disarm** button. The time is a
countdown for a timer, and nothing for the others. There is no label, as
docs/339-subagent-lines-above-input req 4 has it. Timers come first, the next due on top.

- **Disarm is a visible word, not an ✕.** An ✕ reads as "hide this line".
- A click on the line opens a small dialog with the full note, when it was set, the due
  time in the browser's zone, and the pull request.
- The box shows when anything is armed, also in a session that never ran a sub-agent.
- An ended item leaves the box. There is no "finished" list for it: the card in the chat
  says how it ended.

## The chat card (req 8, 9)

`TimerCard`: the note, the due time, and **Disarm**. It has the ends that apply of
`SelfMergeWatchCard`: fired, disarmed by the user, cancelled by the agent, wake failed.
It is persisted through `emitChatCard`, with its ends written by one helper as
`endSelfMergeWatchCard` does. The self-watch card stays, and its button says **Disarm**
too, so that one act has one name (req 6).

A watch on a child and an armed merge have no arm card today, and get none: req 8 keeps
the cards that exist, and req 9 adds one for timers.

## What "idle" and "done" mean with an armed timer

The session row carries `timerDueAt`, the next due time. Places that read it:

| Place | Change |
|---|---|
| `session-resolution.ts:isOwnWorkFinished` | not done. This covers the sidebar group, the sidebar cap, the idle stop of done sessions and the retention of `/persist`, which all ask it |
| `run-finished.ts` | a scheduled run with an armed timer is not finished; disarming decides again |
| `useAttentionInfo.ts:computeAttentionReason` | no "Waiting for your input", at the point where background work returns. A question, a broken workspace and a permission prompt still show |
| Idle reclaim, `agentBusy` | **no change**: the container may be stopped while the timer waits, because the timer is not in it |
| `shipit session wait` | no change: it answers for the turn, and the turn has ended |

Merge watches do not change these: such a session does wait for the user, who merges.

## The harnesses' own timers (open question 2; recommended: switch them off)

Off means that every timer is one the user can see and disarm. For Claude that is
`CronCreate` and `ScheduleWakeup` in the `deny` list of
`docker/agent-hooks/managed-settings.json`. Its `/loop` command stops working with them.
`Monitor` stays: it watches a process and is background work, which ShipIt shows. Grok has
`scheduler_create` and Antigravity `schedule`; the implementation checks what each can
switch off, and says which cannot.

## Agent guidance

`/shipit-docs/timers.md`, one line in the system prompt, and the pages that today say a
timer does not survive (`environment.md`, the wiki). The rule it states: **wait for the
event when there is one** (a background command's end, `notify-on-merge`, a consult) and use
a timer when there is none, or as a fallback. Each wake reads the whole conversation again,
so a short polling loop is the expensive way.

## Risk that stays

An agent can set a new timer in every wake and so run for ever, away from the user, on the
user's quota. A schedule needs a confirmation for that; a timer does not. The box, the card
and the "not done" state make it visible, and a stop is one click. Nothing else limits it.

## Order of work

1. Move the wake engine out of `merge-watch.ts`. No change in behaviour.
2. `armed-items`, the box and Disarm, for the watches and the armed merge.
3. Timers: table, runner, command, card, "done" and attention, the harness timers, docs.

## Key files

- `orchestrator/wake-delivery.ts` (new), `orchestrator/merge-watch.ts`
- `orchestrator/session-timer-store.ts`, `orchestrator/timer-runner.ts` (new)
- `orchestrator/services/session-timers.ts`, `orchestrator/services/armed-items.ts` (new)
- `orchestrator/bootstrap-managers.ts`: `rebindDelivery` asks the timer runner too
- `session/agent-shim/shipit-timer.ts` (new), `session/agent-ops-routes.ts`
- `client/components/SubagentLines.tsx`, `client/components/TimerCard.tsx` (new)
- `shared/session-resolution.ts`, `client/hooks/useAttentionInfo.ts`, `orchestrator/run-finished.ts`

## Rejected

- **One table for everything armed.** Each source has rules of its own that a shared row
  would have to carry (the pull requests a parent was told about, the commit a merge is
  bound to). Reading them together costs one function.
- **A confirmation card for each timer.** The user described the timer card as one like the
  merge watch's, which arms at once.
- **Repeating timers.** Work on a rhythm is a schedule, which the user confirms.
