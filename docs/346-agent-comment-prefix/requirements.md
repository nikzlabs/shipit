---
issue: nikzlabs/shipit#3459
title: Prefix on agent comments
description: Comments that agents write on issues and pull requests start with a text prefix, so nobody takes them for a person's own words.
---

# 346 — Prefix on agent comments

Source: the user's issue nikzlabs/shipit#3459, and the user's answers of 2026-12-22 in the
session that triaged it.

The problem: an agent's comment on an issue looks the same as a comment that the person typed,
because both carry that person's name. A program or another agent that looks for the person's
answer can read an agent's text as their decision.

1. A comment that an agent writes on an issue through ShipIt starts with a text prefix that
   marks it as written by an agent.
2. This holds on Linear and on GitHub.
3. The prefix is a ShipIt setting. Its default is `Agent: `, with the space at the end, and
   ShipIt puts the stored text in front of the comment exactly as it was typed.
4. The author of the comment stays the person whose GitHub or Linear account ShipIt writes with.
   ShipIt does not write under a separate app or bot identity.
5. A comment that a person writes in the Issues panel gets no prefix.
6. The comments that ShipIt posts on an issue when a pull request merges get the prefix too.
7. A comment that an agent posts on a pull request with `gh pr comment` starts with the same
   prefix, from the same setting.
8. A comment that a person writes in the pull request panel gets no prefix.

## Open questions

## Resolved questions

- 2026-12-22 — Should agents write to Linear under an identity of their own, as the issue asked?
  No: "this wouldn't work as each person have their own shipit, and I want to know what person
  added a comment". (req 1, 4)
- 2026-12-22 — Linear only, or GitHub too? "both". (req 2)
- 2026-12-22 — What is the prefix? "let's make this comment prefix changeable in settings
  verbatim, with "Agent: " as the default." (req 3)
- 2026-12-22 — The user was told that the comments ShipIt posts on a merge get the prefix too,
  and did not object. (req 6)
- 2026-12-22 — The issue also asked to mark status, label and assignee changes and to link the
  session. The user was told that those have no comment text and stay unmarked, and still chose
  the prefix. They are not part of this feature.
- 2026-12-22 — Should comments that agents post with `gh pr comment` start with the prefix too?
  The agent offered this, with the person's own comments in the pull request panel left unmarked,
  and the user approved it as a pull request of its own. (req 7, 8)
