---
issue: nikzlabs/shipit#3459
title: Prefix on agent issue comments — plan
description: Where the prefix is added, which writes stay without it, and the short text row the setting needed.
---

# 346 — Prefix on agent issue comments: plan

Implements [requirements.md](requirements.md).

## The setting (req 3)

`integrations.agentCommentPrefix` is a `text` declaration in
`settings-catalogue/global-settings.ts`, stored in the credential store, on
Settings → Integrations under GitHub and Linear. It does not set `trim`, so spaces and line
breaks at either end are stored as typed. An empty value is stored as empty, not as "unset", so
clearing the box turns the prefix off instead of bringing the default back.

## Where the prefix is added (req 1, 2, 5, 6)

`services/issues.ts` adds it, above the tracker adapters, so both trackers behave the same. The
setting is read at each write.

| Write | Function | Prefix |
|---|---|---|
| `shipit issue comment` | `commentOnIssueForTracker` | yes |
| `shipit issue comment edit` | `editCommentForTracker` | yes |
| Resolved-by and referenced-by comments on a merge | `commentOnIssueForTracker`, from `issue-lifecycle.ts` | yes |
| The user's comment in the Issues panel | `addIssueCommentForTracker` | no |
| Undo of a comment edit | `undoIssueWrite` | no: it restores the previous text exactly |

- **An edit gets it too**, because the new text is the agent's.
- **A body that already starts with the prefix is left alone.** Agents that follow the older
  convention type `Agent: ` themselves, and an agent that edits a comment sends back text it read
  with the prefix in it.
- **The provenance card shows the text as posted**, with the prefix.
- **The retry window compares what the agent sent**, before the prefix, so a changed setting does
  not turn a retry into a second comment.

The prefix sits on the comment's first line, because it is used as typed. A comment that opens with
a heading, a list or a code fence therefore loses that formatting on its first line. The agent docs
say to open with a sentence; a prefix that ends in a line break avoids it.

`gh pr comment` is a different path and does not add the prefix.

## The short text row

This is the first generated `text` setting outside the prompt files, whose control is a large
textarea saved by the tab. `controlOf` in `declared-controls.tsx` picks by the store: the prompt
files keep that control, and other text gets `GeneratedText`, a one-line box that grows and has its
own Save. It is a `<textarea>` and not an `<input>`, because an `<input>` drops line breaks from a
value an agent proposed, and the next save would store the changed text.

## Key files

- `src/server/shared/agent-comment-prefix.ts`
- `src/server/shared/settings-catalogue/global-settings.ts`
- `src/server/orchestrator/services/issues.ts`
- `src/client/components/Settings/declared-controls.tsx`
- `src/client/stores/setting-values.ts`
