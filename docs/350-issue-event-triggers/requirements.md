---
issue: nikzlabs/shipit#3458
title: Issue event triggers
description: A rule per repository, confirmed by the user, that wakes the session working on an issue, or starts one, when something changes on the issue.
---

# Issue event triggers

From the user's feature request nikzlabs/shipit#3458. The problem: "Agents ask
questions as issues and carry on with their recommendation. A person answers
later in the tracker, often away from ShipIt. Nothing happens then, until an
agent happens to look." Requirements 1 to 8 come from that request. Open
question 2 decides how much of requirements 3 to 5 the first version has.

1. The user can set up a rule for a repository that makes ShipIt react by itself
   when something changes on an issue.
2. A rule takes effect only after the user confirms it, the way they confirm a
   schedule.
3. A rule names the event it reacts to: a new comment, a status change or a
   label change, on an issue of a tracker that the repository declares.
4. A rule can narrow the events with a filter, for example a label or a status.
   A filter on who wrote the comment is always part of what a rule offers.
5. A rule names its action: wake the session that works on the issue, or start a
   new session with a given prompt and the reference of the issue.
6. The text of the event reaches the agent as data, not as instructions.
7. An agent's own comments do not trigger the rule again.
8. Several comments within a short time lead to one run, not to one run each.

## Open questions

- **1. How does ShipIt learn of a change?** It can check the tracker every few
  minutes, which also works for a ShipIt with no public address. Or the tracker
  can call ShipIt (a webhook), which is instant but needs a public address and a
  setup step in each tracker. Or both.
- **2. What does the first version have?** Only a new comment that wakes the
  session working on the issue; that, plus a new session when the working
  session is archived; or every event, filter and action of requirements 3 to 5.
  A rule that can start a session also fixes that session's prompt, model, role
  and permissions when the user confirms it, as a schedule does.
- **3. Whose comments count?** Only the accounts listed on the rule, starting
  with the user's own; everyone with a role in the repository (on Linear,
  everyone in the workspace); or everyone who can comment.
- **4. Are these smaller defaults right?**
  - A rule works for GitHub and Linear trackers, and for the repository's own
    GitHub issues.
  - *The session that works on an issue* is one that was started from the issue,
    or that created, commented on or changed it through ShipIt. When there are
    several, the one that did so last is woken; archived sessions and scheduled
    runs that the user stopped are passed over. A session from before this
    feature counts only if it wrote to the issue, because ShipIt kept no other
    record.
  - When no session works on the issue, nothing starts, unless question 2 says
    otherwise. The rule's record shows the event.
  - ShipIt waits until an issue has had no new comment for one minute, then hands
    over all of them together.
  - A busy session is not interrupted: it learns of the comment during its turn
    if possible, or else after it. A session that waits for the user's answer is
    told too, and its question stays open.
  - Nothing that any agent or ShipIt itself writes to an issue triggers a rule:
    comments, status changes and label changes, also those after a merge. A
    comment that ShipIt cannot recognise as an agent's, for example from another
    ShipIt installation with no agent prefix, counts as a person's.
  - A comment that the user writes in ShipIt's own Issues tab counts as theirs.
  - Edited comments, comments on pull requests, and comments from before the
    user confirmed the rule do not trigger it. Comments made while ShipIt was
    down do, when it is back.
  - When a session cannot be woken, ShipIt keeps the comment and tries again.
    When the tracker cannot be read, or a new session cannot start, the rule
    shows the reason and is marked as needing the user.
  - A session that a rule starts does not change the status of the issue, so it
    does not reopen a closed one.
  - The user sets up and changes a rule by asking the agent. Settings lists the
    rules, with pause, delete and what each rule last did.

## Resolved questions

- (none)
