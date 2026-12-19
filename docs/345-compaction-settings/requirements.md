---
issue: planning#724
title: Compaction sizes as settings
description: The minimum context for ShipIt's own compactions, and Claude Code's auto-compact window, as ShipIt settings.
---

# 345 — Compaction sizes as settings

Source: the user's request of 2026-12-19: "Currently, we don't auto-compact below
200,000 tokens. Please make it a setting instead, with the same default value. Also
make the compaction window for Claude Code a setting. In Claude Code now, even though
the model supports 1 million, I think the default is 400,000. I want to be able to
override it in ShipIt."

1. The minimum context below which ShipIt starts no compaction by itself — after a
   merge (docs/295-compact-context-on-merge req 15), at the agent's request
   (docs/324-agent-requested-compaction req 12) and when idle
   (docs/333-idle-compaction req 6) — is a ShipIt setting. Its default is 200,000
   tokens, the value it had before.
2. The context size at which Claude Code compacts the conversation by itself is a
   ShipIt setting. When the user sets it, ShipIt's Claude Code sessions use that
   size instead of Claude Code's own default.

## Open questions

## Resolved questions
