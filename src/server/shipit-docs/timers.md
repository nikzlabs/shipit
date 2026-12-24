# Timers

A timer wakes **this session** at a time, or after a while. Set one when you have
to come back to something later and nothing else will tell you.

```sh
shipit timer set --in 45m --note-file - <<'EOF'
Check the staging deploy. If it is healthy, run the smoke tests and post the
result. If it still rolls out, set a new timer for 15 minutes.
EOF
```

Then end your turn. When the timer is due, ShipIt tells you, and you read the note:

```sh
shipit timer read
```

## Wait for the event when there is one

A timer is for a wait that has no event, or a fallback for an event that may
never come ("wake me in 30 minutes if the build has not come back"). Otherwise:

| You wait for | Use |
|---|---|
| A command that you started | Your harness's notice when it ends, or its process ID ([environment.md](environment.md) → *Waiting for work you started*) |
| A pull request to merge | `shipit session notify-on-merge` ([sessions.md](sessions.md)) |
| A child session, a consult | `shipit session wait`, `shipit agent result <RUN-ID> --wait` |
| Work on a rhythm, or in a new session | A schedule, which the user confirms ([schedules.md](schedules.md)) |

**Do not poll in short steps.** Each wake sends the whole conversation to the
model again, on the user's quota.

## Prefer it to your harness's own timer

Claude's `CronCreate` and `ScheduleWakeup`, Grok's `scheduler_create` and
Antigravity's `schedule` end with the agent process, and ShipIt can neither show
nor disarm them. `shipit timer` survives a stopped container and a restart of
ShipIt, and the user sees it. A command of the harness that brings its own timer,
such as Claude's `/loop`, keeps using that one.

## The commands

| Command | What it does |
|---|---|
| `shipit timer set --in DURATION --note-file FILE\|-` | Days, hours and minutes: `45m`, `2h`, `1d12h`. |
| `shipit timer set --at "YYYY-MM-DD HH:MM" [--time-zone ZONE] --note-file FILE\|-` | Without a zone, the time is in **the user's** time zone, not the container's; the reply names the zone it used. A time with an offset works too: `2026-12-25T09:00+01:00`. When ShipIt does not know the user's zone, the command says so: name one. A time in the past is refused. |
| `shipit timer read [--all]` | Prints the note of every timer that is due, and ends those timers. `--all` prints the notes that were read already, and changes nothing: use it when you lost the output. |
| `shipit timer list` | The timers that are still armed, with their ids. |
| `shipit timer cancel <id>` | Ends one that you do not need any more, such as a fallback whose event came. |

Each takes `--json`. You need no confirmation from the user.

**The note is required, and it is all that you get.** The conversation can be
compacted before the timer fires. Write what to do, what to check first, and what
to do when it is not ready. `--note "TEXT"` works for a short one, but the shell
evaluates backticks and `$(...)` inside double quotes.

A timer fires **once**. To repeat, set a new one when you are woken. A session can
have several.

## When it is due

- **A turn runs**: a line goes into that turn, when your harness can take one and
  the `advanced.liveSteering` setting is on. Otherwise it comes right after the turn.
- **The session is idle**: ShipIt starts a turn with that line, and a container if
  there is none. Timers that are due together start one turn.
- **A question waits for the user**: the timer waits too, and so does its note:
  `read` says so. The user's reply releases both. The same holds in a scheduled run that
  the user stopped, until they write in it.
- **ShipIt was down**: the timer fires late. From two minutes on, `read` says how late.

A timer fires at its time, at most 30 seconds late. **A timer stays due until you read
its note**, so read it also when you are busy; until then ShipIt starts turns for
it again, at growing intervals of up to an hour. When no account has quota left, it waits
for the reset that the provider names.

"Nothing is due" means that the note was read already or that the user disarmed the
timer. Then there is nothing to do.

## What the user sees

Each timer is a card in the chat and a line in the box above the message input, with
**Disarm**. The box also lists your other armed things: `notify-on-merge` watches and
`gh pr merge --auto` (not in a sandbox session: GitHub holds that one, and ShipIt cannot
list it). **When the user disarms something, no turn starts**: the next
ordinary prompt that ShipIt sends you says what is gone (not a compaction or a command of
your harness). Do not wait for it, and plan without it.

A session with an armed timer stays in the user's active list. Archiving the session
disarms its timers; Stop does not.
