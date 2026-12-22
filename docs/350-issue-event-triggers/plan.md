---
issue: nikzlabs/shipit#3458
title: Issue event triggers — plan
description: How ShipIt checks trackers for new comments, how a session is attached to an issue, and how a comment reaches that session.
---

# Issue event triggers: plan

Implements [requirements.md](requirements.md).

A check reads the new comments of each tracker a rule names. A comment by a listed account
goes into the inbox of the session attached to its issue (docs/328-session-message-inbox), and
the inbox wakes the session. Nothing here starts a turn or a container itself.

## Relation to the two older ideas

- **docs/156-issue-to-session (planning#45)** starts a session *from* the tracker, by a Linear
  delegation or a `/shipit` comment, through webhooks and an app per deployment. This feature
  starts no session. The two meet only if docs/156 is built: its new session is then attached
  the way **Start session** attaches one.
- **planning#647** starts a session from any webhook, as a second trigger on schedules. Its
  receiver could later feed the same rules, in place of the checks.

## The session attached to an issue (req 10 to 12, 22 to 27)

Table `issue_sessions`, primary key (`tracker_key`, `issue_id`), so the database allows one
session per issue. `trackerKeyOf` (`shared/tracker-id.ts`) gives one key per destination: the
bare `github` id means a different repository in each session.

The word is **attach**, because `shipit issue assign` already sets the tracker's assignee.

| Who | How | Moves it from another session |
|---|---|---|
| The user | **Start session** on an issue (`attachSeededIssue`, beside `markIssueStartedFromSeed`) | yes |
| An agent | `shipit issue attach <ref>`, or `--attach` on `issue create` | only with `--take-over`; otherwise 409 with the holder |
| An agent | `shipit issue detach <ref>`, its own session only | |
| The user | **Detach** in the issue view | |
| Archiving | `SessionManager.archive` calls the listener that releases the session's issues | |

- An agent's attach and detach post the issue-write card with Undo. Undo restores the previous
  holder, and refuses when the issue was attached again since, also to the same session.
- A read ignores an archived session's link, so a crash between the archive and the release
  leaves nothing wrong.
- ShipIt cannot tell whether the user asked for a `--take-over`; the agent docs carry that rule.
- docs/194-issue-lifecycle-workflow decided to store no session–issue link, because its two
  status changes need none. That still holds for them; they do not read this table.
- The give-back of docs/349-start-session-assigns-issue keeps its own undo record. It ends at a
  merge, and this link does not.

## The rule (req 1 to 5, 20, 21)

Table `issue_rules`, one row per repository. The trackers and accounts are resolved when the rule
is proposed and stored as destinations and ids. So an edit of `shipit.yaml` cannot widen a
confirmed rule, and nobody can match by taking a listed person's name: GitHub gives a renamed
account's old login to whoever asks for it, and Linear display names are not unique.

`shipit issue rule propose` posts a card through the shared claim (`services/card-claim.ts`).
Confirm is a browser-only route. A proposal for a repository that has a rule is a change, and is
refused as stale when the rule changed after the card was written.

Each tracker and each account in a rule has a `since`: comments older than either never trigger
(req 16). Confirm sets it for what is new, and Resume sets it for all of them, so comments made
during a pause do not arrive in a burst. What still waited from a tracker that the rule stops
reading is dropped.

## The check (req 8, 9, 13, 16, 17, 19, 28)

`IssueCommentWatcher` ticks every 30 seconds and reads a tracker when its interval has passed
(`integrations.issueCheckMinutes`). It makes one request per tracker, however many rules name it.

1. Read the comments changed since the cursor, less one minute of overlap. The cursor is the
   tracker's own clock and is stored, so what was written while ShipIt was down is found (req 17).
   It also moves past pull request comments, which GitHub lists in the same answer.
2. Record each comment id per rule. A second sight of an id is an edit and does nothing (req 16).
   A comment that its author corrected before the first sight is new, and counts as it reads then.
   Only a comment by a listed account, not written by an agent, is `pending`; the others are
   `ignored` and stored without their text.
3. When an issue's newest pending comment was a minute old at the start of the read, hand all of
   them over as one inbox message, to the session attached at that moment. If it is younger, the tracker is read again when the minute has passed, and not one
   whole interval later.
4. The message and the `delivered` mark are one transaction. After that the inbox owns the wake:
   its sweep retries a session that cannot start (req 19), and it already tells a busy session
   during its turn and a waiting one without answering its question (req 14, 15).

A session of another repository does not count: two repositories can share one tracker, and each
rule wakes only its own sessions.

**Failed reads** are repeated after 1, 2, 4 … minutes, up to the interval. After three in a row
the error shows on the rule and in "needs you"; a missing connection shows at once.

## Which comments are an agent's (req 7)

The author does not tell: an agent writes with the user's token. ShipIt stores the id of every
comment it posts or edits for an agent, `gh pr comment` included, or posts on a merge (`agent_issue_comments`), and checks it when a comment
is read and again when it is handed over. Comments from the Issues tab are not stored, so they
count as the user's (req 18). The agent comment prefix (docs/346-agent-comment-prefix) is the
second sign, and the only one for a comment from another ShipIt installation.

Status and label changes are not read at all, so none can trigger.

## What the boundary must stop

- **A stranger on a public repository** steering a session: the account list stops this, checked
  against the user id the tracker returns.
- **A listed person's comment widening what the agent may do**: the text arrives in the untrusted
  envelope, with ShipIt's own words outside it (req 6). This is framing, not a barrier. A listed
  account that is taken over can put text in front of an agent, as it can by any issue comment
  that agent reads today.
- **An agent giving itself a rule**: Confirm, Pause, Resume and Delete are closed to containers.

## Rejected

- **Webhooks**: the user chose checks. They also need a public address.
- **GitHub's conditional requests**: they save quota on unchanged answers. At one request per
  tracker every few minutes there is nothing to save.
- **Inferring the session from who wrote to the issue**: the user asked for an explicit link.

## Key files

- `orchestrator/issue-session-store.ts`, `orchestrator/issue-rule-store.ts`,
  `orchestrator/issue-rule-proposal-store.ts`
- `orchestrator/issue-comment-watcher.ts`
- `orchestrator/services/issue-sessions.ts`, `orchestrator/services/issue-rules.ts`
- `orchestrator/api-routes-issue-rules.ts`
- `session/agent-shim/shipit-issue-rule.ts`
- `client/stores/issue-rule-store.ts`, `client/components/IssueRuleProposalCard.tsx`,
  `client/components/Settings/IssueRulesSettings.tsx`
