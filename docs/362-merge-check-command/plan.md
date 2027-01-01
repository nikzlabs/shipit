---
issue: planning#739
title: Check command before a merge — design
description: The command comes from the base branch and runs in a separate checkout of the merge result; the answer counts for one head and one base.
---

# Check command before a merge — design

Implements [requirements.md](./requirements.md). It is one more gate in front of the merges of
`docs/287-agent-merge-per-repo`, `docs/288-agent-merge-arming` and the pull request card. What
those decide (permission, ownership, GitHub's checks, the exact commit) is unchanged and comes
first, because it is cheap.

```yaml
# shipit.yaml
merge:
  check: npm run check
```

## Which version of the command counts (req 4)

**The one in `shipit.yaml` on the base branch, at the base commit that the merge goes onto.**
ShipIt reads it from GitHub by commit hash (`MergeCheckGatekeeper.readBase`), not from the
workspace, whose refs and objects the agent can write. So:

- A branch that removes or changes the command is still checked with the old one. The change
  counts for the merges after it.
- `agent.install`, which runs before the command, comes from the same file, for the same reason:
  an install from the branch could rewrite what the command reads. A pull request that needs
  another install therefore cannot pass, and the user merges it (req 7).
- The pull request that adds the first command merges without a check.
- A file that cannot be read stops the merge: no answer from GitHub means "try again", and text
  that is not YAML, or a wrong `merge` section, or a symbolic link, counts as a failure. Otherwise a mistake on
  the base branch would turn the check off with no sign. The user's press is the way to merge
  the repair (req 7).

**What this does not stop.** `npm run check` runs a script that the branch can edit, as a
GitHub workflow does when it calls one, and the command runs in the agent's own container, as
the agent's user. A hostile agent can therefore still fake a success. The gate stops an agent
that forgets the check, misreads its result, or edits the configuration; the script's change is
visible in the pull request.

## What the command runs on (req 2, 5)

**The merge of the head into the current base, in a checkout of its own.**
`git merge-tree` and `commit-tree` make that commit (`shared/git-merge-commit.ts`); no branch
points at it. When the head already contains the base, it is the head itself. The session's
worker checks it out with `git worktree add` under the temporary directory, runs
`agent.install`, puts the committed files back as they are in the commit, runs the command, and
removes the checkout (`shared/merge-check-run.ts`). A background process that the command leaves in
its process group is ended with it; one that started a group of its own is not. One run at a time
in a clone.

Alternatives, and why not:

- *In `/workspace`.* It needs no install. But it can only test the head, so every moved base
  would need a merge commit and a push first, which starts GitHub's checks again. Files that the
  agent edits meanwhile would be tested too, and no turn could start for the whole run.
- *In a checkout with the workspace's `node_modules`.* Wrong when the base changed a lockfile,
  and links between packages of a monorepo would lead back to the workspace.

The cost is one install for each run. It uses the session's package cache.

## When an answer counts (req 5)

An answer has a key: repository, pull request, head, base, command. Each time something wants to
merge, the gate reads head and base from GitHub again; another key means a new run, and the old
one is stopped. Two things close the time between that read and the merge:

- ShipIt does one merge at a time in a repository (`exclusive`), until GitHub has accepted it, so
  the second of two reads the base that the first one made. The repository is GitHub's own id for
  it, because a renamed or transferred one is known in ShipIt by two names. Workspace, turn and
  session are read again after that wait.
- For a minute after a merge that GitHub accepted, or whose answer got lost, the base from
  before it is not accepted, because GitHub can show it for a moment longer. This holds only
  where a command is named (req 3).

**Limits.** GitHub's merge call takes the expected head but no expected base. So a merge that
somebody makes outside this gate (on github.com, or with **Merge anyway**) is not seen in the
moment before GitHub shows it. And the command protects from the moment that GitHub shows the
merge that brings it: a merge, or an auto-merge given to GitHub, in the seconds around that one
can still go out without it.

In a repository where merges are more frequent than the command is fast, a run can be made
useless again and again. This is the price of requirement 5.

Answers are in memory. After a restart of ShipIt the command runs again.

## The three that ask

`MergeCheckGatekeeper.guard` (`orchestrator/services/merge-check.ts`) merges, or answers
`running`, `failed` or `unreadable`. It is a required argument of every function that merges. The
poller starts before the gatekeeper exists, and merges nothing until it has one. One run serves all that ask about the same key. Each is
told once that it failed; who asks again after that runs the command again, so a flaky check needs
no new commit. The others still get the failure that they have not been told. A run is stopped when the request and the card that wait for it are
gone. One that `gh pr merge` asked for goes on to its end or its limit, because ShipIt cannot know
whether the agent comes back; its answer, a few kilobytes, stays in memory for that pull request.


A failure is told as soon as it is known (`takeFailure`), also when the session is busy or GitHub's
checks turned red meanwhile. Only the merge waits for those.

| Who | While it runs | When it fails |
|---|---|---|
| `gh pr merge` (`agentMergePullRequest`) | waits up to a minute, then exit 8; the same command joins the run. After a wait it reads the pull request again from the start, and does not merge when the turn has ended | exit 1 with the end of the output |
| `gh pr merge --auto` (`AgentMergeExecutor`) | the request waits. A turn can start meanwhile; the checkout is not affected | the request ends, with the output in the transcript and the agent's inbox |
| The card (`mergePullRequest`, `AutoMergeManager`) | the press becomes a merge that ShipIt manages, so it can be turned off; the card names the command | auto-merge goes off, and the card shows the output and **Merge anyway** |

**GitHub's own auto-merge is not used** where a command is named, because GitHub cannot run it:
the card's switch arms a merge managed by ShipIt (`managedReason: "merge-check"`), and
`--auto` in a sandbox is refused while checks run. An auto-merge that GitHub already held when the
command came to the base branch still merges without it; turning the switch off and on again
gives it to ShipIt.

**Merge anyway** (`despiteFailedCheck` on the browser-only `POST /api/sessions/:id/pr/merge`)
names the failure that the card shows, so a card that is out of date cannot pass over another one,
and merges only that failure's commit. It passes over the command and nothing else: GitHub's checks,
reviews and the idle session are needed as for the merge button. It does not ask about a base that moved since: the user
chose to merge without the check. No agent route takes it.

A sandbox runs the command in the clone in which `gh` was called.

## The session while it runs

`runMergeCheck` on the runner sends one held request to the worker (`POST /merge-check`); when
the caller leaves, the worker stops the command and its children. `mergeCheckRunning` stops
reclaim of the container from the preparation on. It is deliberately not part of `agentBusy`, which would hold back the
merge that waits for it. A session without a container is started for the run, and its workspace
restored. That start is the usual one, with the install of the workspace's own `shipit.yaml` in
`/workspace`; the check does not use it, but the merge waits until it has ended, as for all work in the session. Nothing runs in the session of a repository
that the user has not trusted. An archived session is not started, so its auto-merge ends with a message that says so, unless the
command had already succeeded.

The limit is 30 minutes for checkout, install and command together, and five more for all that
comes before (req 6). When GitHub cannot say what the base branch names, nothing merges: a
request ends after the same number of failures as one whose pull request cannot be read, and the
card's auto-merge stays on and says so.

## Key files

| File | What |
|---|---|
| `src/server/shared/merge-check.ts` | the `merge` section, and the types |
| `src/server/shared/merge-check-run.ts` | checkout, install, command, limit, cleanup |
| `src/server/shared/git-merge-commit.ts` | the merge result as a commit |
| `src/server/session/merge-check-routes.ts` | the worker's route |
| `src/server/orchestrator/services/merge-check.ts` | the gate |
| `src/server/orchestrator/services/github.ts`, `agent-merge-executor.ts`, `../auto-merge-manager.ts` | the three that ask |
| `src/client/components/PrStatusControls.tsx` | `MergeCheckStatus` |
