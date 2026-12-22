---
issue: nikzlabs/shipit#3455
title: Design docs on an issue — plan
description: How an open issue finds the design docs that point to it, and how one doc names several issues.
---

# Design docs on an issue — plan

Implements [requirements.md](requirements.md).

## Finding the docs of an issue (req 1, 3, 5)

The orchestrator finds them, in `services/issue-docs.ts`, and both issue reads carry
the result as `docs`: `GET /api/issue` (the panel) and
`GET /api/sessions/:id/issue/view` (the agent's command). One lookup serves both, so
the two lists cannot differ.

It scans the session's checkout with `listDocs`, the function behind the Docs tab,
and it scans again on each read, so there is no index that can become old. The panel
reads again when an issue is opened, when the user presses Refresh, and when the
active session changes.

**References are compared after they are resolved, not as text.** One issue has
several written forms (`planning#42`, `owner/repo#42`, a URL, a Linear key). Both the
open issue's identifier and each pointer go through `resolveIssueRef` with the
session's tracker destinations, and they match when the tracker and the issue id are
equal. The browser's own tracker list leaves out destinations without a tab, which is
one more reason to do this on the server.

**`docs` is absent when the docs could not be read**, for example while the session's
files are being restored. An empty list means that ShipIt looked and found none. The
command needs the difference: it prints `(none)` or `(could not be read)` (req 6). The
panel shows no section in both cases.

There is no case for a panel without a session. Without one no repository is in
context, so no tracker is connected and no issue can be open.

## Several issues on one doc (req 4)

`shared/doc-issue-pointers.ts` reads the `issue:` line for the server's scan and for
the header of an open doc. It takes one value, an inline list (`[a, b]`) and a block
list (`- a`). `DocEntry.issue` became `DocEntry.issues`, a list that is absent when the
doc has no pointer. The Docs list and the doc header show one chip for each issue.

It is a narrow reader and not a YAML parser, like the rest of the frontmatter code:
existing titles and descriptions hold text that strict YAML refuses. It follows YAML
for comments (a `#` after a space) and for quotes around a pointer.

The scan reads 8 KB of each file instead of 1 KB. Eight docs of this repository have a
longer frontmatter than 1 KB; their pointers were dropped, so the Docs list showed no
chip and this feature would have reported "none" for them.

## The panel (req 1, 2, 6)

`IssueDetail` shows a "Design docs" section above the description, with the title and
the path of each doc. The path is always there because the docs of one folder often
have the same title. A click opens the doc in the same viewer as a click in the Docs
tab, with the same Start Session button and sibling tabs.

An open issue stays open when the user changes to another session of the same
repository, but its docs belong to the session. `reloadForSession` in the issues store
clears them and reads them again. The docs in an answer that was asked for another
session are not used, and only the newest read of an issue may land: a late answer
can belong to an issue with the same number in another repository.

## Key files

- `src/server/orchestrator/services/issue-docs.ts`: the lookup.
- `src/server/shared/doc-issue-pointers.ts`: the reader of the `issue:` line.
- `src/server/orchestrator/api-routes-issues.ts`: `docsForIssue`, used by both reads.
- `src/server/session/agent-shim/shipit-issue.ts`: `renderDocs`.
- `src/client/stores/issues-store.ts`: `docs`, `reloadForSession`.
- `src/client/components/IssueDetail.tsx`: `IssueDocs`.
