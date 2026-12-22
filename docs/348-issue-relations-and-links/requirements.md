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

## Open questions

- Which trackers get this now: Linear and GitHub, or Linear only? GitHub's REST
  API has all three relations, but no web links on an issue.
- Which issues can a relation name: only issues in a tracker that the
  repository's `shipit.yaml` declares, or any issue the credential can reach?
- Linear keeps one relation for each pair of issues, and a new one replaces the
  old one. When the pair already has a different relation, does the command
  refuse or replace?
- On Linear, is a web link always a plain link, or does Linear's own integration
  enrich it? An enriched pull request link can change the issue's status, and
  Undo cannot restore an integration's link after a removal.

## Resolved questions

None yet.
