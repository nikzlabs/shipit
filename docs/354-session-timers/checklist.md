# Checklist

- [ ] Open questions in `requirements.md` answered by the user
- [ ] Wake engine moved from `merge-watch.ts` to `wake-delivery.ts`, existing tests unchanged
- [ ] `armed-items` service, feed, WS message and history field
- [ ] Disarm route for every kind; terminal `cancelled` state for a child's watch
- [ ] Armed lines, detail dialog and Disarm in `SubagentLines`
- [ ] Self-watch card button says Disarm
- [ ] `session_timers` table and store, disarmed on archive
- [ ] `TimerRunner`: next-due timeout, pass, one turn for all due, late text
- [ ] `shipit timer set|list|cancel`, and the browser's time zone
- [ ] `TimerCard` with its ends, persisted, session-scoped
- [ ] `timerDueAt` in done, finished and attention
- [ ] Harness timers switched off, or listed as not possible
- [ ] `timers.md`, `environment.md`, wiki, system prompt
- [ ] Checked in the dogfood instance: a timer that fires, one that is disarmed, one that is due after a restart
