---
issue: nikzlabs/shipit#3455
title: Design docs on an issue — requirements
description: An open issue shows the design docs that point to it, in the Issues panel and in the agent's issue command.
---

# Design docs on an issue — requirements

A design doc can name the issue it belongs to, on its `issue:` line. Today that
link works in one direction only: the doc shows the issue, but the issue does not
show the doc. A person or an agent who starts from the issue can miss the design
and make the same design again.

Source: the user's request in nikzlabs/shipit#3455.

## Requirements

1. An issue that is open in the Issues panel lists the docs of the current
   repository whose `issue:` line points to it.
2. A click on a doc in that list opens the doc.
3. `shipit issue view` prints the same list, so that agents see it too.

## Open questions

- The request marks one item as optional: an `issue:` line that accepts a list,
  because one design can serve several issues. Is it part of this feature?
- Which copy of the repository counts as "current"? The session's own checkout is
  what the Docs tab reads, but it does not hold a design that was merged after the
  session last synced, or one that exists only on another session's branch.
- What do the panel and the command show when no doc points to the issue?

## Resolved questions

None yet.
