---
issue: planning#719
title: Code Mode setting per harness — requirements
description: A ShipIt setting, one per harness that has a Code Mode, that turns the harness's Code Mode on or off.
---

# Code Mode setting per harness — requirements

"Code Mode" is a harness feature: the agent writes a short JavaScript
program that calls its tools (MCP tools above all), instead of calling each
tool directly. It saves model round-trips and tokens, but the transcript shows
one code card instead of one card per tool call.

Sources: the user's words of 2026-11-10, passed on by the parent session
"OpenCode 2: Claude sign-in, steering, tool-card images".

## Requirements

1. **Efficiency over chat cards.** Whether Code Mode is on is decided by how
   efficiently the agent works, not by how many tool cards the chat shows.
   Hiding tool calls inside one code card is not a reason to turn it off.
2. **A setting per harness.** The Settings dialog has a control that turns
   Code Mode on or off, one per harness that has a Code Mode that can run in
   ShipIt. A harness without one gets no control.
3. **A useful card.** When Code Mode runs, its tool card shows the code it
   ran, its result, and any images the tools inside it returned.
4. **Defaults.** Code Mode is on by default for OpenCode 2, and off by
   default for Claude Code, Codex and OpenCode 1.
5. **OpenCode 1 has a control too.** Its default leaves OpenCode 1's
   behaviour unchanged.
6. **Next turn.** A change applies from the next turn of every session,
   including sessions already running. Claude Code is the exception (req 7).
7. **Claude Code: fixed per conversation.** A Claude Code conversation keeps the
   value that the setting had when the conversation started. A change applies to
   conversations that start after it.
8. **Claude Code: `/goal` works** in a Code Mode conversation, also when no agent
   process is running.
9. **Claude Code: a conversation that cannot continue is kept.** When Claude Code
   refuses to continue a Code Mode conversation (for example on another model or
   service), ShipIt keeps the conversation, says why, and names the ways on:
   choose a model and service that work, or fork the session.
10. **Claude Code: a question or a plan still waits for the user.** Code that asks
    the user a question or hands in a plan does not go on before the user answers.

## Requirement provenance

Reqs 7 and 8 are option A, which the user chose (below). Reqs 9 and 10 were derived
first and confirmed by the user afterwards (below). Req 9: the option left the rule
open and gave "start a new conversation" as an example, but
docs/007-threads-checkpoints reqs 1 and 2 allow that only for a fork. Req 10: without
it, Code Mode breaks plan mode and questions as they work today.

## Open questions

None.

## Resolved questions

- **2026-11-10 — ShipIt turned OpenCode 2's Code Mode off because it "would
  hide edits from the transcript". Is that the right reason?** The user: "well
  I didn't approve this reason. We need to aim for better agent efficiency,
  not for chat messages." (req 1)
- **2026-11-10 — Only turn Code Mode on for OpenCode 2, or make it a
  setting?** The user: "ideally I want a setting in the UI to enable/disable
  code mode, per harness" (req 2).
- **2026-11-10 — What is OpenCode 2's default?** The user: on (req 4).
- **2026-11-10 — What is Codex's default, given that upstream marks its Code
  Mode "under development"?** The user: off (req 4).
- **2026-11-10 — Does OpenCode 1, whose Code Mode is an experimental flag,
  get a control?** The user: yes, default off (reqs 4, 5).
- **2026-11-10 — Does a change apply from the next turn, or only to new
  sessions?** The user: from the next turn (req 6).
- **2026-12-01 — Claude Code's Code Mode now runs headless. Should ShipIt get a
  setting for it?** The options: (A) add it, default off, fixed per session when its
  conversation starts, with a change to req 6 for Claude, a `/goal` fix and a rule for
  model or service changes; (B) correct the docs only; (C) wait until it is no longer
  experimental. The user: "a" (reqs 4, 6, 7, 8). The limits listed with the question
  included that Claude Code's stream does not carry the code, so each tool the code
  calls is its own card, as with Codex (req 3).
- **2026-12-02 — Reqs 9 and 10 were derived, not asked. Do they hold?** The options:
  for req 9, keep the conversation with a card that says why and offers a fork, or block
  the model change in the picker; for req 10, hold a question or plan inside code until
  the user answers, or let the code go on. The user: "both 9 and 10 requirements are
  good" (reqs 9, 10).
