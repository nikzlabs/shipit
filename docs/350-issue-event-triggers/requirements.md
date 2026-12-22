---
issue: nikzlabs/shipit#3458
title: Issue event triggers
description: Rules, confirmed by the user, that wake the session assigned to an issue, or start one, when a listed person comments on it or changes its label or status.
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
5. The action of a rule is to wake the session that is assigned to the issue, or
   to start one (req 31).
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
13. When an issue has no assigned session, a comment on it starts nothing, unless
    the rule starts sessions (req 45). The rule's record shows the comment.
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
32. A rule that starts sessions wakes the session assigned to the issue, if there
    is one, and tells it what happened. It starts a new session only for an issue
    that has none.
33. A repository can have several rules, each with its own event, filters and
    prompt.
34. At most three sessions that one rule started work at the same time; the other
    issues wait their turn. A session that waits for the user's answer does not
    count as working. The user can set another number on each rule.
35. Only status and label changes by the accounts on the rule count (req 4). A
    change by a tracker's own automation does nothing.
36. A status or label change by an agent or by ShipIt does not trigger a rule, and
    neither does the closing of an issue by a merged pull request. A change by an
    agent of another ShipIt installation cannot be recognised and counts as a
    person's.
37. A label event names the label, and whether it is added or removed. A status
    event names the new status. GitHub issues have only two: open and closed.
38. An issue that is created with that label or in that status counts too.
39. Filters are checked when ShipIt acts. An issue passes when it has one of the
    rule's labels, if the rule names any, and one of its statuses, if it names any.
40. The quiet minute (req 8) covers all events. A label or status that was changed
    back before the minute is over does nothing.
41. A new session gets the rule's prompt, the reference of the issue and what
    happened. Text from the tracker reaches it as data. The session is assigned to
    the issue.
42. A new session starts in the rule's repository with the model, role and
    permission mode on the card the user confirms. The card fills in the model of
    the session that proposes the rule, unless a role or another model is named.
43. A new session is in the normal session list and shows which rule started it.
44. When a new session cannot start, the rule shows the reason and is marked as
    needing the user, and ShipIt tries again.
45. A comment can start a session too, if the rule says so. A rule that the user
    confirmed before this requirement still only wakes a session.
46. When several rules match one issue, one session results: the oldest rule
    starts it, and what the others matched goes to that session.
47. When a session of another repository has the issue, the rule leaves both alone
    and its record says so.
48. The start sets the issue's status to started, as starting a session from an
    issue does, but never reopens a closed issue.

## Open questions

- (none)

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
- 2026-12-22: *What does a rule that starts sessions do with an issue that already
  has one?* The user chose "Wake that session". Carried by req 32.
- 2026-12-22: *How many rules can a repository have?* The user chose "Several".
  Carried by req 33.
- 2026-12-22: *How many sessions started by one rule may work at the same time?*
  The user chose "3, changeable per rule". Carried by req 34.
- 2026-12-22: *Are the thirteen smaller defaults for this part right?* The user
  chose "Accept all". Carried by reqs 35 to 48.
