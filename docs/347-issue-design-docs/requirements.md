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
4. An `issue:` line accepts a list of issues, because one design can serve several.
   The doc is then listed on each of them, and everywhere ShipIt shows a doc's
   issue it shows all of them.
5. The list shows the docs in the session's own files, the same docs as the Docs
   tab.
6. When no doc points to the issue, the Issues panel shows nothing about docs, and
   `shipit issue view` says that there are none.

## Open questions

None.

## Resolved questions

- 2026-12-22 — The request marks the list in `issue:` as optional. Is it part of
  this feature? Chosen: include it (req 4). The user was told the cost: the Docs
  list, the header of an open doc and the docs rules handle one issue and must
  change to handle several.
- 2026-12-22 — Which copy of the repository does the list read: the session's own
  files, or also the latest main branch? Chosen: the session's own files (req 5).
  A design merged after the session last synced shows only after the next sync.
- 2026-12-22 — What is shown when no doc points to the issue? Chosen: only the
  command says so (req 6).
