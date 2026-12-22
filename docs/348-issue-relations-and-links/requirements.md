---
issue: nikzlabs/shipit#3456
title: Issue relations and web links
description: The agent can set and remove "blocks", "blocked by" and "related" links between issues, and attach web links, through shipit issue.
---

# Issue relations and web links

Source: nikzlabs/shipit#3456, filed by the user.

1. The agent can mark an issue as blocking, blocked by, or related to another
   issue, both when it creates the issue and when it edits it.
2. The agent can remove each of those three relations from an issue.
3. A relation can connect issues of two different teams in the same Linear
   workspace.
4. The agent can attach a web link with a title to an issue, and remove it. A
   design document and a pull request are both examples of such a link.
5. `shipit issue view` lists an issue's relations and web links, in its text
   output and in its `--json` output.
6. Each of these writes posts the same card with Undo as every other issue write.
7. On a tracker that does not support a relation or a web link, the command fails
   with a message that says so.

8. Relations work on Linear and on GitHub. Web links work on Linear.
9. A relation connects only issues whose trackers the repository declares, plus
   the session's own repository, which needs no declaration. Naming any other
   issue fails with a message that says which declaration is missing.
10. `view` still lists a relation to an issue in an undeclared tracker, but shows
    only its key and status, not its title.
11. When a pair of issues on Linear already has a different relation, adding one
    changes nothing and fails with a message that names the existing relation. One
    command can remove the old relation and add the new one.
12. Linear's own integrations may enrich a web link that ShipIt adds, for example
    with the live status of a pull request.

## Open questions

None.

## Resolved questions

- 2026-12-22 — Asked which trackers get this now, given that GitHub's API has all
  three relations but no web links on an issue, the user chose **Linear and
  GitHub** (req 8). Linear only was rejected.
- 2026-12-22 — Asked which issues a relation may name, the user chose **declared
  trackers only** (reqs 9 and 10). Reaching every team or repository that the
  token can open was rejected. Accepted cost: one declaration for each extra team.
- 2026-12-22 — Asked what happens when a Linear pair already has a different
  relation, the user chose **refuse and explain** (req 11) over replacing it.
- 2026-12-22 — Asked how a web link on Linear behaves, the user chose to **let
  Linear enrich it** (req 12) over plain links only. Accepted consequences: Linear
  may post a comment on a linked pull request, and its automation may change the
  issue's status when that pull request merges. Undo does not reverse either.
