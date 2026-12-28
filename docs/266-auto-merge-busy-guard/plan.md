---
issue: planning#397
title: Auto-merge must not merge while a session is working — design
description: The busy gate on the managed merge loop, and why a live session is never handed to GitHub native auto-merge.
---

# 266 — Auto-merge while the agent is working: design

Implements [`requirements.md`](./requirements.md). Requirements are cited as
`(req N)`.

## The hole

The guard already existed — on one path out of four.

| Path | Who merges | Guard before this change |
|---|---|---|
| `POST /api/sessions/:id/pr/merge` (UI merge button) | ShipIt, on user click | `runner?.running` → 409 |
| `AutoMergeManager.handleManaged` (managed loop) | ShipIt, on a poll tick | **none** — no reference to the runner registry at all |
| GitHub native auto-merge (`enableAutoMerge`) | GitHub, inside GitHub | **none possible** — GitHub cannot see a ShipIt turn |
| `mergePullRequest`'s pending-checks fallback (same UI button) | GitHub, later | **none** — it arms native and returns |

The UI route's comment names the failure verbatim ("merging now could ship a PR
whose later commits land on a branch with a closed PR — orphaned work"). PR
#2327 took the third row, so nothing consulted the runner.

## The shape

Two changes, one at merge time and one at arm time.

**1. The managed loop waits (req 1, req 2, req 3).** `handleManaged` takes an
optional `getRunner` callback and, after every existing precondition and
immediately before the REST merge, bails while `runner.agentBusy` — no sticky
error, re-evaluated next tick. That placement is deliberate: the gate is only
consulted for a PR that is otherwise ready, so the log line means "ready and
waiting", not "not ready yet".

`agentBusy` (plus `systemTurnInProgress`), never bare `running` (req 2). `container-session-runner.ts` defines
it as `_isRunning || backgroundTaskCount > 0 || subAgentSpawnsInFlight > 0 ||
_postTurnHold.active`, and both extra terms are the incident: the turn spent
8 minutes inside a backgrounded reviewer consult (`subAgentSpawnsInFlight`), and
the commit's debounced auto-push is held under the post-turn lease from the
moment it is armed (`services/auto-push-scheduler.ts`, verified at
`beginPostTurnWork`/`endPostTurnWork`). A `running` check would merge in either
window — the same bug with a smaller mouth.

`systemTurnInProgress` rides alongside rather than inside `agentBusy`: it is
deliberately excluded from the runner's own busy getter, but the rebase driver
holds it while it rebases, commits and **force-pushes** the branch
(`services/rebase-driver.ts`), and merging a branch mid-rewrite is the same class
of damage.

The same widening is applied to the UI merge route, which had the older, narrower
predicate for exactly the same job.

**2. A live session is never handed to native (req 4).** `activatePendingAutoMergeForPr`
and `toggleAutoMerge` consult `prStatusPoller.hasLiveRunner(sessionId)` and, when
true, skip `enableAutoMerge` entirely and record the arming as ShipIt-managed.
For an agent-opened PR this is the ordinary case: activation runs inside the
post-turn flow, whose runner is very much alive.

The UI merge button's own fallback is the same case wearing different clothes:
clicking Merge while checks are still running does not merge, it *arms*. That
route now passes `preferManaged` when the session has a live runner, and
`mergePullRequest` returns `managed: true` instead of calling `enableAutoMerge`;
the route records the managed arming, since the service has no poller. The
session is necessarily quiet at that moment (the route 409s otherwise) — and one
message away from a turn, which is the whole point.

The agent-driven `gh pr merge --auto` path is deliberately untouched: it is
sandbox-only (`mergeDisposition` returns `not-sandbox` for a repo-bound session
and the route replies 403), and sandbox PRs are not poller-tracked.

The predicate is runner **existence**, not `agentBusy` — the packet says "a live
runner" in its decision, and the arming outlives the moment it is made. An
idle-but-live session is one user message away from a turn, and there is no
hand-back to native (below), so arming on "busy right this second" would leave
exactly the incident's shape: armed native while quiet, merging mid-turn once
review feedback started a turn.

## Managed for two different reasons

`managed` used to mean one thing — "GitHub refused" — and it carries the
`settingsUrl` + `reason` the card renders as a repo-misconfiguration tooltip.
Reusing it for "deliberately managed because the session is live" would tell the
user to go fix a repository that is configured perfectly well (req 6).

So `AutoMergeState` gains `managedReason: "native-unavailable" | "session-live"`,
defaulted to the former for every pre-existing call site, broadcast on the PR
summary, and returned from the toggle route so the tooltip is right immediately
rather than after the next poll. `ManagedMergeInfo` branches on it: the live case
gets its own wording and **no settings link**.

## Who owns the merge for the rest of the PR's life (req 5)

**The managed loop keeps it. There is no hand-back to native.** Handing the PR
back once the session went quiet would restore the exposure on the next turn —
and a PR that is armed but not yet merged is, by definition, one that is blocked
on CI or review, i.e. precisely the PR a later turn will work on. That is the
incident again. Disarming native on turn start is the option the operator already
rejected.

That the managed loop covers the whole life of the PR is verified, not assumed:

- **Container reclaimed, session row alive** — `PollingGlobalGate.anyAutonomousActionInFlight`
  returns true for `merge?.enabled && merge.managed` (`polling-global-gate.ts`),
  so the supervisor keeps polling with no viewer anywhere. `getRunner` resolves
  to `undefined`, which reads as not-busy, and the merge happens.
- **Session archived** — tracking survives (`untrackSession` is called by
  nothing in production), but the poll loop iterates `SessionManager.list()`,
  which filters archived sessions out. That was harmless while such a PR was
  armed on GitHub and became reachable the moment ShipIt took ownership: the
  polling gate stays open for an armed managed state, so the supervisor would
  spin forever over a PR nothing merges. `pollRepo` now re-admits exactly the
  tracked sessions with an armed managed arming. Found in review; guarded by a
  mutation-checked test. The merge itself needs the check in the next section.
- **No runner registry wired at all** (degraded setups, tests) — the callback is
  absent, which reads as not-busy. The "skip wiring when `runnerRegistry` is
  absent" contract is honoured in the direction that matters: an absent registry
  must never turn into a merge that never happens.

## An archived or evicted session (req 10, req 11, req 12)

**The commit that proves the branch complete.** Two paths delete a checkout: archiving
(`services/session.ts`) and disk eviction (`tier-escalation.ts`). Both first run
`ensureCheckoutDurable`, which commits, pushes, and refuses the deletion when the branch
tip is not on the remote. Its answer names the branch and the commit on GitHub that it
saw to hold the work, and both paths save that with
`SessionManager.recordPublishedBranch` just before they delete the files.

`handleManaged` merges an archived session, and any session with no checkout, only when
the saved branch is the pull request's branch and the saved commit is its head. The merge
request names that commit, so GitHub refuses a head that moved after the poll. When archive
keeps the files, it forgets any saved commit, so the pull request is held: something in the
files may not be on GitHub, and an unfinished merge does not show in a comparison of the
branch.

- The record is in the session's row (`published_branch`), so it survives a restart.
- A session with files again can get new commits, so a restore and a new runner forget the record.
- No merge is sent while an archive is in progress. The state is read again just before
  the merge request, because an archive or a restore can begin during the preparation.

**When the branch cannot be verified, or something else stops the merge.** A hold counts once
it has stood for a minute, because GitHub can show the old head, or an old conflict, just
after a push. The user then gets a message that stays on screen until it is dismissed, and a
notice in the transcript.

- *Evicted session:* ShipIt turns auto-merge off. A hold would not be enough: opening the
  session makes a new clone from GitHub, and a comparison with that clone cannot show commits
  that the branch lost. The user checks the pull request and turns auto-merge on again. A
  session that is opened before the minute is over goes the same way.
- *Archived session:* auto-merge stays on, because the problem can end without the user (checks
  pass later, or disk eviction verifies files that archive kept). The message also covers
  failed checks, a conflict, changes that a reviewer asked for, and a refusal by GitHub,
  because nothing repairs those (req 12). With no browser connected, the next one gets the
  message, if the problem still stands.

A head that is newer than the saved commit does not match even when it contains that commit,
for example after **Update branch** on GitHub.

**Automatic work (req 12).** `isArchived` (`archived-session.ts`) covers an
archive in progress too. It is part of the per-session switch of CI auto-fix and conflict
auto-resolve, and it is checked by `ensureRunner`, before a CI fix is dispatched, by the boot
that every automatic wake uses (`wake-session.ts`), by the restart of a reserved preview, by
the repeat of a rule's or schedule's first prompt, by the adoption of a worker's turn, and by
idle compaction.

**Restore.** A restore from the archive drops the arming. On a new branch it would reach the
session's next pull request; in place, the files may hold work that GitHub lacks.

## A restart of ShipIt (req 13, req 14)

**What is kept.** `AutoMergeManager` saves a managed arming in the session's row
(`managed_auto_merge`) in the same call that changes it, and `loadPersisted` restores it
before the first poll. So the first snapshot that a browser gets shows the switch as on, and
one that the user turned off is gone before ShipIt asks GitHub to cancel its own auto-merge, and
before the click is answered.

| Field | Kept | Why |
|---|---|---|
| pull request number, merge method | yes | the merge needs them |
| `managedReason`, `settingsUrl`, `reason` | yes | the ⓘ beside the switch shows them |
| `nativePr` | yes | turning the switch off must still reach GitHub |
| the problems that the user was told of, and a message that no browser got yet | yes | a restart must not repeat or lose the message |
| that the branch could not be verified | yes | a second restart must not lose the hold below |
| `completed` | no | if the pull request is still open, the merge must be sent again (docs/077-managed-auto-merge) |
| `error`, and since when a hold stands | no | the next poll finds them again |

An auto-merge that GitHub holds is not saved: the first poll reads it from GitHub. The poller
also tracks a session that the sidebar does not list, such as an archived one, when it has a
saved arming.

**One arming, one pull request.** The arming names its pull request, before and after a
restart. When a poll shows another one on the branch, the card shows the switch as off,
nothing merges, and after a minute auto-merge goes off with a message. The minute is there
because GitHub can still list the previous pull request just after a new one opened. When
ShipIt itself opens the other pull request, auto-merge goes off at once
(`turnOffForOther`). When GitHub holds its own auto-merge on the newer one, the switch shows that.

A pull request that merged or closed meanwhile takes the poller's usual terminal path, which
clears the arming. While an arming waits, `verifyMissingPr` asks again at each poll, because one
failed read must not leave it on, and it reads the armed pull request by its number when GitHub
answers with an older one.

**Work that ended unseen.** The runner registry is empty after a restart, so `agentBusy` proves
nothing. For a restored arming, the merge first asks two things (`leftAtRestart`), until both
are clear once. After that, the usual guards see all work that starts.

- *Does the session's worker still work?* (`workAfterRestart`) A turn, background tasks and
  `shipit agent run` count. This also covers the time before `reattachInFlightTurns` adopts a
  turn. ShipIt waits while the worker works.
- *Are there uncommitted changes, or an unfinished merge?* A turn that ended while ShipIt was
  down has nobody to commit its changes.

When there are such changes, or when the worker, Docker or git gives no answer, ShipIt turns
auto-merge off after a minute and says so. When the user turns it on again, it merges without
this check.

Commits that were not pushed need nothing new: the comparison with GitHub holds the merge, and
the poller pushes them. When the comparison itself fails for a minute, for example because each
fetch fails, the user gets a message, and auto-merge stays on. This holds without a restart too.

**An evicted session that is opened first.** GitHub can have lost commits while ShipIt was
down, and a new clone hides that. Until a poll has compared the branch with the saved commit,
opening the session turns auto-merge off, with a message.

**Background work that never ends.** The worker keeps a task in its list until the agent process
ends, and only a runner lets it expire. So `workAfterRestart` ignores background tasks once ShipIt
has run for `BACKGROUND_TASK_TTL_MS`; the runner still counts the ones it knows.

**A container with an older worker** cannot say everything (`otherWork`), so it counts as "no
answer", and auto-merge goes off with a message. The first update to a version with this check
therefore keeps auto-merge only for sessions with no running container.

## Turned on before ShipIt knows the pull request (req 15)

The state is then enabled, not managed, and has no pull request (`AutoMergeManager.isPending`).
There are three ways to get there: no pull request exists yet; one opened, but no poll has read it;
or the user clicked on the card of a finished pull request. It is saved in the same column as a
managed arming, without a number.

- **It goes to one pull request.** When ShipIt opens it, `activatePendingAutoMergeForPr` arms it.
  Otherwise the first poll that finds an open one makes it a managed merge (`bindPending`). The
  finished pull request that ShipIt knew at the click (`afterPr`) does not count, also while GitHub
  still lists it as open or when somebody opens it again: its card then shows the switch as off.
- **After a restart it is always managed.** GitHub cannot see that the turn that opened the pull
  request still runs, so the checks of "Work that ended unseen" apply first.
- **It ends** when its pull request merged or closed before a poll saw it open, and on a restore
  from the archive. `promoteTerminal` runs again for a pull request that ShipIt already knew as
  finished, for example after a restart; that leaves it on.
- **A click on a card that is out of date is refused**, with a message. The browser sends the number
  of the open pull request that it shows, and the user did not mean another one.
- **The switch shows it** on the ready card of a new connection and on the card of a finished pull
  request, whose summary carries `autoMerge` only in this case. A session whose branch has no name
  yet has no card, so after a reload in the first moments of its first turn the switch shows off.
- **A change of the merge method** passes through the same state while GitHub is asked to switch, so a
  poll can take the pull request over. That is the one that the user turned it on for.
- **With no browser open,** tracking the session after a restart polls once. After that, polls wait
  for a browser, as for every session with no managed merge. So when GitHub does not answer that
  poll, or a pull request opens later outside ShipIt, it is found when somebody opens ShipIt.

## Residual exposure, stated rather than fixed

These windows remain. They are named here because the alternative — a plan that
claims a guarantee the code does not provide — is the failure mode this repo has
shipped before.

**A repository that GitHub no longer lets ShipIt read** gives no poll result at all, so the card
keeps its last state, auto-merge included, and nothing merges.

**A pull request that closed and opened again while ShipIt was down** is the same open pull
request at the first poll, so its auto-merge stays on.

**The gate is read before an awaited round-trip.** `handleManaged` checks
`agentBusy` and then awaits GitHub's merge, and a turn can start inside that
window; nothing short of a turn-admission lock closes it. The incident's window
was 4m45s, this one is the length of one GitHub call, `merged-push-guard` still
refuses the resulting push, and the merge logs a warning naming the situation so
it is diagnosable rather than silent. The UI merge route has always had the
identical shape.

**The post-turn lease is bounded at 120 s** (`post-turn-hold.ts`) on purpose — a
leaked hold would pin a container forever — so a push slower than that is
unguarded. That bound is not this change's to move.

**A container restart that an archive overtakes.** `restartAgent` (`services/recovery.ts`)
makes its replacement runner without an archive check. Archive disposes one that appears
before its end; one made after it stays.

**A turn already waiting when a parent is archived.** Archive ends the children first, and only
then the parent's runner. Until then, a turn queued on that runner can still start; the archive
stops it.

## Logging (req 7)

### The auto-merge lines

- `[auto-merge] Merged PR #N (owner/repo) for <session> via managed merge (squash, reason=…)` — at the successful REST merge.
- `[auto-merge] Holding merge of PR #N (owner/repo) for <session>: agent busy` — once per wait, not once per poll tick (a `busyLogged` set, cleared when the gate opens or the arming is retired).
- `[auto-merge] PR #N for <session> reached merged with auto-merge armed: native | managed (reason)` — in the poller's terminal branch, just before the arming is dropped. This is the only place a **native** ARMING is attributable from ShipIt's side, since the merge itself happens inside GitHub. Gated on `!alreadyTerminal` so it fires once. It falls back to GitHub's own `autoMergeEnabled` from the last open summary, so an arming ShipIt never recorded (the merge button's pending-checks fallback) is still attributed — captured before `lastKnown` is overwritten with the terminal summary.
- `[auto-merge] … merged as a turn began` (warn) — the check/await race above, when it actually happens.

### The merge record on every other path

The first implementation gave the merge record to the managed loop only, which
left the dead end this requirement was written to remove standing for every
merge that was NOT a managed one — the common case. A later read-only ops
session hit it exactly: the absence of any `[auto-merge]` line host-wide for the
whole day proved managed auto-merge was not the actor (a useful negative, and
evidence the existing line works), but nothing distinguished the ShipIt merge
button from a merge performed in GitHub's own web UI. The only trace of the
merge at all was `[pr-poller] Post-merge: marked <session> as merged`, which
records that the merge was *observed*, not who performed it.

Every path that can merge now records it, in one shape a single `Merged PR #`
grep finds:

| Path | Line |
|---|---|
| Managed loop (`auto-merge-manager.ts`) | `[auto-merge] Merged PR #N (owner/repo) for <session> via managed merge (squash, reason=…)` |
| UI merge button (`POST /api/sessions/:id/pr/merge`) | `[pr] Merged PR #N (owner/repo) for <session> via the ShipIt merge button (squash)` |
| Agent's `gh pr merge` (`POST /api/sessions/:id/pr/:number/merge`, docs/224) | `[pr] Merged PR #N (owner/repo) for <session> via gh pr merge (squash)` |
| Merged outside ShipIt (web UI, a laptop, native auto-merge GitHub ran itself) | `[pr-poller] Merged PR #N (owner/repo) for <session> via a merge no ShipIt path recorded (observed, not performed by this orchestrator process)` |

Three things decide the shape.

**Arming is not merging.** Both merge routes can end in an ARMING rather than a
merge when checks are still running, and `agentMergePullRequest` reports an
already-merged PR without merging it. Neither is recorded — the line is written
at the successful REST merge and nowhere else, so it never claims an action
ShipIt did not take.

**The fourth case has no local actor, so the record comes from the observer.**
Nothing in ShipIt performs a web-UI merge, so the only attribution available is
the poller's terminal branch. Its line says *observed*, not *performed*, which
is what turns "we did not merge it" into a positive record instead of an
inference from silence.

**That observation must not contradict the other three.** A merge ShipIt
performs is observed here seconds later, so `services/merge-attribution.ts`
keeps a bounded, per-process set of the PRs this orchestrator merged
(`owner/repo#number` lowercased, FIFO-evicted at 256) and the observation is
silent for one of them.

The key is **lowercased** because the two sides resolve the repository
differently and GitHub treats the two forms as one: a performed merge parses the
remote URL the user configured (`resolveGitHubRemote`), while the poller
switches to GitHub's canonical `nameWithOwner` (`canonicalApiTarget`, added for
transferred repos). Without the normalization a remote whose casing differs from
GitHub's own would miss on **every** merge, so every ShipIt merge would also be
reported as one ShipIt did not perform. Found in review.

**The observed line states its own bound rather than over-claiming.** Three
cases leave the set without an entry for a merge ShipIt did perform: an
orchestrator restart between the two (the set is per-process), a poll already in
flight observing the merge before the merge call's continuation records it, and
a repository renamed in between. So the line does not say "nobody in ShipIt
merged this" — it says no ShipIt path in this orchestrator process *recorded*
merging it, which is exactly what is known. That is still the positive record
req 7 asked for: it separates a merge ShipIt performed from one it did not, and
names its bound instead of overstating. Persisting the set would close the
restart case and neither of the other two, for a durable write on every merge.

**The observation is emitted before the terminal state is persisted.**
`alreadyTerminal` is computed from the state that persist overwrites, so a crash
between the two would restart into `prevState === "merged"` and suppress the
line forever — the record lost for exactly the merge an incident review came
looking for. Found in review.

Every field is a ShipIt-controlled token — a session id, a PR number, an
owner/repo, a closed `AgentMergeMethod`, a fixed verb from a closed `MergeVia`. No PR
title, branch description, or GitHub error string goes in. The `owner/repo`
field is load-bearing on the sandbox route in a way it is not on the others: a
sandbox session merges an explicit PR number in a repository that need not be
its own.

`method` is typed closed at the formatter even though both routes take
`method?: string` off the request body and cast it unchecked before calling
GitHub. That cast is pre-existing and deliberately left alone — narrowing it
would silently turn an invalid method into a `merge`, a behaviour change this
observability fix has no business making — and it is not a hole in practice,
since GitHub rejects a method outside the set and no line is written for a
failed merge.

`sessionId` is a *required* field on both service functions rather than an
optional one, so a merge path that cannot name a session does not compile.

## Key files

- `src/server/orchestrator/services/merge-attribution.ts` — the merge record shared by every path that is not the managed loop, plus the per-process memory that keeps the observation from contradicting them.
- `src/server/orchestrator/auto-merge-manager.ts` — the busy gate, `managedReason`, merge/hold logs; notes its own merge into the shared memory (its line is unchanged).
- `src/server/orchestrator/pr-status-poller.ts` — wires `getRunner`, adds `hasLiveRunner`, broadcasts `managedReason`, logs the terminal attribution, and records a merge performed outside ShipIt.
- `src/server/orchestrator/services/github.ts` — `activatePendingAutoMergeForPr` / `toggleAutoMerge` arm managed while the session is live; `mergePullRequest` takes `preferManaged` for its pending-checks fallback and logs the merge-button record; `agentMergePullRequest` logs the `gh pr merge` record; `updateMergeMethod` no longer re-arms GitHub for a managed (or now-live) arming.
- `src/server/orchestrator/services/pr-lifecycle.ts` — both card payloads carry `managedReason`, so an agent-opened PR never flashes the misconfiguration tooltip.
- `src/server/orchestrator/api-routes-github.ts` — UI merge route widened to `agentBusy`, and records a managed arming for a live session.
- `src/server/shared/types/github-types.ts` — `AutoMergeManagedReason`, on the state and both broadcast shapes.
- `src/client/components/PrStatusControls.tsx` — the two managed tooltips.
- `src/client/stores/pr-store.ts` — carries `managedReason` from the toggle response.

## Tests

- `auto-merge-manager.test.ts` — busy holds the merge; `running:false, agentBusy:true` still holds it; a system turn (rebase/force-push) holds it; the same PR merges once idle; no registry and no runner both still merge; `managedReason` defaults and clears; the hold log is emitted once per wait and again after a toggle.
- `pr-status-poller.test.ts` — the wiring guard: a poller with a busy runner does not merge a green PR, and does merge on a later tick once the runner is idle; an armed PR on an ARCHIVED session still merges (mutation-checked: it fails without the re-admit).
- `services/github-auto-merge-arming.test.ts` — `updateMergeMethod` touches GitHub not at all for a managed arming, takes ownership rather than re-arming native when the session is now live, and still re-points native for a quiet session.
- `services/github-auto-merge-arming.test.ts` — a live session arms managed, not native, and carries no settings URL or GitHub error; a quiet session still arms native; the GitHub-refused fallback reports `native-unavailable`; the merge button's pending-checks fallback arms managed for a live session and native otherwise.
- `integration_tests/pr-merge.test.ts` — the UI route 409s during post-turn work, not just mid-turn.
- `PrStatusControls.test.tsx` — the live-session tooltip explains the wait and offers no settings link; the misconfiguration tooltip is unchanged.
- `services/merge-attribution.test.ts` — each line's wording; the observation is silent for a merge this process performed (by route log or by the managed loop's bare note); the key matches across the casing difference between a remote URL and GitHub's canonical name (mutation-checked); a different PR or a same-numbered PR in another repo is not silenced; the memory is bounded and evicts oldest first; every line matches the one family pattern.
- `auto-merge-manager.test.ts` — the managed line's own wording, that it matches the same family pattern, that a failed merge records nothing, and that the manager's merge silences the poller's observation. That last one is the WIRING, not the line: the note is invisible to every other assertion, so without it deleting the call left the whole suite green (mutation-checked).
- `services/github-agent-merge.test.ts` / `services/github-auto-merge-arming.test.ts` — each route's record names the session, PR, repo and method; neither records an arming, and `gh pr merge` records nothing for an already-merged PR.
- `pr-status-poller.test.ts` — the outside merge is recorded as observed; nothing is recorded when a ShipIt path performed it, when the PR closed unmerged, or a second time across a re-track. The re-track case asserts a second REST verification actually happened, so it cannot pass by proving nothing ran.

The registry fake (`pr-poller-test-helpers.ts`) grew an `agentBusy` that follows
`running` unless overridden. Without that it could never report the exact state —
turn over, work not yet pushed — that this gate exists for, so every test of the
gate would have been blind by construction.
