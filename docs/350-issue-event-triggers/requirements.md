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
the first version by the user's answers of 2026-12-22; 9 to 28 come from those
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

22. A session that the user starts from an issue is assigned to that issue.
23. An agent can assign its own session to an issue. The user sees this in the
    chat and can undo it there.
24. When an issue already has an assigned session, the assignment moves only on
    the user's word: the user starts a session from the issue, or tells an agent
    to take it over. Otherwise the agent is refused and told which session has
    the issue.
25. An agent can release its own session from an issue.
26. Archiving a session releases its issues. A merged pull request does not.
27. The Issues tab shows the session assigned to an issue, and the user can remove
    the assignment there.
28. ShipIt checks every 5 minutes unless the user sets another interval. The
    setting takes 1 to 60 minutes and applies to all rules.

## The rest of the request

Left out of the first version, and asked for by the user on 2026-12-22 after it
was merged. The wording is that of nikzlabs/shipit#3458.

29. A rule can also react to a status change or a label change on an issue.
30. A rule can have filters, for example a label or a status.
31. Instead of waking a session, a rule can start a new one with a given prompt
    and the reference of the issue.

## Open questions

Each has the agent's recommendation. None of it is decided.

- **An issue that already has a session.** What does a rule that starts sessions
  do then? Recommended: it wakes that session with what happened, and starts a
  new one only for an issue with none, because an issue has at most one session
  (req 11). The alternative is a new session every time, which takes the issue
  over from the old one.
- **How many rules a repository has.** It has one today. Recommended: several,
  each with its own event, filters and prompt, for example "label `agent` added:
  start a session" beside "comment: wake the session".
- **How many sessions a rule may start.** One edit in the tracker can label forty
  issues. Recommended: at most three sessions of a rule work at the same time,
  the others wait their turn, and the number can be changed on the rule.
- **Smaller defaults.** Recommended:
  1. The accounts on the rule are also the ones whose status and label changes
     count. A change by a tracker's own automation does nothing.
  2. What an agent or ShipIt changes does not count, and neither does an issue
     that a merged pull request closes. ShipIt cannot recognise a change by an
     agent of another ShipIt installation, so that counts as a person's.
  3. A label event names the label, and whether it is added or removed. A status
     event names the new status. GitHub issues have only two: open and closed.
  4. An issue that is created with that label or in that status counts too.
  5. Filters are checked when ShipIt acts. An issue passes when it has one of the
     rule's labels, if it names any, and one of its statuses, if it names any.
  6. The quiet minute (req 8) covers all events. A label or status that was changed
     back before the minute is over does nothing.
  7. The new session gets the rule's prompt, the reference of the issue and what
     happened. Text from the tracker reaches it as data. It is assigned to the issue.
  8. It starts in the rule's repository with the model, role and permission mode on
     the card the user confirms. As for a schedule, the card fills in the model of
     the session that proposes the rule, unless a role or another model is named.
  9. It is in the normal session list and shows which rule started it.
  10. When it cannot start, the rule shows the reason and is marked as needing the
      user, and ShipIt tries again.
  11. A comment can start a session too, if the rule says so. This narrows req 13
      to rules that only wake. A rule confirmed before this version still only
      wakes.
  12. When several rules match one issue, one session results: the oldest rule
      starts it, and the others count as events for that session.
  13. When a session of another repository has the issue, the rule leaves both
      alone and its record says so (req 24).
  14. The start sets the issue's status to started, as **Start session** does, but
      never reopens a closed issue.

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
  the details. The user answered them on the same day, below.
- 2026-12-22: *How is a session assigned to an issue it was not started from?*
  The user chose "Agent attaches, you see it", offered as a command the agent runs
  for its own session, with a card with Undo in the chat. Carried by req 23.
- 2026-12-22: *What happens when the issue already has an assigned session?* The
  user chose "Moves on your word". Carried by req 24. The option said that a
  coordinator "must release an issue before a session it started can take it";
  req 25 carries that.
- 2026-12-22: *Are the smaller assignment defaults right?* The user chose "Accept
  all". Carried by reqs 22 and 26 to 28.
- 2026-12-22: *Is the rest of the request wanted?* After the first version, the
  user accepted the offer to continue with it "after the current PR is merged".
  Carried by reqs 29 to 31.
