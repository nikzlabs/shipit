---
issue: nikzlabs/shipit#3458
title: Issue event triggers — plan
description: How ShipIt checks trackers for comments, labels and statuses, how a session is attached to an issue, and how a rule wakes or starts one.
---

# Issue event triggers: plan

Implements [requirements.md](requirements.md).

A check reads what is new on each tracker a rule names: comments, and label and status changes.
What a listed account did goes into the inbox of the session attached to the issue
(docs/328-session-message-inbox), and the inbox wakes the session. When the issue has no session
and the rule starts them, the session start that schedules use makes one
(docs/324-scheduled-sessions).

## Relation to the two older ideas

- **docs/156-issue-to-session (planning#45)** starts a session *from* the tracker, by a Linear
  delegation or a `/shipit` comment, through webhooks and an app per deployment. A rule here starts
  one by a check, with no app. If docs/156 is built, its new session is attached the way
  **Start session** attaches one.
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
| A rule | starts a session (`IssueRuleStarter`) | no: it starts none for an issue that has one |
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

## The rule (req 1 to 5, 20, 21, 29 to 33, 37, 42, 46)

Table `issue_rules`, several rows per repository, each with one `event`, its `filters`, and a `start`
(a session-start spec and a number) when it starts sessions. The trackers and accounts are resolved
when the rule is proposed and stored as destinations and ids. So an edit of `shipit.yaml` cannot widen
a confirmed rule, and nobody can match by taking a listed person's name: GitHub gives a renamed
account's old login to whoever asks for it, and Linear display names are not unique. Labels and
statuses are stored by name, checked against the trackers when the rule is proposed: a rule about a
label is about its name.

`shipit issue rule propose` takes YAML, as `shipit schedule propose` does, because a prompt and
session parameters do not fit in flags. It posts a card through the shared claim
(`services/card-claim.ts`). Confirm is a browser-only route. With `--id` it is a change, and is refused
as stale when that rule changed after the card was written.

Each tracker and each account in a rule has a `since`: what is older than either never triggers
(req 16). Confirm sets it for what is new, and for all of them when the event changes; Resume sets
it for all of them, so what happened during a pause does not arrive in a burst. What still waited from
a tracker that the rule stops reading is dropped.

## The check (req 8, 9, 13, 16, 17, 19, 28, 35, 38 to 40, 47)

`IssueWatcher` ticks every 30 seconds and reads a tracker when its interval has passed
(`integrations.issueCheckMinutes`). It reads a tracker once, however many rules name it, and only the
kinds that some rule waits for.

1. Read what is new since the cursor, less one minute of overlap. Comments and changes have a cursor
   each. A cursor is the tracker's own clock and is stored, so what happened while ShipIt was down is
   found (req 17). The comments' one also moves past pull request comments, which GitHub lists in the
   same answer.
2. Record each event id per rule. A second sight of a comment's id is an edit and does nothing (req 16).
   A comment that its author corrected before the first sight is new, and counts as it reads then.
   A later change of the same label or status, by whomever, drops an earlier one that still waits: a label
   that a listed person took off and a stranger put back is the stranger's.
   Only what a listed account did, and no agent, is `pending`; the rest is `ignored` and stored
   without its text.
3. When the newest pending event of an issue was a minute old at the start of a good read, act on all
   of them together, for all rules of the repository. If it is younger, the tracker is read again when
   the minute has passed, and not one whole interval later.
4. Unless it is a plain comment, read the issue. Drop an event whose label or status no longer holds
   (req 40) and one whose rule's filters the issue does not pass (req 39).
5. The issue has a session: one inbox message, and the `delivered` mark in the same transaction. After
   that the inbox owns the wake: its sweep retries a session that cannot start (req 19), and it
   already tells a busy session during its turn and a waiting one without answering its question
   (req 14, 15). It has none: see below.

**Where the changes come from.** GitHub lists a repository's issue events newest first and names the
actor. It has none for "opened", so new issues are read for a rule on `Open`. An event does not say that
a pull request closed the issue; GraphQL's `closer` does, and such a closing has no actor (req 36). In
Linear, each changed issue has a history with an actor, or a `botActor` for an automation. Linear adds
what follows shortly to an entry it already has, so an event's id names the change too. The labels and
status of a new issue (req 38) are worked out from what it has now, less what its history changed.

A session of another repository is left alone, and so is its issue (req 47): two repositories can share
one tracker, and each rule wakes only its own sessions.

**Failed reads** are repeated after 1, 2, 4 … minutes, up to the interval. After three in a row
the error shows on the rule and in "needs you"; a missing connection shows at once. An issue that has to be
read before the rule can act, and cannot be, is handled the same way on its own.

## Starting a session (req 31, 32, 34, 41 to 48)

`IssueRuleStarter` starts one with `createHeadlessSession`, seeded with the issue as **Start session**
does, so its branch and title follow the issue. The oldest rule that matched and starts sessions gives the
prompt; what the other rules caught goes into the same first message (req 46).

- **The gate.** Making a session takes a while, so the last check runs right before the first dispatch:
  the rule is as it was, and the issue still has no session. Then one transaction attaches the issue,
  stamps the session with the rule, settles the events, and stores the prompt.
- **The limit is about starts (req 34).** A comment on an issue that has a session wakes it also when the
  rule's places are taken: the requirement makes the *other issues* wait, and a person's answer should not.
- **The place.** A session counts while its agent works, by the same test that schedules use
  (`ScheduleRunner.sessionBusy`), or while its first prompt is on the way. One that waits for an answer
  does not. An issue without a place stays `pending`, and its tracker is not asked about it meanwhile. When it
  gets one, the tracker is read once more first: what happened during the wait counts too.
- **A start that fails (req 44).** The reason goes on the rule and into "needs you". Before the gate the
  events are still pending, so the start is repeated. After it, the row in `issue_rule_starts` has the
  prompt until the agent's first turn ends, and the prompt is sent again to the same session, unless the
  rule was paused or deleted. A restart finds the same row. The pause is 1, 2, 4 … minutes, up to an hour, per rule; an edit of the rule ends it.
- **The issue's status (req 48)** is set as **Start session** sets it, except on an issue that is started or done. So an open GitHub issue is
  not written to, and one that is closed at that moment is not reopened. The same function
  assigns the issue and comments on it when that setting is on (docs/349-start-session-assigns-issue). Nobody is
  there to be asked, so an issue that somebody else has stays theirs and the session starts all the same.

## What is an agent's (req 7, 36)

The author does not tell: an agent writes with the user's token. ShipIt stores the id of every
comment it posts or edits for an agent, `gh pr comment` included, or posts on a merge (`agent_issue_comments`), and checks it when a comment
is read and again when it is handed over. Comments from the Issues tab are not stored, so they
count as the user's (req 18). For a label or a status the tracker gives no id back, so ShipIt stores what it
wrote and when (`agent_issue_changes`), and the same change within a minute of that is the agent's.
Undo and giving an issue back count too: they reverse what an agent or ShipIt did. For comments, the agent comment prefix (docs/346-agent-comment-prefix) is the second sign, and the only one for a comment from another ShipIt installation.

## What the boundary must stop

- **A stranger on a public repository** steering a session: the account list stops this, checked
  against the user id the tracker returns.
- **A listed person's comment widening what the agent may do**: the text arrives in the untrusted
  envelope, with ShipIt's own words outside it (req 6). This is framing, not a barrier. A listed
  account that is taken over can put text in front of an agent, as it can by any issue comment
  that agent reads today.
- **An agent giving itself a rule**: Confirm, Pause, Resume and Delete are closed to containers. A rule
  that starts sessions gives them no more than the card showed: the repository, the prompt, the parameters.
- **A stranger's issue text steering a new session**: a listed account must have set the label or status,
  or written the comment. The first message has no tracker text outside the envelope; the issue's title
  is only in the session's name, and the agent reads the issue as data.
- **One edit in the tracker using up the machine or the quota**: the number at work at once.

## Rejected

- **Webhooks**: the user chose checks. They also need a public address.
- **GitHub's conditional requests**: they save quota on unchanged answers. At a few requests per
  tracker every few minutes there is nothing to save.
- **Rules as a kind of schedule**: only the start is the same. A schedule has no event, issue or filter.
- **Inferring the session from who wrote to the issue**: the user asked for an explicit link.

## Key files

- `orchestrator/issue-session-store.ts`, `orchestrator/issue-rule-store.ts`,
  `orchestrator/issue-rule-proposal-store.ts`
- `orchestrator/issue-watcher.ts`, `orchestrator/issue-rule-starter.ts`
- `orchestrator/services/issue-sessions.ts`, `orchestrator/services/issue-rules.ts`,
  `orchestrator/services/issue-rule-yaml.ts`, `orchestrator/services/issue-event-message.ts`
- `orchestrator/trackers/*/adapter.ts`: `listCommentsSince`, `listChangesSince`
- `orchestrator/api-routes-issue-rules.ts`
- `session/agent-shim/shipit-issue-rule.ts`
- `client/stores/issue-rule-store.ts`, `client/components/IssueRuleProposalCard.tsx`,
  `client/components/IssueRuleBanner.tsx`, `client/components/Settings/IssueRulesSettings.tsx`
