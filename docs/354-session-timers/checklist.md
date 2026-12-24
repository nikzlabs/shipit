# Checklist

- [x] Open questions in `requirements.md` answered by the user
- [x] `armed-items` service, feed, WS message and history field
- [x] Disarm route; `arm_id` on merge requests; terminal `cancelled` state for a child's watch
- [x] Disarm notice with a receipt, stored with the disarm
- [x] Armed lines, detail dialog and Disarm in `SubagentLines`
- [x] Self-watch card button says Disarm
- [x] `session_timers` table and store, rows deleted on archive
- [x] `TimerRunner`: pass, idle trigger, steer, start or refuse, growing pause
- [x] `shipit timer set|read [--all]|list|cancel`, and the browser's time zone
- [x] `TimerCard` with its ends, persisted, session-scoped
- [x] `timerDueAt` in done, finished and attention, with `session_list` on change
- [x] `timers.md`, `environment.md`, wiki, system prompt
- [x] Tests: due in a running turn, with and without steering; a line that the agent ignores; disarm during a container boot, a question, a running turn and a compaction before the turn; one of two due timers disarmed; quota refusal; Stop; a live background job
- [x] Tests: a child's pull request that ended between disarm and the next arm is not told
- [x] Checked in the dogfood instance: a timer that fires, one that is due in a turn, one that is disarmed, one that is due after a restart
