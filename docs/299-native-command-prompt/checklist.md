# Checklist — a command invocation reaches the harness alone

- [x] Measure the skill and local-command cases on the pinned Claude Code binary (req 6), again on 2026-12-15
- [x] `isCommandInvocation` in `shared/command-invocation.ts`, with its unit tests
- [x] Interactive turn: widen the predicate, drop `ridesTurnGoalCommand` and `opts.verbatim`
- [x] Dispatched turn: same decision, with the origin-wrapper exclusion, covering the card, inbox, status, one-shot and scheduled-run additions
- [x] Steering: a command invocation waits for a turn of its own
- [x] Attachment refusal generalized to every command invocation, at the entry point
- [x] Delete `assembleAgentPrompt`'s slash branch and the tests that pinned it
- [x] Session worker: the Node runtime notice waits for a turn that is not a command
- [x] Integration coverage: a pending notice, a role brief, attachments and live steering, on a non-goal command
- [x] `npm run typecheck`, `npm run lint:dev`, affected tests
- [x] Independent review, then one PR closing planning#530
