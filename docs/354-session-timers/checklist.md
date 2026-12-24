# Checklist

- [ ] Open questions in `requirements.md` answered by the user
- [ ] `armed-items` service, feed, WS message and history field
- [ ] Disarm route; `arm_id` on merge requests; terminal `cancelled` state for a child's watch
- [ ] Disarm notice with a receipt, stored with the disarm
- [ ] Armed lines, detail dialog and Disarm in `SubagentLines`
- [ ] Self-watch card button says Disarm
- [ ] `session_timers` table and store, rows deleted on archive
- [ ] `TimerRunner`: pass, idle trigger, start or refuse, growing pause
- [ ] Timer notice in both prompt builders: which prompts carry it, the stricter receipt, Stop, late and repeat text
- [ ] `shipit timer set|list|cancel`, and the browser's time zone
- [ ] `TimerCard` with its ends, persisted, session-scoped
- [ ] `timerDueAt` in done, finished and attention, with `session_list` on change
- [ ] Harness timers switched off, or listed as not possible
- [ ] `timers.md`, `environment.md`, wiki, system prompt
- [ ] Tests: disarm during a container boot, a question, a running turn and a compaction before the turn; one of two due timers disarmed; a quota refusal that settles as completed; Stop during the wake turn; a restart during it; a live background job
- [ ] Tests: a child's pull request that ended between disarm and the next arm is not told
- [ ] Checked in the dogfood instance: a timer that fires, one that is disarmed, one that is due after a restart
