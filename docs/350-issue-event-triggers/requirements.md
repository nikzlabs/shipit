---
issue: nikzlabs/shipit#3458
title: Issue event triggers
description: A rule per repository, confirmed by the user, that wakes the session assigned to an issue when a listed person comments on it.
---

# Issue event triggers

From the user's feature request nikzlabs/shipit#3458. The problem: "Agents ask
questions as issues and carry on with their recommendation. A person answers
later in the tracker, often away from ShipIt. Nothing happens then, until an
agent happens to look." Requirements 1 to 8 come from that request, narrowed to
the first version by the user's answers of 2026-12-22; 9 to 21 come from those
answers (see "Resolved questions").

1. The user can set up a rule for a repository that makes ShipIt react by itself
   when a comment is added to an issue.
2. A rule takes effect only after the user confirms it, the way they confirm a
   schedule.
3. A rule reacts to a new comment on an issue of a tracker that the repository
   declares, GitHub or Linear, or on one of the repository's own GitHub issues.
4. A rule lists the accounts whose comments trigger it. The list starts with the
   user's own account. Comments from any other account do nothing.
5. The action of a rule is to wake the session that is assigned to the issue.
6. The text of the comment reaches the agent as data, not as instructions.
7. Nothing that an agent or ShipIt itself writes to an issue triggers a rule. A
   comment that ShipIt cannot recognise as an agent's, for example from another
   ShipIt installation with no agent prefix, counts as a person's.
8. Several comments within a short time lead to one run: ShipIt waits until the
   issue has had no new comment for one minute, then hands over all of them
   together.
9. ShipIt learns of new comments by checking the tracker regularly. How often is
   a ShipIt setting.
10. The assignment of a session to an issue is explicit: ShipIt does not infer it
    from what the session wrote to the issue.
11. An issue has at most one assigned session.
12. A session can be assigned to several issues, for example a session that
    coordinates others.
13. When an issue has no assigned session, a comment on it starts nothing. The
    rule's record shows the comment.
14. A busy session is not interrupted: it learns of the comment during its turn
    if possible, or else after it.
15. A session that waits for the user's answer learns of the comment too, and its
    question stays open.
16. Edited comments, comments on pull requests, and comments from before the user
    confirmed the rule do not trigger it.
17. Comments made while ShipIt was down trigger the rule when it is back.
18. A comment that the user writes in ShipIt's own Issues tab counts as theirs.
19. When a session cannot be woken, ShipIt keeps the comment and tries again. When
    the tracker cannot be read, the rule shows the reason and is marked as needing
    the user.
20. The user sets up and changes a rule by asking the agent.
21. Settings lists the rules, with pause, delete and what each rule last did.

## Later versions

From the same request, not in the first version: status and label changes as
events, filters on label and status, and starting a new session with a given
prompt and the reference of the issue.

## Open questions

- **1. How is a session assigned to an issue it was not started from?** The agent
  assigns its own session and the user sees it; the agent proposes and the user
  confirms; or only the user assigns.
- **2. What happens when the issue already has a session?** It moves only on the
  user's word; the latest assignment always wins; or the first session keeps it
  until it is released.
- **3. Are these smaller defaults right?**
  - A session that the user starts from an issue is assigned to it.
  - Archiving a session releases its issues. A merged pull request does not.
  - The Issues tab shows the assigned session, and the user can remove the
    assignment there.
  - ShipIt checks every 5 minutes by default. The setting takes 1 to 60 minutes
    and applies to all rules.

## Resolved questions

- 2026-12-22: *How does ShipIt learn of a change: regular checks, webhooks, or
  both?* The user chose regular checks: "The cadence should be adjustable in
  settings." Carried by req 9.
- 2026-12-22: *What does the first version have?* The user chose "Comment wakes
  session". Carried by reqs 1, 3 and 5. The rest of the request is under "Later
  versions".
- 2026-12-22: *Whose comments count?* The user chose "Listed accounts". Carried
  by req 4.
- 2026-12-22: *Are the smaller defaults right?* The user chose "Accept all".
  Carried by reqs 3, 7, 8 and 13 to 21. One of them, that the session which last
  wrote to the issue is woken, is replaced by the next entry.
- 2026-12-22: In the same answer, the user asked how a session is assigned to an
  issue: "I want this to be more explicit for this integration, with at most 1
  session per issue. There could also be multiple issues per session, e.g. a
  coordinating session." Carried by reqs 10 to 12. Open questions 1 to 3 ask for
  the details.
