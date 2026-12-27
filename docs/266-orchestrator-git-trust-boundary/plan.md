---
issue: planning#384
title: Design — orchestrator-side git trust boundary
description: Five options for closing the .git route, their costs, the recommended one, and what it does not close.
---

# Design — orchestrator-side git trust boundary

Implements [requirements.md](./requirements.md). Requirements are cited as
`(req N)`.

**Status: E1 + E2 + E3 + E4 + E5-detect + E6 shipped; the per-session-uid
follow-up is planning#405 (shipped separately as docs/270).** E6 (planning#668,
2026-10-10) closes the loopback surface the earlier phases left recorded as
unaudited — see the "Loopback surface" residual in §2. All four original open
questions were answered on 2026-08-16 (`requirements.md` → Resolved questions),
and Q6 (the loopback fix) on 2026-10-10. See
[checklist.md](./checklist.md) for exactly what landed and why each remaining
piece was split out — planning#403 (E2), planning#405 (per-session uids).

**E2 is complete as of 2026-08-18 (planning#410).** "Built but not armed" was
its shape for two days: the CI-side guard on, and removing `safe.directory=*`
behind `SHIPIT_GIT_STRICT_OWNERSHIP=1`, off by default, so that arming was an
operator decision taken against a running deployment rather than something a
merge did. It soaked armed on production and both halves — the switch and the
grant — are now deleted. §2 (E2) says why it took that route.

**planning#384 is not closed by that work**, and the checklist says so in those
words. The drop removes root, the Docker socket and the credential store from
the payload's reach, it is fail-closed (E2), and a project's hooks fire again on
the auto-commit (E4) — but cross-session workspace access at the shared uid
remains for pre-existing sessions (req 13).

One correction to §5 from building it: the sequence says "convert the five raw
sites", and a count is the wrong unit. **Two shapes reach git.** The
`safeSimpleGit` shape is a choke point — deciding by *tree ownership* inside it
covers every call site including ones nobody has written yet, which is why the
implementation went there rather than threading a uid through call sites. The
raw `spawn` / `execFile` shape has no choke point at all, so each site is
converted by hand and E2's scanner is what turns an omission into a red build
instead of a silent root spawn.

An earlier version of this paragraph gave a number ("13"). Every gap found
since has been the shape that number did not count — `git-lfs.ts`'s
`git lfs pull`, `getFileBufferAtCommit`, the fork clone — so the number was not
merely stale, it pointed at the wrong set. Stated as a rule here, and enforced
mechanically by the scanner rule in planning#403.

## 1. The shape of the problem

Three files a session's workspace holds turn into execution somewhere ShipIt
trusts:

| # | File | Who executes it | Where that lands | Disposition |
|---|---|---|---|---|
| 1 | `.git/config`, `.git/info/attributes`, `.git/hooks/*` | git, run by the orchestrator process | **root in the orchestrator** — `/credentials`, `/var/run/docker.sock`, every session's `/workspace` | **this design** |
| 2 | `shipit.yaml` → `agent.install` | the session worker, `shell: true` (`install-controller.ts:532`), re-run on change by the watcher (`service-manager-setup.ts:1112-1127`) | the **session container**, at the session's own uid | out of scope — planning#400 |
| 3 | `docker-compose.yml` | the orchestrator, via the Docker socket (`service-manager.ts` — direct `docker compose` CLI invocations) | **the host**, via a `driver_opts` bind | out of scope — planning#386 |

Scope decided by the requester on 2026-08-16 (req 4, `requirements.md` → Resolved
questions, Q4): this feature is route 1 only, and each open route has an issue
rather than a mention.

Route 1 is the one whose fix is *relocation*. Route 3's fix is *validation*: the
product deliberately executes a project's compose file, so the answer is to
check what it declares, not to stop running it. Route 2 is the smallest — the
writer and the executor are the same uid for the npm case, so it is an
escalation only for a **plugin** container writing `shipit.yaml` to get code run
in the *agent's* container. Real, lesser, separately owned.

### Why route 1 cannot be fixed by naming keys (req 3)

Reproduced here, against git 2.39.5, with PR #2301's guard in force:

```
git -c core.hooksPath=/dev/null add -A     # ran filter.pwn.clean  → uid printed
git -c core.hooksPath=/dev/null status     # ran core.fsmonitor    → uid printed
git -c core.hooksPath=/dev/null st         # ran alias.st (!sh -c) → uid printed
```

`filter.<name>` is arbitrarily named, so the set is not enumerable; and several
of these keys are load-bearing (git-lfs *is* a `filter`), so they cannot be
blanket-disabled. `core.fsmonitor` firing on a plain `status` matters
specifically: `GitManager.autoCommit` calls `this.git.status()` at
`src/server/shared/git.ts:282`, **before** the conflict and clean-tree refusals.
A session that commits nothing at all still executes it.

There is no `GIT_CONFIG_LOCAL=/dev/null`. Repository config is always read.

### The mitigation git already has, and that ShipIt turned off

`git-config.ts:60-66` sets `safe.directory=*` in the orchestrator's global
config. Its own comment states why: with `SHIPIT_SESSION_WORKER_UID` set, each
workspace is owned by uid 1000 while the orchestrator runs git as root, and
CVE-2022-24765's ownership check refuses every such operation.

That check is exactly the control this feature wants. It is enumeration-free
(req 3) and fail-closed (req 7): git refuses *before* reading the repository's
config, so a call site nobody converted throws "detected dubious ownership"
rather than silently executing. The property the design leans on is that a
**repo-local** `safe.directory` is not honoured, so the untrusted side cannot
grant itself trust — measured while building E2, and it holds.

**Correction (2026-08-16, while building E2).** Earlier revisions of this
document, `requirements.md`, and `git-config.ts`'s own comment all added "and
never from `-c`". That is **wrong** for git 2.39.5.

State the rule, not the list. Git honours `safe.directory` from its **protected
configuration** — the system and global files, the command line, **and the
config environment protocols**. So: *anything ShipIt itself puts in a git
process's argv or environment can re-grant trust; only the repository's own
config cannot.* Measured with `GIT_TEST_ASSUME_DIFFERENT_OWNER=1` — see §4.

That phrasing is deliberate, and it is requirement 3's own lesson applied to
prose rather than to code. This document has already had an enumeration
falsified **twice**: once when `-c` turned out to be honoured after being
documented as never honoured, and again when `GIT_CONFIG_PARAMETERS` turned out
to exist beside the `GIT_CONFIG_COUNT` a corrected-but-still-closed list named.
A third vector will not announce itself either, so the sentence a reader
inherits has to be the rule that covers one, not a longer list to be falsified
next.

**It is not a hole, and the next reader should not read it as one.** The
boundary rests on the repo-local half, which holds: the untrusted side owns
`.git/config` and still cannot grant itself trust. A `-c` and an environment
variable come from **ShipIt's own argv and environment**, which the repository
never supplies.

What it inverts is a *maintenance* rule. ShipIt's own code could silence the
refusal E2 arms, one `-c safe.directory=*` at a time — most plausibly by someone
debugging "git suddenly refuses this path" the fastest way rather than the right
way. That is worth a lint rather than a sentence, so
`git-hooks-guard-coverage.test.ts` now fails the build when any orchestrator-side
source outside `git-config.ts` passes the key to git or sets either
`GIT_CONFIG_*` environment protocol. **planning#409** owns that rule and any
widening of it; the version here is the narrow one E2 needed.

**Git has TWO such environment protocols, and ShipIt's existing guard covers only
one.** Measured on git 2.39.5: `GIT_CONFIG_PARAMETERS="'safe.directory=*'"`
re-grants exactly like `-c`. simple-git's `blockUnsafeOperationsPlugin` does
**not** refuse it — `vulnerabilityCheck` flags `GIT_CONFIG_COUNT` and returns
nothing for `GIT_CONFIG_PARAMETERS`, verified by calling it directly.
`RepoGit.sanitizeGitEnv` strips both, but only on its own call chains; a raw
`spawn` forwarding `process.env` does not. Found by independent review, which
also noted that the first version of the lint's pinning test asserted a line
naming `GIT_CONFIG_PARAMETERS` was *not* flagged — pinning the gap open. Both
protocols are covered now.

The `*` was the right call for the problem it solved (docs/150 §7 activation).
It is the wrong shape now.

## 2. Options

### Option A — sanitize `.git/config` before each orchestrator git op

Rewrite or strip the dangerous keys immediately before running git.

- **Cost:** none structural; no deploy change.
- **Breaks:** nothing.
- **Why rejected:** fails req 3 (`filter.<any>.clean` is not enumerable, and the
  set grows with git) and is racy by construction — the untrusted side owns
  `.git/config` and the directory it sits in, so it can rewrite between the
  sanitize and the op. A control that can be won by a loop is not a boundary.

### Option B — make the control files unwritable in place

Root-own `.git/config`, `.git/info/`, `.git/hooks/`, and set the sticky bit on
`.git` so the session uid can still create `index.lock` but cannot unlink or
rename a root-owned file.

- **Cost:** moderate; no new processes, no containers.
- **Breaks:** in-container `git config --local` (the agent does run it),
  `git lfs install`, `git worktree add`, submodule setup — all write `.git/config`
  via lock+rename. `chownWorkspaceGitToSessionWorker` must learn a carve-out.
- **Why rejected:** it is a per-path allowlist of "which files inside `.git` does
  git execute", which is req 3 again in a different costume — a new git release
  that reads an executable path from a new location under `.git` re-opens it. It
  also breaks legitimate agent behaviour to buy a partial answer.

### Option C — run orchestrator-side git in a container

Either in the session worker container over the existing worker HTTP channel, or
in a short-lived executor container spawned from the same machinery as
`plugin-cli-run.ts`.

- **Cost:** highest isolation available — a mount namespace holding only that
  session's tree, no `/credentials`, no Docker socket.
- **Breaks:** **req 6.** The post-turn commit acquires a dependency on Docker
  and on a container being up. Invariant 2 exists precisely because the commit
  must run on paths where the agent process has died; a container-death path
  now has no commit at all, and uncommitted work has no reflog entry. Latency
  across 189 call sites, many of them read-only polls, is the secondary cost.
  A per-session warm executor mitigates latency but not availability.
- **Verdict:** the right *destination* if Q2 is answered (b), not the first
  step.

### Option D — exclude `.git` from the plugin mount

- **Why rejected:** fails req 2. It closes the plugin writer and leaves the npm
  `postinstall` writer, which is the larger blast radius. Explicitly the
  re-framing the requester ruled out.

### Option E — run git as the uid that owns the tree, and re-arm git's ownership check ✅

**Recommended.** Two halves that only work together:

**E1. Orchestrator-side git on a session workspace runs as the workspace's
owning uid, never as root.** simple-git supports this natively —
`spawnOptions: { uid, gid }` (`simple-git/dist/src/lib/plugins/spawn-options-plugin`,
typed in `dist/src/lib/types/index.d.ts`), so the change lands inside
`safeSimpleGit` and the `createGitManager` factory (`app-di.ts:437`) plus the
five raw sites listed in `requirements.md`. Repo-controlled config still
executes — but at the authority of the uid that wrote it, which is no
escalation (Q2).

**E2. Narrow `safe.directory=*`.** Once root no longer runs git on
worker-owned trees, the `*` has no remaining purpose, and removing it turns
every missed call site into a loud refusal instead of a silent execution
(req 7). This is the half that makes E robust against code nobody has written
yet. It is enumeration-free (req 3): the guard is "is this tree mine", not "is
this key dangerous".

*Built 2026-08-16 (planning#403), in two pieces with different risk; completed
2026-08-18 (planning#410) with E2c below.*

**E2a — the CI-side guard, on by default.**
`git-hooks-guard-coverage.test.ts` already failed the build when a raw git
spawn omitted `gitArgsWithHooksDisabled`; it now also fails when a raw git
spawn that names a working directory omits `gitSpawnOverridesForTree`. Two
carriers count as naming one — a `cwd` option and a `-C <dir>` argument — each
read through one level of in-file `const` indirection, including an object
literal's own spreads. Anything unresolvable counts as naming one, so the
unreadable case fails closed rather than passing quietly. This is what makes the
`safeSimpleGit` choke point complete: **the choke point covers every simple-git
caller, and a raw `spawn`/`execFile` bypasses it entirely** — which is how two
live sites survived E1.

*Hardened after independent review, which found the first version fail-**open**
in its two most likely future shapes: a `-C` carried in an argv variable, and a
spread of an options object declared in another module. Both were classified as
"no working directory" while the docs claimed unreadable input failed closed —
true then only for the identifier branch. Both are now resolved and both are
verified by injecting the shape and watching the build go red. The blind spots
that remain are named in `git-tree-uid.ts` rather than implied away: the
inherited process cwd, and indirection deeper than one in-file `const`.*

*Widened again 2026-08-16 (planning#409), on the half nobody had checked: not
what the rules demand, but **which calls they are asked about**. The original
scanner matched one regex — four launcher names followed by a quoted `git`
literal — so `spawnSync("git", …)`, `execSync("git …")` and
`const GIT = "git"; spawn(GIT, …)` were silent exemptions from every rule in the
file, and `GIT_DIR` / `--git-dir` were an unrecognized working-directory
carrier. A site is now discovered by reading the launcher names each file
imported from `node:child_process` (`as` aliases and `promisify` wrappers
included) and resolving the binary through one level of in-file `const` and
through a leading path. A binary the scanner **cannot** read now fails, escaped
only by a three-entry inventory of the computed-binary calls in the tree, so a
fourth is a visible diff; and a git call in `exec`/`execSync` shell-string form
is refused outright, since a single command string has no argv for
`gitArgsWithHooksDisabled` to wrap. A `clone`/`init`/`worktree` subcommand now
counts as naming a working directory too — it names the tree it CREATES as an
ordinary argument, the raw-spawn form of the blind spot planning#410 found in
`safeSimpleGit`. The site set is unchanged by the widening — the same 29 git
spawns, none lost — and each new rule was verified by injecting the shape and
watching the build go red.*

*Independent review then found the widening itself fail-**open** in four places,
all fixed before merge and all pinned: an interpolated binary
(`` spawn(`${GIT_BIN}`, …) `` read as the readable non-git binary `""`, and
`` `/usr/bin/${tool}` `` as `bin`); a spread that is not a bare identifier
(`{ ...makeOpts(dir) }` matched nothing and was kept verbatim, hiding its `cwd`);
a shell string whose git is not the first word (`cd /srv/ws && git status`); and
a shadowed `const`, which resolved to whichever declaration came first in the
file. A fifth came from planning#410's review as a scanner-design lesson rather
than a finding about this branch — their grep required the spawn binary on the
call's own line, so every wrapped site read as "none found". The call matcher
here was never line-bound, but `resolveArgv` was: a `const args =
gitArgsWithHooksDisabled([⏎ "-C", ws, …])` resolved to the first line only and
the `-C` was invisible. The recurring shape in all five: a partial read reported
as a complete one.*

**E2b — removing the `*`, behind `SHIPIT_GIT_STRICT_OWNERSHIP=1`, off by
default.** The switch exists because of *when* the failure lands, not whether it
is correct. Arming it converts every missed site into a hard failure at once, on
the post-turn commit path, where uncommitted agent work has no reflog entry
(invariant 2) — and E1 is inert unless the process is root, so nothing outside a
production orchestrator can exercise it. A switch makes the decision an operator
one, taken against a running deployment and reversible by unsetting it, instead
of a merge that needs a revert and a redeploy to undo. Arming is not a no-op
write: the gitconfig lives in the persistent credentials volume, so it actively
`--unset-all`s the entry an earlier boot wrote. The intended end state is still
deletion — of both the switch and the write — once it has run armed in
production.

**E2c — both halves deleted (planning#410, 2026-08-18).** Production soaked
armed and the switch is gone, so fail-closed is simply how ShipIt works: no
`safe.directory` grant exists anywhere in the orchestrator, in any scope.

Two things deliberately survive the deletion, and both are load-bearing:

- **The `--unset-all`, now unconditional.** The paragraph above is the reason:
  the gitconfig is persistent state in a named volume and `initGlobalGitConfig`
  never truncates it, so every deployment that ran a pre-#410 build with a
  worker uid set has `safe.directory=*` on disk *right now*. "Stop writing it"
  would leave those fail-open forever with nothing anywhere saying so — the
  silent-degradation class, in the one place req 7 is about. So the removal is a
  repair the orchestrator performs at every boot, not a write it declines to
  make. `git-config.test.ts` pins it against an on-disk fixture rather than
  against an old build, so the test cannot drift with the code.
- **The scanner rule** (`git-hooks-guard-coverage.test.ts`), tightened. It
  outlives both halves — it is what stops a future call site re-granting the key
  one `-c safe.directory=*` at a time. Previously it let the policy owner name
  the key in any `config --global` form, which would still have admitted a
  reintroduced grant in the one file allowed to mention it. It now demands the
  `--unset-all` form there too, so "nothing grants `safe.directory`" is a rule
  with no exceptions rather than one with a trusted module.

**The residual, stated rather than hidden.** The soak did not reach two surfaces
armed: a claim on a repository with **no existing cache** (the fresh
`clone --bare` at `repo-git.ts:148,160`), and merged-session reset / rebase /
CI-fix / conflict remediation plus the release flow. Both are audited in
[arming-runbook.md](./arming-runbook.md), and both have been exposed on
production since it was armed — deleting the switch adds no exposure. What it
removes is the cheap rollback: an env line plus a redeploy becomes a revert plus
a rebuild.

**What the audit found before arming it** (2026-08-16, planning#403). Three
orchestrator-side git paths could reach a session workspace without dropping,
and all three are fixed in the same change:

| Site | Shape | What armed E2 would have done |
|---|---|---|
| `git-lfs.ts` `runGit` | raw `spawn`, `cwd` = the workspace | `repoDeclaresLfs`'s `git grep` and `materializeLfsContent`'s `git lfs pull` refuse → **LFS provisioning breaks**, and until then both ran as root in an untrusted tree |
| `git.ts` `getFileBufferAtCommit` | raw `execFile`, `cwd` = the workspace | `git show <rev>:<path>` refuses → binary file-at-commit reads break |
| `session-fork-merge.ts:54` | `safeSimpleGit()` with **no `baseDir`**, `clone --local <session workspace>` | the clone refuses on the SOURCE repo → **fork breaks** (planning#407, first bullet) |

The fork site is the one the ownership predicate structurally could not see —
there is no `baseDir` to stat — and the reason it stayed unconverted is real:
dropping alone would leave the clone unable to create its root-owned destination
under `sessionsRoot`. The fix is to create the destination first, hand it to the
worker uid, and then clone with the drop resolved from the source tree.

Everything else is either root-owned (`/opt/shipit` in `build-id.ts`,
`services/updates.ts`, `services/shipit-source.ts`; the bare caches in
`repo-git.ts`, `plugin-generations.ts`) or has no local tree at all
(`marketplace.ts` clones from a URL). Those carry the drop call anyway, where
they name a directory, so the answer comes from the filesystem rather than from
an assumption that ages.

**A second audit, before arming** (2026-08-16, planning#410). The table above was
the precondition for shipping the switch; this one is the precondition for
*arming* it, and it is exhaustive by executor rather than by call site — see
[arming-runbook.md](./arming-runbook.md) Part 1 for the full tables, the
residual blind spots, and a verdict per site. It found **one** more, and of the
shape the first audit was not looking for: not "root git on a session tree" but
its inverse — **dropped git on a tree ShipIt itself left root-owned**.

`plugin-generations.ts`'s `checkoutCommit` clones a plugin generation with a
bare `safeSimpleGit()` (root, no ownership predicate) into
`<sessionDir>/state/plugins/…`, then runs `safeSimpleGit(targetDir)` against it —
and that path is inside a session, so docs/270's resolver drops to the session's
uid on a `root:root` tree. It fails *today* (`.git/config.lock` EACCESes) and
would fail one step earlier once armed. The first audit classified this file as
"the bare cache, root-owned", which is true of its *other* tree. Fixed the way
`cloneFromCache` was, with the object-aware handback between the two calls.

**The general statement, which is the useful one.** `safeSimpleGit` resolves the
drop from `baseDir`, so the choke point is complete for the tree a call site
**reads** and blind to a tree it **creates**: a `clone` names its destination as
an *argument*, never as `baseDir`. That is the whole shape of this bug class, and
it is why the module's own comment — which claimed it "covers call sites nobody
has written yet" — is corrected in this change. Every site is therefore asked two
questions, not one: *does it drop uid*, and *what owns the tree it writes into*.
The second question was re-run over every site the first audit had cleared;
`session-fork-merge.ts` (chowns the destination to the source's identity before
cloning), `templates.ts`'s standalone-session `init` (`createSessionDirFactory`
seals and chowns the empty tree first) and `marketplace.ts` (its cache is a
sibling of `sessions/`, not under it) all answer it correctly. Nothing else was
wrong.

That shape now has a CI census rather than a periodic human audit: every
literally-bare `safeSimpleGit()` — including the `(undefined)` and `("")`
spellings review found the first version waving through — is listed with what
owns its destination (`git-hooks-guard-coverage.test.ts`), so adding one is a
decision someone writes down. It is a **tripwire for the literal shape, not a
fail-closed guarantee over the class**: `safeSimpleGit(x)` where `x` is
`undefined` at runtime reaches no regex, and the rule says so in place rather
than implying coverage it does not have. Both known instances of this bug had exactly that shape, and neither was
visible at runtime — the drop is gated on `getuid() === 0`, so the suite, the
dogfood instance and a developer's laptop pass either way. That invisibility is
why this needed a source audit rather than a failing test, and why arming needs a
production soak rather than a green local run.

One residual, not fixed: `mergeSession`'s fallback adds a *sibling session's*
workspace as a local remote and fetches from it. Git refuses a foreign source on
a local fetch (measured), so this works only while every session shares one
worker uid. Per-session uids (planning#405) must handle it; it is recorded here
rather than in that issue's absence.

**E3. The credential the unprivileged git can reach must be no broader than
what the session container already holds.** This is not optional garnish, and
the file it turns on is worse than assumed. Verified here:
`setGlobalCredentialHelper` (`git-config.ts:240-245`) writes the **raw PAT
verbatim** into the orchestrator's `GIT_CONFIG_GLOBAL` as an inline
`!f() { echo "password=<token>"; …}` helper; `git-config.ts:28` creates
`/credentials` with `mkdirSync(dir, { recursive: true })` and **no mode**
(0755 under the default umask), and `git config --global` writes `.gitconfig`
0644. So the PAT is world-readable inside the orchestrator container. Today no
non-root process runs there; E1 would create one, which is exactly the trade E3
exists to refuse. Two parts: **tighten the file** (`/credentials` to 0700,
`.gitconfig` to 0600 — worth doing on its own merits, independently of this
feature), and **do not point the unprivileged git at it**. ShipIt already has
both pieces for the second: the *sanitized* container gitconfig
(`writeContainerGitConfig`, `git-config.ts:137`) and the brokering
`shipit-git-credential` helper backed by the **repo-scoped** credential path
(`services/github.ts:233`, docs/172 Gap 2-R / planning#81). Point the
unprivileged git at those. A repo-scoped token for the session's own repo is
something the session container can already obtain, so stealing it gains
nothing — which is what makes E1 sound rather than a credential downgrade in
disguise.

**Shipped (planning#404), and the shape changed twice on contact.** Two
mechanisms this section implies were measured and rejected before the third was
built; the measurements are worth keeping because both look right on paper.

- **Pointing the dropped git at the *sanitized container* config**
  (`writeContainerGitConfig`) needs a second `GIT_CONFIG_GLOBAL`, which is only
  expressible through the child environment — the mechanism E1 already tried and
  reverted, because simple-git's `env(object)` *assigns* the executor
  environment and any caller chaining `.env()` discards it while the uid drop
  stays in force. Nothing on the command line can name a global config file.
- **Pulling the token into the shared config by reference**
  (`include.path = <root-only file>`) fails harder, and measurably: against git
  2.39.5 an unreadable `include.path` is `fatal: unable to access …` on *every*
  git command, so the dropped git would not even run `status`. Its neighbour
  behaves in the opposite direction — an unreadable `GIT_CONFIG_GLOBAL` is
  *silently ignored* — which is what makes the pair worth recording rather than
  reasoning about.

So the shipped shape splits the **secret**, not the file. `.gitconfig` stays
one file, still shared with the worker uid, and now carries no secret: the PAT
moves to a root-only `/credentials/.git-credential-github` that the global
helper `cat`s (scoped to `https://github.com` since docs/231-git-lfs-support §9).
Root reads it; the dropped git gets EACCES, the
helper prints nothing (stderr discarded, so E5-detect's classifiers see no new
noise), and git moves to the next helper — the repo-scoped one the operation
supplies for itself. That supply rides `-c` for its *shape*
(`credential.helper=` reset plus a URL-scoped replacement, which no `.env()`
can remove) and the process environment for its *secret*, on a simple-git
instance created and consumed inside one function so no caller exists to chain
`.env()` onto it. Neither half is sufficient alone, which is the whole content
of the trap E1 hit. Key files: `shared/git-remote-credential.ts`,
`GitManager.remoteGit`, `services/github.ts`'s
`resolveOrchestratorGitRemoteCredential`.

The independent review of that PR changed two more things, both worth keeping
as findings rather than as quiet edits:

- **The shared `.gitconfig` is now root-owned 0644, not worker-owned 0600.** E1
  handed it to the worker uid because it carried the inline PAT. With the secret
  gone, that ownership was the sharper half of the same problem: owning a file
  is permission to *write* it, and root-side git reads this one — so a payload
  could have written `credential.helper = !<attacker>` and had it execute **as
  root** on the next bare-cache fetch, which is requirement 1's exact worst case
  through requirement 3's exact key class. Neither that nor the `insteadOf`
  variant needs the file to be readable, so tightening the mode would not have
  helped; the writability was the whole bug.
- **A GitHub SSH-form origin follows the `insteadOf` rewrite.** `git-config.ts`
  rewrites `git@github.com:` and `ssh://git@github.com/` to HTTPS globally
  (docs/200), so git never speaks SSH for those and does ask for an HTTPS
  credential — but `getRemotes` reports the *pre-rewrite* spelling, so reading
  it literally declined a credential the operation then needed. That was a real
  availability regression against E1, and the only one the review found.

Two consequences worth stating, because they are the reason this is not a
downgrade and not an availability risk:

- **Every failure degrades to E1's behaviour, never to a failed operation.** No
  resolver, no drop, a non-HTTPS remote, a resolver that returns null or
  throws, a mint that exceeds its 5s deadline — each falls back to the git that
  would have run anyway. `getRepoScopedGitCredential` already falls back to the
  PAT when an App is not configured or a mint fails, so "the dropped git has no
  credential" is not a reachable state while the orchestrator holds a token.
- **The commit path never touches any of it.** `autoCommit` is local, so it
  acquires no network dependency (req 6). Pinned by a test that asserts the
  resolver is *not* consulted during a commit.

**E4. Let the project's hooks fire again on the session-workspace path**
(req 9, decided 2026-08-16). **Shipped 2026-09-22.** Once E1 lands, PR #2301's
`core.hooksPath` override is no longer doing security work there — it is only
suppressing a project's own `pre-commit` formatter on a commit the project would
expect it to run on. Two constraints come with it:

- **Keep the override everywhere orchestrator git still runs as root** — the
  bare cache, `/opt/shipit`, and anything E1 has not converted. There it is
  still defence in depth, and dropping it wholesale would re-open the route on
  exactly the paths that still matter.
- **A hook must not be able to lose the turn's work (req 10).** `git commit`
  exits non-zero when `pre-commit` fails, and never returns when it hangs;
  either way `autoCommit` throws and the turn's edits stay uncommitted with no
  reflog entry. So the commit needs a bounded hook attempt and a fallback:
  run it with hooks, and on a non-zero exit or a timeout, re-run without them
  and surface a persisted notice saying the hook failed and what it printed. The
  commit always lands; the user always learns the hook did not pass. Sequencing
  note — the retry must stay inside the same `postTurnStep` and before the
  drain, so invariants 1 and 3 are unaffected.

### E4 as built — which operations run hooks, and why only those

**One operation runs them: `GitManager.autoCommit`'s own `git commit`.** Nothing
else. That is requirement 9's plain words ("a project's own git hooks MUST fire
on ShipIt's auto-commit"), and the wider reading was rejected rather than taken
by default, so the reasoning is recorded here.

**This IS a narrowing of the Q1 receipt, and the requester confirmed it on
2026-09-22.** Requirement 9 says "on ShipIt's auto-commit"; the receipt in
`requirements.md` ("2026-08-16 — Q1") records the chosen option as *"run them
wherever the orchestrator's git runs, once that is no longer root"*, which is
broader. The two disagreed, and the review of this change caught the plan
claiming the wider behaviour "was not asked for" — which is wrong as stated,
because option (c)'s own wording asks for it. So it was raised as Q5 rather than
settled here, and answered: *"Autocommit only is fine for now."*

What is built implements the numbered requirement (the identifier, per
`CLAUDE.md`'s requirements discipline), because req 10's fallback exists only
for the commit and a `pre-push` or `post-checkout` hook would inherit nothing.

**Widening remains available, and this section is the analysis it should
inherit.** "For now" was a deferral, not a rejection — so anyone taking it up
starts from the question req 10 leaves open for operations with no fallback,
rather than rediscovering that the disagreement exists.

The wider reading was available and is *smaller to build*: `safeSimpleGit`
already resolves `resolveGitTreeUid(baseDir)` to decide whether to drop uid
(`git-hooks-guard.ts:19`), which is exactly the predicate "this git runs as the
session's own uid on the session's own tree" — so making the `core.hooksPath`
override conditional at that one choke point would have re-enabled hooks
everywhere in one edit, with no new call sites and no census. **The observation
in the brief is correct; the conclusion does not follow.** That choke point
serves *every* orchestrator git operation on the session tree, so taking it
would also have given the project `post-checkout` at session provisioning,
`post-merge` and `post-rewrite` on conflict remediation, and `pre-push` on the
auto-push — and, decisively, **req 10's fallback covers the commit and nothing
else**. A failing `pre-push` hook would block the auto-push with no fallback to
inherit; a hanging `post-checkout` would sit inside session creation. Cheaper to
build is not the same as smaller in effect.

So `safeSimpleGit` is **unchanged**: every simple-git call still carries
`-c core.hooksPath=/dev/null`, including the fallback commit. Only one raw spawn
omits it.

**What that cost, measured against req 9's condition** ("costing nothing beyond
removing the current hook suppression"). Removing the suppression conditionally
is not a deletion here, because the commit also needs req 10's bound — which the
design already accepts as the price. Beyond those two, E4 added: a marker
`gitArgsWithProjectHooks` (returns its argument; it exists so the call site
names its intent and the coverage scanner can census it), and one `hookFailure`
field threaded from `AutoCommitResult` to the two places that surface notices.
No new subsystem, no new runtime dependency, nothing the commit can fail on for
an environmental reason (req 6). The condition holds; E4 did not come back as a
question.

**The mechanism.** `GitManager.commitWithProjectHooks` (`shared/git.ts`):

1. Resolve the spawn's identity once — `{ cwd, ...gitSpawnOverridesForTree(dir) }`
   — and ask `projectHooksAllowed` (`git-tree-uid.ts`) whether this git will
   carry root authority: hooks run only when this process is not root, or when
   it is dropping to a **non-root** owner. Reading the overrides the spawn will
   actually use, rather than resolving ownership a second time, is what keeps
   the answer from disagreeing with the process. Root with no drop returns
   `skipped` and commits through the ordinary hooks-disabled path, which is
   constraint 1 expressed as code rather than as a rule to remember.
   *The "non-root" half was a review finding, not foresight: the first version
   accepted any defined uid, and `uid: 0` is reachable —
   `SHIPIT_SESSION_WORKER_UID=0` is accepted by `session-worker-uid.ts` and
   becomes the fallback identity for a root-owned legacy session directory, so
   a drop can arrive AT root. Pinned by a test.*
2. Spawn `git commit -m <msg>` with hooks, stdin closed (a hook that reads stdin
   gets EOF instead of waiting out the bound), bounded by
   `COMMIT_HOOK_TIMEOUT_MS` = 60s — half of `POST_TURN_HOLD_MAX_MS`, so a hook
   cannot consume the whole post-turn lease.
3. **Settle on `exit`, not `close`** (with a 150 ms grace for output git wrote
   just before exiting; `close` normally pre-empts it). This too was a review
   finding. `close` waits for git's stdout pipe, and a hook that backgrounds a
   child — `sleep 10000 & exit 1` — leaves that child holding it after git
   itself is gone. The timeout could not recover it either: `killProcessTree`
   collects no descendants once the root has exited (`kill-child.ts`), so the
   commit would have hung until the grandchild died, well past the 120s lease.
4. On timeout, tear the hook down with **`killProcessTree`**, not `child.kill()`:
   measured here, SIGTERM to `git commit` leaves the hook's own background child
   running (reparented to pid 1), which is the `CLAUDE.md` agent-CLI case
   exactly. Pinned by a test that reads the child's pid out of the hook and
   asserts it is dead.
5. **After a failure, redo the staging AND the scan against what git says
   now** (`recoverFromFailedHook`). A hook can leave the index and the working
   tree in any state, and this is the ordinary case rather than an adversarial
   one: **lint-staged**, the commonest `pre-commit` setup in a JS project,
   stashes and restores both around every run. So the recovery repeats the
   staging sequence rather than half of it:
   - HEAD moved ⇒ a `post-commit` hook failed after the commit existed; nothing
     to redo.
   - `git add -A`, **best effort**. If it throws, keep the index the hook was
     handed and commit that — losing the turn to a second `add` would be the
     exact failure req 10 names. (Reproduced by a reviewer with a hook that
     `chmod 000`s a tracked file.)
   - **Re-scan the staged diff for secrets.** The scan upstream of the commit
     ran on the paths the *turn* staged; anything the hook itself wrote has
     never been scanned, and this commit is auto-pushed. A finding returns the
     same secret-block result the ordinary path returns, with the work unstaged
     and preserved. *This was the most serious round-2 finding: the first
     version of the recovery committed and pushed hook-written content past the
     only scan.*
   - **Nothing staged ⇒ throw.** A hook that runs `git stash push -u` leaves a
     clean tree and an unmoved HEAD, and a `null` commitHash there is read as
     "nothing to commit" by `flushPendingTurnCommit` (which the merge route
     accepts) and by `ensureCheckoutDurable` (which then permits eviction —
     deleting the stash that holds the only copy). Throwing routes it to the
     existing uncommitted-turn report instead, which is what req 15 asks for.
     The thrown message carries the hook's output, redacted.
   *The first version retried blindly and read any HEAD movement as success,
   which lost the turn's work to a hook that unstaged it. Every branch above is
   pinned by a test that was watched to fail without it.*
6. The fallback commit carries the `core.hooksPath` override, which is
   **stricter than the `--no-verify` this plan originally specified**:
   `--no-verify` skips `pre-commit` and `commit-msg` but still runs
   `post-commit`, while the override runs nothing.
7. Report `hookFailure: { kind: "failed" | "timeout"; output; commit? }` — the hook's own
   output, redacted through `redactSecretsInText` and capped — which every
   caller that has a transcript renders as a **persisted** system notice via
   `emitNoticePostTurn` (persisted, not emit-only: `CLAUDE.md`, "Chat transcript
   content MUST be persisted"). No new `PersistedMessage` field and no
   migration: a system notice is already a persisted row. The notice states
   whether a commit landed rather than asserting one.

   A returned `hookFailure` has a commit behind it, with one exception: a likely
   secret in what the hook wrote. `hookFailure.commit` says which: unset is a
   commit without hooks, `hooked` is a commit that already existed when a
   `post-commit` hook was stopped, and `none` is the refusal for a secret.

   **Four callers surface it**, which is the whole set that has somewhere to
   surface to: `post-turn.ts` (the auto-commit), `turn-executor.ts` (the
   minimal-setup path), `services/github.ts` (the mid-turn flush before PR
   creation) and `api-routes-files.ts` (a manual edit in ShipIt's editor). Three
   do not and are named here rather than left silent: `templates.ts` scaffolds a
   repository that has no project hooks yet; `checkout-durability.ts` runs with
   no user attached and already refuses to evict a workspace the commit left
   dirty, which is the outcome that matters there; `sub-agent-commit.ts` reports
   through its own flush classification. *That `github.ts` and
   `api-routes-files.ts` silently dropped the field was a review finding.*

**Measured, not argued** (git 2.39.5, in this container):

| Question | Answer |
|---|---|
| Does a hook hold `.git/index.lock`? | **Yes**, for its whole run — so a retry is impossible until the hooked git is gone. |
| Does SIGTERM to `git commit` release it? | **Yes.** git's lockfile signal handler removes it, so the hookless retry can take it. |
| Does the hook's own child die with git? | **No.** It is reparented to pid 1 and keeps running — hence `killProcessTree`, and hence settling on `exit`. |
| Does a failing `post-commit` fail `git commit`? | **No.** git ignores its exit status, so ShipIt reports nothing and retries nothing. |
| Does a *hanging* `post-commit` matter? | **Yes** — it trips the timeout after the commit landed, which is what step 5's HEAD check exists for. |
| What hash does simple-git's `commit()` return? | The **full 40 characters**: it passes `-c core.abbrev=40` (`simple-git/dist/cjs/index.js:2197`). The raw spawn therefore reports `rev-parse HEAD`, not the abbreviated form an earlier draft used — and never anything parsed out of output a hook can write. |

**What E4 does NOT close, stated as a residual rather than hidden.** A hook that
**ignores SIGTERM** outlives the teardown: `killProcessTree` escalates to
SIGKILL after a five-second grace, and ShipIt does not wait for it — the
fallback commit runs while that hook may still be writing to the workspace.
Reproduced by a reviewer (`trap "" TERM; sleep 2; echo … > tracked.txt`): the
commit landed at 812 ms against a 500 ms bound, and the file changed afterwards.
This is **not a boundary E4 could hold**. Under req 11 a hook is code the
repository's author may already run at the session's uid, so it can fork a
detached writer that no wait would outlive; waiting would only convert an
uncooperative hook into a five-second tax on every timed-out commit. The turn's
work is committed either way, and the next turn commits whatever the hook did
after. Recorded here, and documented by a test that asserts the commit does not
wait.

**What E4 does not change, stated so the next reader does not rediscover it.**
A hook is repo-controlled code executing in the orchestrator container at the
session's own uid. That is permitted by req 11 — repo-controlled code may
execute at an authority its own author already holds — and it is not a new
class: a repository's `filter.<name>.clean` already executes on this same
`add`/`commit` path (see "What is already true" in `requirements.md`), with the
same inherited environment. E4 adds a far more *reachable* trigger, not a new
authority. It was held behind planning#414 (shared package-cache integrity) for
exactly that reachability, because a `pre-commit` hook runs binaries out of
`node_modules/.bin`; that closed on 2026-09-22
(`docs/276-shared-package-cache-integrity` checklist), which is why E4 is only
being built now.

**Two review rounds, and what each cost.** Round 1 found six issues (the uid-0
drop, the `close` hang, the blind retry, hook output parsed as a hash, two
callers dropping the failure, and the Q1-receipt contradiction). Round 2 was run
against the fixes and found five more, three of them created BY those fixes —
the rescan gap, the `add` that could throw, and the `null` commitHash that reads
as "nothing to commit" to the merge route and the eviction gate. That is the
pattern worth carrying forward: a fix to a commit path is itself a commit path
change, and the second round earned more than the first.

Two round-2 findings were judged and **not** built. The SIGTERM-ignoring hook is
the residual above. A hook that reverts the working tree while leaving the index
(`git show HEAD:f > f; exit 1`) loses that path's content to the re-stage — but
committing the index there would produce a commit that disagrees with the tree,
which the next turn's `add -A` would immediately revert, so it moves the loss a
turn later rather than preventing it. The working tree is what the user sees and
what the next turn acts on, and it is what E4 commits.

**Enforcement.** `git-hooks-guard-coverage.test.ts` gains a census: every use of
`gitArgsWithProjectHooks` must be listed with why hooks are safe there, what
bounds them, and what happens when one fails — and its message says plainly that
req 10's fallback covers the commit only, so a `pre-push` site inherits nothing.
A new site with neither wrapper still fails the original rule. `git-hooks-guard.test.ts`
now asserts the *narrowness* directly: `autoCommit` runs the commit hooks, and
`commitPaths`, `checkoutNewBranch`, `merge`, `rebase`, `push` and an arbitrary
`safeSimpleGit` command still run none — including when the repository's own
config names `core.hooksPath`, which is how husky installs hooks.

**Two line references in this feature's own brief had rotted**, recorded because
the requirements doc asks for exactly this kind of correction. `git-hooks-guard.ts`
is 31 lines, not 173: the argv half was split into `shared/git-hooks-args.ts`
(`HOOKS_DISABLED_PATH:5`, `gitArgsWithHooksDisabled:9`) so build tooling can
disable hooks without importing simple-git, leaving `safeSimpleGit` at
`git-hooks-guard.ts:15` and the `allowUnsafeHooksPath` note at `:24`. The
"54 call sites across 13 files" count is also stale — today it is 31 raw-argv
sites across 11 files plus 40 `safeSimpleGit` sites — and per `requirements.md`
the count should not be trusted as a closed set either way.

**`allowUnsafeHooksPath`, checked as asked.** simple-git's
`blockUnsafeOperationsPlugin` runs `vulnerabilityCheck(args, env)` from
`@simple-git/argv-parser`, which refuses to spawn when `core.hooksPath` appears
in the **written** config of argv or in the environment protocol, unless that
flag is set. It is a guard on *passing* the key, not on hooks running: with the
override absent the flag would be unnecessary, and setting it anyway would
silently permit any other route to `core.hooksPath` (a `git config
core.hooksPath` write task, a `GIT_CONFIG_KEY_n` pair). E4 leaves it exactly as
it is, because `safeSimpleGit` still passes the override on every call — the
hooked commit is a raw spawn and never reaches simple-git's guard at all.

**E5. Compose services that declare an explicit `user:` (req 12).** This is the
one place where dropping root has a cost that is not purely security, and it was
raised in review rather than found by the design.

The setup, verified at `compose-generator.ts`: an egress-**contained** service is
*required* to declare a numeric, non-root `user:` that is neither reserved UID
(`:988-1002`), and ShipIt never overrides an explicit one — `:1387` fills in
`${workerUid}:${workerUid}` only when `svc.user === undefined`, and the comment
there says so outright ("we never override a deliberate choice"). Compose
services share the workspace. So a workspace can legitimately hold files, and
directories, owned by a uid that is neither root nor the session's.

Today root-side git ignores that entirely — root overwrites, unlinks and reads
regardless of ownership. Unprivileged git will not. **How it fails was measured,
not argued** — see the split below, which corrects an earlier draft of this
section.

### The measured behaviour (git 2.39.5)

Three cases, run here against throwaway repos. The parent session measured the
first two independently and got the same result; case A is the addition.

| Case | Setup | Outcome |
|---|---|---|
| **A** — tracked content under an unreadable **dir** | `pgdata/PG_VERSION` committed, then `pgdata` unreadable | `status` exit **0**, `add -A` exit **0**, commit says *"nothing to commit, working tree clean"*, exit 1. **HEAD keeps `pgdata/PG_VERSION`** — no spurious deletion is staged. |
| **B** — a real turn plus an unreadable NEW **dir** | `tracked.txt` edited (the turn's work), `pgdata/` new and unreadable | `status` exit **0**, `add -A` exit **0**, **commit exit 0**, `1 file changed`. `pgdata/` is simply **absent from HEAD**. The only signal is `warning: could not open directory 'pgdata/': Permission denied` on stderr. |
| **C** — tracked file in a non-writable dir | `locked/` mode 555, `locked/f.txt` tracked | `checkout` → `error: unable to unlink old 'locked/f.txt': Permission denied`, exit **255**. `reset --hard` → `fatal: Could not reset index file`, exit **128**. |
| **D** — unreadable **FILE** in a readable dir | `d/f.txt` mode 000, `other.txt` also edited by the turn | `status` exit **0**, listing **both** files modified — so every `autoCommit` refusal check passes. Then `add -A` → `error: open("d/f.txt"): Permission denied` / `error: unable to index file 'd/f.txt'` / `fatal: updating files failed`, exit **128**, and **nothing is staged at all — including `other.txt`**. |

Case D is the one a reader will not predict from the other rows, so it is worth
stating twice: **one unreadable file anywhere in the tree costs the entire
turn's commit**, not just its own path. `git add -A` is all-or-nothing here.

**What happens to that failure in ShipIt — exercised, not inferred.**
`autoCommit` calls `await this.git.add("-A")` at `shared/git.ts:299` with no
`try`/`catch`. Running the real `simple-git` from this repo's `node_modules`
against a case-D tree:

- `status()` **resolves**, `isClean()` is `false`, and `.modified` lists both
  files — confirming the refusal checks upstream of the `add` all pass.
- `add("-A")` **rejects** with a `GitError` carrying the three git error lines.
  The mechanism is `errorDetectionPlugin` (`simple-git/dist/cjs/index.js:1364-1374`),
  which turns a non-zero task exit into `new GitError(void 0, stderr)`.
- **`err.exitCode` is `undefined` on that object, by construction rather than by
  accident.** `errorDetectionPlugin` *receives* `exitCode` in its context and
  then builds `new GitError(void 0, error.toString("utf-8"))` — the code is
  available to the plugin and is simply not carried onto the thrown error. So a
  detector must match on the message text; one keyed on an exit code can never
  fire, and would look correct in review.

So D throws out of `autoCommit`, lands on the `postTurnStep` path, and is logged
and continued per invariant 3. Not silent — but its outcome is **total**: the
whole turn stays uncommitted in the working tree with only a log line, which is
the worst user-visible outcome of the four.

So the failure does not split in two. It splits in **three**, and the split is
by *what the user loses*, not by how loud git is:

- **"This commit is short."** Case B — an unreadable **directory**. Exit 0
  throughout, subtree omitted, the turn commits and reports success. Silent.
- **"This commit did not happen."** Case D — an unreadable **file**. `add`
  exits 128, nothing is staged including unrelated work, and the turn's entire
  diff stays in the working tree. Not silent, but total.
- **"This operation refused."** Case C — a worktree-mutating op against a
  non-writable directory. Already loud, already non-zero, and it fails *before*
  doing half the job.

Case A bounds the first of those in the one direction that matters: git does
**not** stage a deletion for tracked content it cannot read, so this can never
destroy already-committed work. What it loses is *new or changed* content under
the unreadable directory. Bad, but recoverable by retry once the permission is
fixed, rather than a rewrite of history. The same bound applies to D — nothing
was staged, so nothing was lost from history either; the turn's work is still on
disk.

### The archetype — why this is not exotic

There are two archetypes, one per failure class, and neither is exotic.

**For case B (unreadable directory): a bind-mounted database data directory.**
PostgreSQL *requires* mode `0700` on its data dir and refuses to start
otherwise; MySQL and Redis are similar. A service declaring `user: 999` with
`./pgdata:/var/lib/postgresql/data`, in a project that forgot to gitignore
`pgdata/`, produces it exactly.

**For case D (unreadable file): a secret-like file at a restrictive mode inside
an ordinary directory.** `./certs/server.key` at `0600` owned by `user: 999`, a
generated keypair, a socket's credential file. The directory is unremarkable and
readable; one file inside it is not.

The two behave differently under the habit that usually saves people. For B,
gitignoring the directory removes the collision entirely — git never descends
into an ignored directory, so there is nothing to fail on. For D that habit does
**not** help: ignoring `certs/` only helps if the ignore actually covers the one
restrictive file, and the common pattern is to ignore a directory whose *other*
contents are committed.

So the checkable statement is narrower than "foreign-uid content", but it is two
statements rather than one: a foreign-uid unreadable **directory** that is not
gitignored, or a foreign-uid unreadable **file** that is not gitignored. The
second is the one that costs a whole turn.

### The handling: surface it, do not restore root

Three reasons, and no new question, because req 12 and `CLAUDE.md` invariant 2
between them already decide it:

1. **It is a pre-existing limit, not a new one.** The agent runs as the session's
   uid too. A compose service writing content the agent cannot read or replace
   has already broken the agent — today ShipIt's root-side git papers over that
   at commit time, which hides the breakage rather than fixing it. E1 makes
   ShipIt's git exactly as capable as the agent, which is the correct
   relationship between the two.
2. **The realistic collision surface is narrow**, per the asymmetry above:
   gitignored service output — `dist/`, `.next/`, `node_modules/.vite`, and a
   correctly-ignored `pgdata/` — is invisible to git entirely.
3. **Both alternatives are worse.** "Chown the worktree to the session uid
   before each op" overrides the deliberate `user:` req 12 protects, and needs a
   root pass over the tree on the hot path. "Keep worktree-mutating ops as root"
   is the original bug, since every git op reads `.git/config`.

So requirement 12 is satisfied by changing **nothing** about compose: the session
starts, the services run, the explicit `user:` is still honoured.

### E5-detect — required, on the git side, and it must CLASSIFY (reqs 14, 15)

**This is not optional and it is not a compose-validation warning.** Three
things follow from the measurement.

**1. Detection must match two patterns, not one.** A detector keyed only on
`could not open directory` catches case B and misses case D completely — and D
is the one where the user loses the whole turn's commit. It must also match the
`add` failure: `unable to index file` / `open(...): Permission denied`. Note
from the exercised run that `GitError.exitCode` is `undefined`, so the match is
on message text; keying on an exit code produces a check that never fires.

**2. It must classify, not merely warn.** The two cases call for different words
and different urgency, and collapsing them into one "permission problem" notice
would be a worse outcome than either:

| | Trigger | git behaviour | What the user is told |
|---|---|---|---|
| **B** | unreadable **directory** | exit 0, stderr warning, subtree omitted | *"This commit is short."* The commit landed; these paths are missing from it. |
| **D** | unreadable **file** | `add` exit 128, **nothing staged** | *"This commit did not happen."* The turn's work — all of it — is still uncommitted in the working tree. |
| **C** | non-writable dir, worktree-mutating op | exit 255 / 128 | Already loud; needs the message improved, not detection. |

B is a persisted notice on a commit that exists. D is an error about a commit
that does not, and it must name the blocking path — otherwise the user is left
with a turn that visibly did work and a branch that has none of it. Both follow
the shape of the existing secret-scan and merged-push notices, which is the
pattern to copy.

**3. Compose-time validation cannot cover either, and offering it would be the
obvious wrong answer.** The restrictive mode is set by the **running service at
runtime** — postgres chmods its own data directory at initdb, a keygen step
writes `0600` — and is declared nowhere in the compose file. A static check of
`user:` versus the worker uid would miss both archetypes while looking like it
had handled them. A compose-time hint may still be worth having, but it must
never be counted as the mitigation.

The loud half still needs its own polish: the EACCES from case C should name the
path, its owner, and the service that most likely wrote it, not a bare errno.

**Costs and breakage, stated plainly:**

- **Residual: cross-session workspace access.** A payload that executes during
  an orchestrator git op runs at uid 1000 inside the orchestrator container,
  which mounts **every** session's workspace at `/workspace`, all owned by that
  same uid. Host root, the Docker socket and the credential store are closed;
  session-to-session is not. Q3 asks whether to fix this now with per-session
  uids or file it. **This is the honest limit of the recommendation and must not
  be described as "closed".**
- **Loopback surface — audited and closed (E6, planning#668, 2026-10-10).** The
  dropped-uid process shares a network namespace with the orchestrator's HTTP
  API, so it can reach the API over the orchestrator's own loopback — and
  `api-container-guard.ts` trusted *any* source that was not a known container
  IP, loopback included, as the user. Reproduced here (git 2.39.5): a
  `pre-commit` hook, a `core.fsmonitor` **and** a `filter.*.clean` each wrote a
  secret through `PUT /api/secrets` during the auto-commit — the filter and
  fsmonitor fire even with `core.hooksPath=/dev/null`, so this was never only a
  hooks problem. The Docker API proxy was **not** affected: it already fails
  closed on an unknown source IP (`docker-proxy.ts`, `forbidden("Unknown source
  IP")`).

  **The fix is E6 (req 16): the guard no longer treats the orchestrator's own
  container as the user.** A request whose peer is the orchestrator's loopback or
  one of the addresses on its own interfaces is refused the whole API, exactly as
  an unknown container is. A legitimate caller never sources from the
  orchestrator itself — the browser arrives through the published port
  (translated to a host or gateway address) and a session worker from its own
  container IP. The one place ShipIt's own UI dials the API over the
  orchestrator's loopback is the single-container dev stack (in-container Vite
  proxy) and local mode; those are exempted by `SHIPIT_TRUST_OWN_LOOPBACK` /
  `runtime === "local"` / test mode, which is the developer's-own-machine trust
  the security model already grants.

  **The own-address set is read FRESH from `os.networkInterfaces()` on each
  request, never cached — this was a review finding.** The orchestrator joins
  session networks at runtime (`service-manager-setup.ts` connects it so the
  preview proxy can reach a service), so a set snapshotted at startup misses the
  addresses it later gains, and the review reproduced a **403 for the initial
  address, 200 for one added afterward**. `os.networkInterfaces()` is the
  orchestrator's own netns — exactly the addresses the git child (same netns)
  could aim at — and reading it live costs a syscall, removes the Docker-inspect
  dependency the first draft had (whose failure cached an empty set forever, a
  second review finding), and has no staleness window. Key files:
  `api-container-guard.ts` (`isLoopbackAddress`, `orchestratorOwnAddresses`, the
  per-request `isOrchestratorOwnAddress` check, and the `trustOwnContainerLoopback`
  exemption), `route-registry.ts` (where the exemption is computed). Regression:
  `integration_tests/git-payload-api-reach.test.ts` (real git + real listener;
  each payload must record a 403, so a probe that never ran cannot pass it) and
  `api-container-guard.test.ts` (loopback / own-address / exemption, and the
  address-added-after-startup case).

  **The residual E6 does NOT close, surfaced by the review and accepted as a
  tracked residual (requirements.md → Resolved questions, 2026-10-10; planning#675).** The git child shares the orchestrator's
  netns but is not behind an egress firewall (only session containers are). On a
  host with a **forwarder** — the VPS Tailscale `socat` forwarder
  (`deployment/vps/tailscale.sh`) — the child can reach the forwarder's address
  and be relayed to the published API port, where the guard sees the forwarder's
  host/gateway peer and cannot tell it from a legitimate browser. This is the
  docs/319 "a path that leaves the host and comes back" shape, not the direct
  loopback shape planning#668 names, and no peer-address guard can close it.
  Closing it needs a network-layer control on the orchestrator's own git child
  (an egress rule keyed on the dropped uid, or the netns-isolation option
  declined on cost in Q6). The cross-session workspace residual above is
  unchanged and separate.
- **Root writes into `.git` must drop too.** `github-auth.ts:393` writes
  `credential.helper` into the workspace config with `execFileSync` as root. Left
  as-is it creates a root-owned `config` inside a 1000-owned `.git`, breaking the
  agent's in-container `git config`. It converts with the rest.
- **`chownWorkspaceGitToSessionWorker` becomes largely redundant** — git's own
  writes land at the right uid already. A per-turn tree walk goes away. Do not
  delete it blind: uploads and CI-fix logs are written by other root paths.
- **Local mode is a no-op.** `sessionWorkerUid()` returns `null` when
  `SHIPIT_SESSION_WORKER_UID` is unset (`session-worker-uid.ts:16-25`), which is
  the dogfood inner instance and every test. Gated exactly like docs/150 §7, so
  behaviour is byte-for-byte unchanged there.
- **git-lfs.** `git-lfs-blob.ts:151` spawns `git lfs smudge`; under E1 it runs
  unprivileged, and a hostile `filter.lfs.smudge` executes at the session's own
  uid. Acceptable under Q2(a), and unchanged in kind from today's in-container
  behaviour.

## 3. Check against the post-turn invariants (req 5)

`CLAUDE.md` lists **five**, not four. Checking the recommendation (E) against
each by name:

1. **The queue never drains before the finished turn's work is committed.**
   Unaffected. `tryDrain` still awaits the same local commit; E changes the uid
   of the spawned `git`, not the sequencing or the awaiting.
2. **Every terminal path runs the commit, including where the agent process
   dies.** Unaffected, and this is the reason E beats C: the commit stays an
   in-orchestrator child process with no dependency on the container or on
   Docker (req 6). All four `runCommitAndPr` entry points in `turn-executor.ts`
   behave identically.
3. **The commit must be UNSKIPPABLE — every preceding step runs through
   `postTurnStep`.** Unaffected structurally. E adds two new *failure modes*,
   and neither may be swallowed. First, a uid/permission mismatch surfaces as
   EACCES from git — an unprivileged git that cannot write `.git/index.lock`
   looks exactly like a clean tree if the error is discarded, so it needs a
   loud, distinct log line. Second, E4 re-enables project hooks, so a failing or
   hanging `pre-commit` can now fail the commit; req 10 is what forbids that,
   and E4's bounded attempt followed by the ordinary hooks-disabled commit is
   what satisfies it. The retry is inside `autoCommit`, so it is inside the same
   `postTurnStep` and before the drain — invariants 1 and 3 see one commit call
   that either succeeds or throws exactly as it did before. E4 is the only part of this design that *adds* a way for the commit to
   fail, which is why it carries its own requirement rather than riding along.

   **This invariant is the one E5 lands on hardest.** Invariant 3 exists because
   a commit that silently does less than it appears to is undetectable after the
   fact, and the measured status/add behaviour is exactly that: exit 0, a
   `warning:` on stderr that simple-git drops, and a subtree missing from the
   commit. E5-detect (reqs 14 and 15) is not a nicety attached to the compose
   story — it is what keeps this design compliant with invariant 3.

   The unreadable-**file** case (D) is invariant 3's other half. It *throws*
   rather than lying, so `postTurnStep` logs it and continues exactly as
   designed — but "logged and continued" is the correct handling for a step that
   was not the commit, and here it IS the commit. Invariant 3 keeps the process
   healthy; it does not tell the user their turn produced nothing. That is why
   req 15 exists as a requirement rather than as trust in the existing
   machinery.
4. **A branch whose work shipped under a different SHA returns to base via
   `shipit branch reset-to-base --force`, never a rebase.** Unaffected. Same git,
   same commands, different uid.
5. **Post-turn work is held on a lease, and the push does not live on the
   runner.** Unaffected. The push still runs from
   `services/auto-push-scheduler.ts` under `beginPostTurnWork`; E changes who the
   spawned `git push` runs as and which credential it carries (E3), not where
   the scheduler lives. E3 adds one thing *inside* that lease — a mint that can
   take up to 5s — which is why the deadline exists: the lease is
   deadline-bounded, and an unbounded network call under it could outlive it.

Option C fails 2 and 6 and is rejected on that basis. Options A, B and D satisfy
all five and fail the requirements instead.

## 4. What I could not verify

Stated as gaps, not as inherited guarantees (req 8, `CLAUDE.md` "Verify an
inherited guarantee at the source").

- **Verified, and worse than assumed: the orchestrator's global gitconfig was
  world-readable and held the raw PAT.** Read at `git-config.ts:240-245`
  (verbatim token in the inline helper) and `git-config.ts:28` (`mkdirSync` with
  no `mode`). I read the writers; I did not stat a live deployment, so the
  effective mode depended on the orchestrator's umask — the default gives 0755
  on the directory and 0644 on the file. Fixed: E1 took the directory to 0711
  and the config to 0600, and E3 took the token out of the config altogether.
- **E3's mechanism choice is measured, not reasoned.** Run here against git
  2.39.5: an unreadable `GIT_CONFIG_GLOBAL` is silently ignored (exit 0, no
  warning), an unreadable `include.path` is `fatal:` on every command, a
  `!f() { cat <file>; }; f` helper resolves normally for a reader and prints
  nothing for a non-reader, and an empty `-c credential.helper=` really does
  reset a helper list a global config has already populated. The last of those
  is the one the whole design rests on and is pinned by a test that runs real
  git, not a fake.
- **E3's dropped-uid branch is exercised only through its injection seam.** The
  *decision* (which ops resolve a credential, with what remote, and which must
  never) is covered against real git via `GitManagerOptions.gitTreeUidDeps`. The
  **setuid spawn itself is still not exercised** — same reason as everything
  else in this document: no root, `unshare -r` refused. So "a git running as uid
  1000 gets EACCES on the root-only credential file and continues to the next
  helper" is inferred from the kernel's permission check plus the measured
  helper behaviour, not observed end to end.
- **Not measured: how long a repo-scoped mint takes in production.** The 5s
  deadline on `resolveOrchestratorGitRemoteCredential` is chosen as "well past a
  healthy two-request mint, far short of a hang", not from a distribution. It
  fails toward the PAT, so a badly-chosen value costs tightness rather than
  availability — but nobody has watched it fire.
- **Verified: `RepoGit`'s bare cache is not mounted into any container.**
  `buildMounts` (`container-lifecycle.ts:297-519`) binds exactly the workspace,
  the per-session credentials dir, uploads (ro), scratch, session state, the
  plugin store (ro), the dep cache and the pnpm store — plus explicit host
  mounts for ops sessions only. The bare cache is not among them, and the four
  `addSessionMount` calls are all in `plugin-cli-run.ts`. Root-side git in the
  cache is therefore not a second instance of this bug. *(One thing that mount
  list does show and this design does not address: `perSessionCredentialsDir` is
  bound `rw` into the session container.)*
- **Audited (2026-10-10, planning#668): the orchestrator HTTP API authorized on
  "came from loopback".** `api-container-guard.ts` trusted every source that was
  not a known container IP — loopback and the orchestrator's own addresses
  included — as the user, so a payload in the orchestrator's netns reached
  `PUT /api/secrets` (reproduced). E6 refuses the orchestrator's own container at
  the guard (req 16) on the **direct** path; the one path it cannot close — a
  host-side forwarder relaying to the published port — is recorded as the open
  residual in §2's "Loopback surface" and in req 16's Open questions. The
  separate `/agent-ops/*` surface is a worker-side concern governed by docs/251
  (loopback-pinned there, the opposite direction) and was not re-audited here.
- **The simple-git rejection is exercised, not inferred.** The parent session
  flagged its own claim here as an inference from "no try/catch plus documented
  behaviour". It was run: `add("-A")` against a case-D tree rejects with a
  `GitError` (`simple-git/dist/cjs/index.js:1364-1374`), and `status()` resolves
  first. The one detail neither of us predicted is that `err.exitCode` is
  `undefined` on that error, which is what a detector would most naturally key
  on.
- **E5 is now measured, and the measurement corrected it.** An earlier draft of
  this section asserted that the collision "fails visibly". That was reasoning,
  not measurement, and it was **wrong for the path that matters most** — the
  status/add path fails silently. The three cases in §2 were run here and
  independently by the parent session; the two we both ran agree. This is the
  clearest example in this document of why an unverified claim that a failure is
  *visible* is worse than no claim at all: it is precisely the claim that stops
  anyone from building detection.
- **Still not exercised: a genuinely foreign-OWNED directory.** Both
  measurements used mode bits on a self-owned directory (`chmod 000` / `555`),
  because neither session could create a foreign-owned one — no root, and
  `unshare -r` is refused in the session container ("Operation not permitted").
  The kernel check is the same one (a `0700` directory denies the "other" class,
  which is what a differently-owned git process falls into), so the outcome
  should be identical — but the ownership dimension itself is inferred, not
  observed.
- **Not surveyed: how common the archetype actually is.** The postgres-style
  `0700` data directory makes the case concrete, but no scan was done of real
  projects for a non-gitignored, foreign-uid, unreadable directory. That governs
  how *often* req 14's detection fires, not whether it is needed.
- **Not checked: git's behaviour on `receive-pack`/`upload-pack` config when a
  local path is used as a remote.** Irrelevant under E (no root-side git touches
  the untrusted tree at all), but it would matter for any variant that keeps a
  privileged half operating across the boundary.
- **Reproduced, not inherited:** the `filter.clean` / `core.fsmonitor` /
  `alias` executions in §1, and simple-git's `spawnOptions: {uid, gid}` support.
  Both were run/read here.
- **E2's refusals ARE measured — through git's own test hook, not through real
  ownership** (2026-08-16, planning#403). `GIT_TEST_ASSUME_DIFFERENT_OWNER=1`
  makes git 2.39.5 treat every repository as foreign, which is the same code
  path a real foreign uid takes and the closest a rootless session container can
  get to it. What was run:

  | Command | Result |
  |---|---|
  | `git -C <foreign> status` / `rev-parse` / `grep` / `show` | `fatal: detected dubious ownership in repository at '<dir>'`, exit 128 |
  | `git clone --local <foreign> dest` | refuses on the **source**: `… at '<src>/.git'` |
  | `git -C <trusted> fetch <foreign-path>` | refuses on the source, exit 128 |
  | repo-local `safe.directory=*` | **not** honoured — the refusal stands |
  | `-c safe.directory=*`, and `GIT_CONFIG_COUNT`+`GIT_CONFIG_KEY_0` | **honoured** — corrects the claim in §1 |
  | global `safe.directory` naming only the worktree path | accepted; the gitdir does not need its own entry |

  What this does **not** show: that the refusal fires on the exact
  worktree-owned-but-gitdir-not combination, since the hook forces every path to
  look foreign at once. `chownWorktreeRecursive` chowns the workspace root
  itself and `chownGitMetadataRecursive` covers `.git`, so the two should not
  diverge — read, not observed.
- **`GIT_CONFIG_PARAMETERS` measured, and simple-git's blind spot with it**
  (2026-08-16, planning#403, found by review). `GIT_CONFIG_PARAMETERS="'safe.directory=*'"`
  re-grants like `-c` on git 2.39.5, and `@simple-git/argv-parser`'s
  `vulnerabilityCheck` returns `['allowUnsafeConfigEnvCount']` for
  `GIT_CONFIG_COUNT` and `[]` for `GIT_CONFIG_PARAMETERS` — called directly, not
  inferred from its docs.
- **Not verified: the sibling-workspace local fetch, as a real foreign fetch.**
  `mergeSession`'s fallback is reasoned from two measurements (a local
  `clone --local` from a foreign source is refused; a local fetch reads the
  source through `git-upload-pack`, which runs the same check) plus the
  `GIT_TEST_ASSUME_DIFFERENT_OWNER` fetch result. Nobody could produce a
  genuinely foreign-owned source here, so the composition is read, not observed.
- **Not verified: that the drop actually engages in production.** Everything in
  E1 hangs on the workspace root being owned by the worker uid at the moment
  `resolveGitTreeUid` stats it — a root-owned root means no drop, silently and
  with no error anywhere. That is exactly what "observe E1 in production" has to
  establish before E2b is armed, and it cannot be established from here.
- **Route 2 and route 3 were read, not exercised.** I read
  `install-controller.ts:521-540` (`spawn(command, { shell: true })`),
  `service-manager-setup.ts:1112-1127` (the unconditional re-run on an
  `agent.install` delta), and `service-manager.ts`'s header stating it invokes
  the `docker compose` CLI directly from the orchestrator. I did not build a
  working `driver_opts` proof; planning#386 did that analysis.

## 5. If the recommendation is accepted

All four questions are answered (2026-08-16), so this sequence is live.

Sequence:

1. Thread the owning uid through `safeSimpleGit` and `createGitManager`; convert
   the five raw sites. Gated on `sessionWorkerUid()`, so unset = today.
2. Point unprivileged git at a sanitized global config + the repo-scoped
   brokering helper (E3), and tighten `/credentials` to 0700 / `.gitconfig` to
   0600. **Shipped, with two corrections this step got wrong** (see E3 above):
   `/credentials` is **0711**, not 0700 — 0700 denies *traversal*, so the
   dropped git could not reach a file it owned — and there is no second
   config, because nothing on the command line can name a global config file
   and the environment is not a durable channel. The secret was split out of
   the one config instead.
3. Remove `safe.directory=*`; replace with nothing. Any survivor fails loudly.
   *Shipped in two steps: first as `SHIPIT_GIT_STRICT_OWNERSHIP=1`, off by
   default, then as a plain deletion once it had soaked armed on production
   (planning#410, 2026-08-18). See §2 (E2b) for why the removal went through a
   switch an operator arms rather than something a merge does, and for the three
   sites the pre-arming audit found and fixed; §2 (E2c) for what survives the
   deletion and why.*
4. Drop the `core.hooksPath` override on the session-workspace path only, and
   add the bounded-hook-then-`--no-verify` fallback with its persisted notice
   (E4, reqs 9 and 10). Last, because it is the only step that adds a way for
   the commit to fail — everything before it must be settled first. *Shipped
   2026-09-22, narrower than "the session-workspace path": the override is
   dropped on the auto-commit's own `git commit` and nowhere else, and the
   fallback is the hooks-disabled commit rather than `--no-verify`, which is
   stricter. §2 (E4 as built) says why the wider, cheaper reading was declined.*
5. Extend `git-hooks-guard-coverage.test.ts`'s idea — it already fails the build
   when a `git` process is spawned without `gitArgsWithHooksDisabled` — to also
   fail when a session-workspace git spawn carries no uid. Note that step 4
   narrows what that test asserts rather than removing it: the override must
   still be present on every root-side git spawn. *Done (E2a). The rule is
   "names a working directory", not "targets a session workspace": the scanner
   cannot tell whose tree a runtime path is, and `gitSpawnOverridesForTree`
   resolves to `{}` on a root-owned one, so demanding it everywhere costs
   nothing and removes the judgement call.*
6. **E5-detect (reqs 14 and 15) — not optional, and not a compose-time check.**
   Capture stderr from the auto-commit's `status` and `add -A` and match **two**
   patterns on message text (not exit code): `could not open directory` → *"this
   commit is short"*, a persisted notice naming the paths; `unable to index
   file` / `open(...): Permission denied` → *"this commit did not happen"*, a
   reported failure naming the blocking path. Then make the loud half legible
   too — the case-C EACCES should name the path, its owner and the likely
   service rather than a bare errno. Sequence this **with** step 1, not after
   it: step 1 is what introduces both paths, so shipping them apart leaves a
   window where a turn commits short, or does not commit at all, with no trace.
7. File the per-session-uid follow-up (req 13). The route-2 issue is already
   filed as planning#400.
8. **E6 — refuse the orchestrator's own container at the API guard (req 16,
   planning#668).** Everything above lets the git child run repo-controlled code
   at the session's own uid (Q2) — but the child still shares the orchestrator's
   network namespace, so it could reach `PUT /api/secrets` over loopback, where
   `api-container-guard.ts` trusted any non-container source as the user. The
   guard now refuses the orchestrator's own loopback and own addresses, with an
   exemption for the single-container dev stack and local/test mode. *Merged
   2026-12-15. See §2's "Loopback surface" residual for the reproduction, the
   mechanism and the host-forwarder residual tracked as planning#675.*

The follow-up in step 7 inherits req 12: per-session uids change
`SHIPIT_SESSION_WORKER_UID` from one global value into an allocated one, so its
design has to say what happens when an allocated uid **collides with an explicit
`user:`** a project already declared, and it must never allocate
`EGRESS_RESOLVER_UID` (911) or `EGRESS_PROXY_UID` (912) — the netns firewall
exempts both by owner-match, so a workload at either uid escapes egress
containment (`session-worker-uid.ts:33-60`). That constraint belongs in the
follow-up's own requirements, and this note is the handoff.

## Key files

- `src/server/shared/git.ts` — `GitManager`; `autoCommit` at `:275`, `status()` at `:282`.
- `src/server/shared/git-hooks-guard.ts` — `safeSimpleGit`; PR #2301's `core.hooksPath` guard and its own statement of what it does not cover.
- `src/server/shared/git-hooks-args.ts` — the argv half: `gitArgsWithHooksDisabled`, and E4's `gitArgsWithProjectHooks` marker.
- `src/server/shared/git-tree-uid.ts` — `gitSpawnOverridesForTree`, and E4's `projectHooksAllowed`.
- `src/server/orchestrator/services/commit-hook-notice.ts` — E4's persisted notice text.
- `src/server/orchestrator/app-di.ts:437` — the `createGitManager` seam.
- `src/server/orchestrator/git-config.ts:60-66` — `safe.directory=*`; `:137` `writeContainerGitConfig`.
- `src/server/orchestrator/session-worker-uid.ts` — uid gating and the `.git` chown.
- `src/server/orchestrator/ws-handlers/post-turn.ts:159` — the auto-commit call site.
- `src/server/orchestrator/services/github.ts:218,233` — credential broker, PAT and repo-scoped.
