---
issue: planning#243
title: Parent-mediated child-session reports
description: A child pushes findings only to its parent, as a persisted card plus a message in the parent's inbox.
---

# Session reports (`shipit session report`)

This design implements [the parent-mediated coordination
requirements](./requirements.md). Child sessions can report upward, but they
cannot message siblings. The parent is the single coordination hub.

## Problem

A spawned child needs to push blockers and cross-cutting findings to the session
that assigned its work. PR text and final summaries are pull surfaces: the
parent does not learn about the finding until it inspects the child.

The first report design also allowed `--to cohort`, which woke the parent and
every sibling. That formed a graph of active agents. A report could cause peer
reactions and more reports, producing a message storm despite a per-sender rate
limit. The safe topology is a tree: children report upward, and parents decide
what to send downward.

## Command model

`shipit session report` derives its only recipient from the calling session's
server-owned `parentSessionId`:

```sh
shipit session report --severity blocker --subject "Shared generator is unsafe" \
  --body-file - <<'EOF'
The shared generator deletes catalogs outside my assigned scope.
EOF
```

`--to parent` remains accepted for compatibility and is the default. The shim
rejects `--cohort`; the orchestrator independently rejects any `to` value other
than `parent`. The server check protects existing containers that still run an
older shim after an orchestrator update. There is no target session-id flag.

`shipit session whoami` shows the caller, its parent, and its children — never
its siblings (req 12). Sibling rows were first kept as read-only topology, but
`whoami --json` then exposed each sibling's model, role, PR URL, and latest
assistant message, so parallel children run as prompt or model comparisons could
read each other's results. The parent row also carries no transcript or PR
projection, since the parent's latest message can describe the experiment. A
child that needs to know which work belongs elsewhere gets that scope from its
spawn prompt.

## Delivery

Each accepted report gives the parent both notification halves:

1. A persisted `SessionReportCard` is appended to the parent's transcript and
   emitted to attached viewers. It is what the user reads.
2. A message goes to the parent's inbox (docs/328-session-message-inbox). It is
   what the parent's agent reads. The report is not a turn of its own, so a
   parent that was busy reads all the reports that arrived together.

The message carries the reporting child's id, title, severity, subject, and
body. It marks the content as peer-provided context, not a user instruction.
The report rate limit remains five accepted reports per reporter per ten
minutes.

A top-level or detached session has no parent and cannot report. An archived
parent also makes the report unavailable. The response says how the parent's
agent learns of the report (`told`); when ShipIt could not start the parent, the
report is stored all the same, and the inbox tries again.

## Direct parent-to-child messages

`shipit session message <id>` remains parent-to-direct-child only. It uses
`assertChildOfParent` and rejects unrelated or sibling ids, and refuses an
archived child (`archived` or `userArchived`). A resolved child is NOT refused
(req 1, req 5; decided 2026-12-27): the message goes to its inbox, and
`SessionInbox` starts the child through `wakeSessionWithTurn`, which boots a
container that the done-session stop shut down. `shipit session view` still
marks such a child `resolved`, as information. Before 2026-12-27 a resolved
child refused the message with `ResolvedChildMessageError`, and a
`propose_session_message` card was the parent's only way to reach it
(nikzlabs/shipit#3316); that error is gone.

`src/server/shared/session-resolution.ts` remains the sole implementation of
the resolved-session rules used by server and client consumers. It combines PR
terminal time, later `lastUsedAt` activity, pin state, visible descendants, and
runner liveness. `turn-executor.ts` advances `lastUsedAt` at dispatched-turn
start, including system continuations and abnormal exits. The report service no
longer needs this classifier because siblings are never report recipients.

## Compatibility

Historical report cards can contain `relation: "sibling"`. The persisted domain
and client renderer retain that legacy value so old transcripts continue to
load. New delivery code creates only `relation: "child"` cards in a parent
session.

## Key files

| File | Role |
|---|---|
| `src/server/orchestrator/services/session-report.ts` | Validates parent-only reports, persists the card, and stores the report in the parent's inbox |
| `src/server/session/agent-shim/shipit-session.ts` | Rejects cohort/sibling targets and formats report results |
| `src/server/session/agent-shim/shipit.ts` | CLI help and coordination guidance |
| `src/server/orchestrator/api-routes-session-spawn.ts` | Container-accessible cohort-read and parent-report routes |
| `src/server/orchestrator/services/child-sessions.ts` | Parent-to-direct-child authorization and archived-child gate |
| `src/server/shared/session-resolution.ts` | Sole client/server resolved-session classifier for grouping, `view` and the merge watch |
| `src/server/orchestrator/turn-executor.ts` | Advances activity when any user or system continuation starts |
| `src/server/orchestrator/services/session-inbox.ts` | Stores the message and tells the recipient's agent (docs/328-session-message-inbox) |
| `src/server/orchestrator/chat-history.ts` | Persisted report-card field |
| `src/server/shared/types/domain-types/session.ts` | Report card and legacy relation types |
| `src/client/components/SessionReportCard.tsx` | Inline report rendering, including legacy sibling cards; with no severity it shows a message from a parent or a proposal card (docs/328-session-message-inbox) |
| `src/server/shipit-docs/sessions.md` | Agent-facing command reference |

## Verification

- Service and integration tests prove `to: "cohort"` returns `400` and creates
  no report card, runner, queue entry, or inbox message.
- Shim tests prove `--cohort`, sibling ids, and arbitrary targets fail before a
  broker call.
- Existing tests retain parent report persistence, validation, rate limiting,
  and delivery to a resolved child (`child-sessions-message-target.test.ts`,
  `propose-session-message-deliver.test.ts`, and the stopped-container start in
  `session-inbox.test.ts`).
