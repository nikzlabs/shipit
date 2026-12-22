---
issue: planning#724
title: Compaction sizes as settings — plan
description: How the compaction minimum and Claude Code's auto-compact window became settings.
---

# 345 — Compaction sizes as settings: plan

Implements [requirements.md](requirements.md).

## The two settings

Both are `numeric` declarations in `settings-catalogue/global-settings.ts`, on
Settings → Advanced → Agent, stored in the credential store.

- `advanced.compactionMinContextTokens` (req 1): integer, at least 0, default
  `DEFAULT_COMPACTION_MIN_CONTEXT_TOKENS` (200,000, `shared/compaction-threshold.ts`).
  0 means ShipIt's own compactions have no minimum.
- `advanced.claudeAutoCompactWindow` (req 2): integer or null, at least 100,000,
  default null. Null sends nothing, so Claude Code keeps its own window. 100,000 is
  Claude Code's own floor: 2.1.339 reads a smaller `CLAUDE_CODE_AUTO_COMPACT_WINDOW`
  as 100k and prints a warning, so the setting refuses it rather than store a value
  that does not take effect.

## The minimum (req 1)

The fixed constant became the setting's default. Every place that compared against
it now reads the setting when it decides:

- `compact-before-turn.ts` (after a merge), `services/agent-compaction-request.ts`
  (the agent's request) and `services/idle-compaction.ts` each take a
  `getCompactionMinimum` dependency, wired to `CredentialStore.getCompactionMinContextTokens`.
- The browser reads the mirrored `compactionMinContextTokens` field of the settings
  store for the composer's "under the minimum" hint and for the predicted queue row
  (`contextUnderCompactionMinimum` takes the minimum as an argument).
- `shipit compact` runs in the container and cannot read the setting, so its help
  names the setting and its default, and its output prints the `minimumTokens` the
  orchestrator returns with the request.

## The Claude Code window (req 2)

Claude Code reads `CLAUDE_CODE_AUTO_COMPACT_WINDOW` (verified on 2.1.339: `/context`
shows the set window as the total). `orchestrator/claude-compact-window.ts` reads the
setting for a Claude session (`autoCompactWindowFor`), `buildAgentRunParams` puts it on
`AgentRunParams.autoCompactWindow`, and `agents/claude/process.ts` sets the variable
in both spawn modes. An unset value leaves the inherited environment alone.

A resident streaming process keeps the environment it started with, so
`withAutoCompactWindow` adds the window to the spawn identity, as Code Mode and
Claude Code memory do. A changed value retires the resident at the next turn, which
resumes the same conversation.

It covers a session's own turns. One-shot runs (`shipit agent run`, a session's
background work) do not carry it: they do not live long enough to compact.

## The size the UI measures against (req 3)

The context dial and the usage view's "Context usage" both take their total from one
`modelInfo`, which `App` reads through `useContextWindowModelInfo`. For a harness with an
auto-compact window setting it cuts the reported model window to that setting. A smaller
model window stays, because Claude Code uses the smaller of the two. With no value set the
model window stays too: it is what Claude Code 2.1.339's `/context` shows then (1M on
Opus 5.6, and 750K with the variable at 750,000).

The cut is made in the browser, over whatever window is stored, so one place covers every
source of it (turn start and turn end from the server, the model list on a history load)
and a changed setting shows at once. The harness is the open session's own; the globally
selected one can differ, because Quick Capture changes it. Which setting belongs to which
harness is in `shared/auto-compact-window.ts`, read by the browser and by
`autoCompactWindowFor`.

## Key files

- `src/server/shared/settings-catalogue/global-settings.ts`
- `src/server/shared/compaction-threshold.ts`
- `src/server/orchestrator/claude-compact-window.ts`
- `src/server/shared/auto-compact-window.ts`
- `src/client/hooks/useContextWindowModelInfo.ts`
- `src/server/session/agents/claude/process.ts`
- `src/client/components/Settings/declared-controls.tsx` — the generated number row,
  the first setting kind `number` with no component of its own. It saves on its own
  button, because a Save at the foot of the long Advanced tab would be far from it.
