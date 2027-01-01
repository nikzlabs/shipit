---
issue: planning#734
title: Child sessions from a sandbox — design
description: The sessions grant, how a named repository becomes the child's repository, the command that lists the repositories, and what the grant opens.
---

# Child sessions from a sandbox — design

Implements [requirements.md](./requirements.md).

## The grant (reqs 1–4, 15)

`sessions` is a fifth flag of `SessionCapabilities`, off by default. `normalizeCapabilities`
reads it on both write routes, from stored rows and from stored schedules, so an older row or
schedule without the flag reads as off and needs no migration.

It applies at once because the orchestrator reads it on each spawn. Nothing in the container
depends on it, so it is not part of `capabilitiesPendingRestart`. The two write routes have no
`containerAccessible` flag, and that is what keeps a container from granting it
(docs/279-mutable-sandbox-capabilities). A schedule can ask for the grant, as for the others,
and takes effect only when the user confirms its card, which names the grant.

`sessions` does not depend on `git`: the child uses its own repository's access, and a
coordinator that needs no GitHub access of its own should not be given it.

## Naming the repository (reqs 5–7, 9–11)

The spawn route calls `resolveNamedSpawnRepo` first. Its result goes into
`spawnChildSession`'s existing `repoUrlOverride`; everything after that is the ordinary spawn
(req 12), and a child is a claimed repository session, which has no capability set (req 13).

| Parent | `repoUrl` | Answer |
|---|---|---|
| Not a sandbox | absent | as before |
| Not a sandbox, no granted sandbox above it | present, also its own repository | 400, names `propose_repo_session` |
| Repository session below a granted sandbox | present | as for a sandbox with the grant |
| Sandbox without the grant | any | 400, names the grant |
| Sandbox with the grant | absent or empty | 400, names `--repo` and `shipit session repos` |
| Sandbox with the grant | not added to ShipIt | 400, says how to get it added |
| Sandbox with the grant | added, not trusted | 403 `repository_untrusted`, before the claim |
| Sandbox with the grant | added and trusted, not ready | 400 from the claim, which checks before it creates anything |

**Sessions below the sandbox (req 17).** `isBelowGrantedSandbox` walks up the parent links at
each spawn and at each `shipit session repos`, and any granted sandbox above is enough.
It is checked again after the claim, which can take minutes: a spawn whose grant is gone by then
fails, and its new session is removed. Nothing is stored on the child, so the grant that the user takes away is gone for all of
them at once, and a session that moves in or out (docs/361-session-parent) gains or loses it
with the move. An archived sandbox lends nothing, because the user cannot change its grants.
Every other session keeps its rule: a sandbox needs a grant of its own, and an Ops session never
names a repository. A session started with `--detached` has no parent, so it has nothing above it.

An unknown repository is a 400 and not a 404: 404 means "no such parent" on this route, also in
the spawn telemetry.

**The caller's text is only compared, never used.** `RepoStore.find` looks it up among the added
repositories, and the child is created from the stored URL. So a text cannot make ShipIt clone
from another host, and the path cannot add a repository. GitHub repositories compare by `repoId`,
which joins HTTPS, SSH, `.git` and letter case, as the merge permission does; others compare
by `repositoryAddress`, which drops `.git` and keeps an SSH login and the letter case of the path,
because there these can tell two repositories apart. When two rows hold one
GitHub repository, the row that is ready and trusted wins.

Trust itself is unchanged: `RepoStore.isTrusted` answers for a canonical key, so outside GitHub two
addresses that differ only in the SSH login, or in letter case in the `git@host:path` form, share
one trust decision, here as in every other session.

The check runs before the idempotency claim, so a repeated key does not get past a revoked grant.

The rule is in the server and not in the shim: the shim cannot know the session's kind on every
harness, and the user calls the route too. A `--repo` that is not allowed is therefore refused
by the server, and the refusal shows as a card like every other refused spawn.

The proposal card (docs/303-cross-repo-session-proposal) passes its own `repoUrlOverride` to
`spawnChildSession` and does not go through this check: there the user's click is the consent.

## Finding the names (req 8)

`shipit session repos` prints one `owner/name` per line, which is what `--repo` takes. It lists
only repositories that would be accepted.

- *In the text of a refusal* was rejected: the agent would have to fail first, and a list in an
  error is not readable by a script.
- *In the prompt* was rejected: the prompt is a frozen constant for the prompt cache, and the list
  and the grant change during a session.

Without the grant, and in a repository session that has no granted sandbox above it, the command is refused, so the list of the user's
repositories does not reach a session that cannot use it. That keeps
docs/303-cross-repo-session-proposal req 7 for the sessions that it is about.

## The way back to the sandbox (req 14)

Verified in the code, nothing had to change:

- `SessionInbox` and `wakeSessionWithTurn` need the parent's row and its workspace folder.
  `restoreWorkspace` returns early for a session with no remote.
- `assertSessionCanDispatch` exempts sandboxes from the trust check.
- `MergeWatchManager` finds the pull request through the **child's** repository, and the watch and
  the inbox are rows in the database, so both outlive a restart.
- The sidebar shows a child whose parent is not in the same repository group at the top level of
  its own group.

`notify-on-merge --self` stays unavailable in a sandbox: it watches the session's own pull request.

## Security (req 16)

SECURITY-MODEL.md states the reach, which includes the agents of all sessions below the sandbox
(req 17). Two consequences are easy to miss: a child has GitHub and
network access also when the sandbox itself has neither, and a `--detached` session leaves no card
in the sandbox's chat, as from any other session.

## Key files

- `shared/types/domain-types/session.ts` — the flag; `shared/schedule-describe.ts` — its label.
- `orchestrator/services/child-sessions.ts` — `resolveNamedSpawnRepo`, `listSpawnRepos`.
- `orchestrator/repo-store.ts` — `find`, `isStartable`; `orchestrator/git-utils.ts` — `repoIdFromSpelling`.
- `orchestrator/api-routes-session-spawn.ts` — `repoUrl`, `GET /api/sessions/:sessionId/spawn-repos`.
- `session/agent-shim/shipit-session.ts` — `--repo`, `shipit session repos`.
- `client/components/SandboxCapabilityToggles.tsx`, `SandboxBanner.tsx`.
- `orchestrator/integration_tests/sandbox-child-sessions.test.ts` — the whole way, with a restart.
