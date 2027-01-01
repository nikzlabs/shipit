---
issue: planning#739
title: Check command before a merge — requirements
description: ShipIt runs one command that the repository names, in the session, before a merge.
---

# Check command before a merge

The user, on 2027-01-01: "We need to support running workflows within a session. Doing it
through GitHub is just a waste of time and money."

1. A repository names one check command in its configuration, such as `npm run check`.
2. When an agent merges its pull request (`gh pr merge`, also with `--auto`), ShipIt runs
   the command in that session, on the commit that would be merged. It merges only when the
   command succeeds. Otherwise it refuses, and the agent gets the end of the output.
3. Without a check command, everything stays as it is.
4. An agent cannot weaken its own check by a change to the configuration in its branch.
5. A result belongs to one commit. A new push, or a base that moved, needs a new run, so two
   pull requests that merge one after the other cannot break each other unseen.
6. The command has a time limit. A command that cannot start counts as failed.
7. A merge by the user's own press also waits for the command, and the user can merge anyway
   when it fails.

## Open questions

- None.

## Resolved questions

- 2027-01-01 — What runs a repository's checks within a session, and what happens when they
  fail? **Answer: ShipIt runs the check command before a merge.** (req 1, 2, 3)
- 2027-01-01 — Requirements 4 to 6 came with the order for the work, from the session that
  coordinates it, and not in the user's words. Which version of the configuration counts was
  left to the design, with the reasons there.
- 2027-01-01 — Does a merge by the user's own press also wait? The options were to merge at
  once as before, to wait with a way to merge anyway, or to wait with no way around it.
  **Answer: "A press waits for the command, and you can merge anyway when it fails".** The
  question covered a press that means "merge when ready" too. (req 7)
