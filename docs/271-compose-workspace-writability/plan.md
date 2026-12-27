---
issue: planning#420
title: Compose services must be able to write the workspace
description: Restores the "services share the agent's user" contract that per-session UIDs and the contained `user:` rule broke together.
---

# Compose workspace writability

Implements [requirements.md](./requirements.md) — one requirement: services and
agents must both work.

## 1. What was broken

Three rules, each correct alone, met and made the workspace unusable to every
Compose service in every repository.

**Per-session UIDs (docs/270).** Each session now runs as its own UID; the GID
stays shared. The workspace is chowned `sessionUid:sharedGid` — and its **mode
was never touched**. A root orchestrator materializes a checkout under umask 022,
so the tree stays `0644`/`0755`. Only the session UID could write it.

**A service can never hold that UID.** ShipIt fills in the session identity only
for a service that declares no `user:` (`compose-generator.ts`), and a project may
not declare a UID in the session range — req 4a refuses it. So a declared user is
always a non-owner.

**Containment made declaring mandatory (docs/263).** A contained service had to
declare a numeric non-root `user:`, and the refusal fails the *whole* file.
Containment is the default (`session-container.ts`, `isEgressContained` → `?? true`).

The result, per requirement 1, was two ways to have broken services:

| Project shape | Outcome |
|---|---|
| No `user:` (the documented advice) | whole compose file **refused** — no services at all |
| Declares `user:` to satisfy the refusal | services start and **cannot write** the workspace |

`compose.md` documented both halves of the trap in one page — "Services share the
agent's user … Avoid setting `user:`" beside "Each service must declare a numeric,
non-root `user:`" — while the UID it told services to share was the one it
forbade them to name. github#2374 is a user hitting exactly this: three Vite dev
servers died together on the config-bundle temp file they could not create.

## 2. The fix

Two halves. The first stops a wrong `user:` being demanded; the second keeps a
deliberate one working.

### A. Stop requiring a declaration that cannot be right

`validateServiceSecurity` (`compose-generator.ts`) accepts an absent `user:` in a
contained session **when ShipIt's fill-in will supply the identity** — i.e. when a
worker UID exists. What containment needs is a numeric, non-root, non-reserved
runtime UID; an allocated session identity is all three by construction, so the
fill-in satisfies the rule *better* than a declaration, which merely asserts it.

Nothing else relaxes. A declared root user, a declared 911/912, and a declared
UID inside the session range are all still refused, and a deployment with no
worker UID still requires the declaration — there the image default would apply,
and it is often root.

### B. Make the group channel actually carry writes

The group is the only channel a non-owner service has, and it was already shared —
every session runs with the same GID. What was missing was the write bit.

- **`chownWorktreeToSessionWorker`** (`session-worker-uid.ts`) now adds `g+rwX`, plus
  setgid on directories, to every node it chowns. It runs from
  `handWorkspaceBackToWorker`, i.e. on clone, checkout, reset, rebase and
  fork-merge — every path that materializes worktree files as root.
- **`chown_workspace`** (`docker/session-worker/entrypoint.sh`) does the same at
  boot, in two extra passes with the same prunes, so the container-side handoff
  and the orchestrator-side one agree.
- **`group_add: [<sharedGid>]`** is added to the generated override for a service
  that declares its own `user:`. An image with a baked-in account (`1300:1301`)
  is otherwise outside the session's group entirely, and no amount of group-write
  on the tree would reach it. The declared UID is untouched — req 4 stands.

**This costs no isolation, and it is not a new judgement.** The session directory
is `0700` (`sealSessionDir`), which is the whole cross-session boundary: a
group-writable file inside a session is unreachable to every UID outside it. The
entrypoint's `umask 002` already rests on exactly that reasoning for files created
after boot. This applies the same rule to the ones root created before it.

Two things are deliberately **not** re-moded, for the same reason they are not
re-chowned: regular files under `.git/objects` and `.git/lfs/objects` (hardlinked
into the shared bare cache and every sibling clone — a mode belongs to the inode),
and `.pnpm-store` (shared per runtime, and group-shared by the orchestrator).
Object *directories* are moded, so the worker can still add an object.

## 3. The residual, and its close (2026-08-28)

**What a foreign-UID service creates is now agent-writable too, via a POSIX
default ACL on every workspace directory.**

*Until 2026-08-28 this section read "Known residual" and ended: "The durable fix
is a group-writable umask inside the service, which means wrapping a command
ShipIt does not own, or default POSIX ACLs on the workspace, which need `acl`
support on every backing filesystem including the overlay. Both are larger than
this fix and neither is attempted here." The residual it described was real and
it reached production; what follows is that fix, and the objection to the second
option turned out not to hold. Corrected in place rather than deleted, because
the residual's shape is what the fix is answering.*

### What the residual was

With `group_add` the service can write the tree, but its own umask is 022, so
what it creates lands `0644`/`0755` owned by that UID. The setgid bit fixes group
*ownership*, not group *write*. So the agent could read a file the service wrote
and not modify it — **and could traverse a directory the service created but not
add to or delete from it**, which is the sharper half: `rm -rf build` or
`./gradlew clean` EACCESed as the agent.

*This paragraph ended "including the three services this repo itself ships that
way (see §4)" until 2026-08-19. Since docs/272 that is one, not three —
`emulator`, whose baked-in `1300:1301` writes no workspace, so the residual is
real but unreachable here. The residual itself is unchanged for any project that
does declare a workspace-writing `user:`; only this repo's exposure to it went
away.*

### How it reached production (planning#420)

A third-party plugin's compose fragment declared `user: "1000:1000"` — the value
this repo's own `plugin-authoring.md` shipped in two copyable examples before
docs/272 removed it. Req 4 keeps a declared uid, so the service ran at 1000 while
the session ran at 2000559, and its `.assetgen/` cache directories landed `0755`
owned by 1000.

The sharper half then hit a consumer §3 had not named: **orchestrator-side git**.
Since docs/266 it drops to the uid that owns the tree, and unlinking a file needs
write+execute on its *parent* — so `git rebase origin/main` could not remove
those cache files during the checkout, replayed the commit that re-adds them,
and aborted on `The following untracked working tree files would be overwritten
by merge`. Every attempt, with no recovery short of a root intervention on the
host. `GitManager.rebase()` did abort cleanly, so the tree was never stranded;
the sync simply could never succeed.

### The fix, and why the other candidate lost

Each workspace directory gets a POSIX **default ACL** granting the group `rwx`.
The kernel applies a default ACL at creation time **in place of the creator's
umask**, and a directory created under one inherits it — so a writer ShipIt
neither owns nor wraps produces group-writable nodes, forever, and the walk that
sets it is a one-time repair of the tree that already exists.

Measured on the ext4 backing a session workspace, writer at umask 022 and
unrelated to the tree's owner: a new directory lands `2775`, a new file `664`,
and a directory created three levels below the one that was given the ACL still
carries its own default — which is what makes "one-time repair" a fact rather
than a hope. That is exactly what half B's `chmod` produces, which is the point
— this widens nothing, it makes the existing rule apply to nodes that did not
exist yet. It costs no isolation for the same reason half B does not: the
session directory is `0700`, and the default ACL copies the directory's own
`other` bits.

The umask candidate — *(a)* above — was rejected on evidence rather than on the
"wrapping a command ShipIt does not own" objection, which
`plugin-install.ts`'s `umask 002; ${command}` and the entrypoint's own `umask
002` had already weakened. Docker exposes no umask setting, so the only way to
set one is to replace the service's `entrypoint`, and that **discards the
image's own `ENTRYPOINT`**: an image with `ENTRYPOINT ["docker-entrypoint.sh"]`
would silently stop running it, and an image with no shell would not start at
all. Both are worse than the residual. Restricting the wrap to services that
declare an `entrypoint` of their own would be safe and would not have fixed the
production case, which declares none.

The objection to *(b)* was that ACLs need filesystem support "including the
overlay dep-store overlayfs". That does not apply: the dep dirs are **pruned**
from this pass, exactly as they are from the chown and the mode passes, and
precisely to avoid the overlay copy-up. The workspace itself is an ordinary
directory on the host filesystem. Where support is genuinely absent — an older
image with no `setfacl`, a filesystem that refuses ACLs — both passes warn and
continue, leaving exactly the pre-fix behaviour.

Applied on both sides, so the container-side handoff and the orchestrator-side
one agree, as half B's two passes already do:

- **`applyDefaultGroupAcl`** (`session-worker-uid.ts`), fed by the directories
  `chownWorktreeRecursive` already visits, so the ACL pass and the mode pass
  cannot drift over which nodes they cover. Batched, best-effort, never throws —
  a failed handback would take a turn's work with it.
- **`chown_workspace`** (`docker/session-worker/entrypoint.sh`), a fourth `find`
  pass with the same prunes, guarded on `command -v setfacl`.
- **`HANDOFF_SCHEME` 2 → 3**, or a workspace an earlier image already claimed
  would keep the old treatment for good — and those are the long-lived sessions
  where a plugin service has had the most time to leave such directories behind.
- **`acl` added** to `Dockerfile.prod`, `.dev`, `.dogfood`,
  `.session-worker.prod` and `.session-worker.dev`.

### The scheme bump did not work, and that is a second fix (review finding)

The bump above was written on the assumption that a versioned sentinel is what
decides whether the walk re-runs. For the workspace it was not, and the
independent review caught it: the mount loop's `[ -w "$d" ]` probe runs **before**
the sentinel is read, and the workspace is already `2775
<sessionUid>:<sharedGid>` by the time the loop reaches it — a tree the
entrypoint's root is neither the owner of nor in the group of, with no
`CAP_DAC_OVERRIDE` to bypass either. So the probe fails, the loop `continue`s,
and the versioned sentinel is never looked at. A bump reached **no existing
workspace at all** — precisely inverting the intent, since an existing workspace
is the only kind that can already hold a foreign service's `0755` directories.

**Stronger than "after the first boot": this walk has never claimed a workspace
at all.** The ops session that reported the incident measured it on a live host —
`/workspace` is `2775 <sessionUid>:1000` and holds **no sentinel of any
version**, while `/persist` and `/session-state` beside it each hold
`.shipit-uid-<uid>-<gid>-v2`. Absent, not stale: `prune_stale_sentinels` keeps
the current marker, so nothing there means `mkdir "$marker"` never ran. The cause
is a step earlier than "a later boot" — the orchestrator hands the workspace to
the session uid at **clone** time, before the container has ever booted, so the
probe fails on boot #1. Every live session's workspace ownership has come from
the orchestrator-side handback; none of it has ever come from the boot walk.

That also settles a contradiction the script had been carrying in two places.
The `HANDOFF_SCHEME` block claimed *"v2: the mode passes above … and
`chown_workspace`'s group-write pass now reach trees claimed under v1"*, while
the probe's justification claimed *"once handed over, a later boot fails the
probe and skips — which is the correct outcome there, because the sentinel says
the handoff is done."* Both cannot hold, and the second is the bug written as a
guarantee: true only while the walk never changes, since after a bump the
sentinel says the opposite and is never read. Both are corrected in place with
the superseded text quoted. The probe's underlying premise — "these mounts are
created root-owned by the orchestrator and handed to the session by this very
walk" — remains true for the mounts that keep it, which is precisely why
`/persist` and `/session-state` have sentinels and the workspace does not.

It is the same self-latching shape docs/272 already had to fix for `/dep-cache`,
one mount over.

**The full census, because the premise is a claim about each mount and not a
property of the probe.** A first version of this section, and of the corrected
comment, asserted the walk claims `/credentials` too. It does not — that was an
inference presented as a measurement, which is the exact failure this section
exists to correct, so it is recorded rather than quietly fixed. Measured on two
live hosts:

| Mount | State | Claimed by the walk? |
|---|---|---|
| `/persist`, `/session-state` | `.shipit-uid-<uid>-<gid>-v2` | **yes** — created root-owned here |
| `/dep-cache` | `.shipit-gid-<gid>-v2` | **yes**, via its own branch above the probe |
| `/workspace` | `2775 <sessionUid>:<sharedGid>`, no sentinel | **no** — handed over at clone time |
| `/credentials` | `0700 <sessionUid>:<sharedGid>`, no sentinel | **no** — sealed before the container starts |
| `/uploads` | `:ro` | excluded by design |
| `/home/shipit` | usually not a mount | **no** — see below |

`/credentials` is not an inference either way: the script's own OpenCode block
already records it, as a bug report about someone believing the loop claims it
("THE LOOP DOES NO SUCH THING"). It keeps the probe here deliberately — its walk
is the generic `chown -R`, which v3 did not change, and the orchestrator
refreshes that subtree every turn (docs/150 §7).

`/home/shipit` is a third skip and a benign one. It is normally an image
directory rather than a mount, owned by the image's own `shipit` account, so
root is in its `other` class and the probe fails. Its ownership comes from
`usermod -u` further down instead — measured, not assumed: files baked into the
image at build time carry the *session's* uid, and nothing else in the script
touches them. `usermod` keeps the account's primary gid, which is already the
shared one, so the result is the pair the walk would have produced. Under
`SHIPIT_READONLY_HOME=1` it is a root-owned tmpfs and the loop does claim it.

So the exemption this change makes is `/workspace`'s alone, and the reason is
narrow: only its walk changed in v3. A future bump that changes the generic
`chown -R` would have to give `/credentials` the same branch.

So the workspace now takes its own branch **above** the probe, mirroring the
shared-cache one: `stat` decides the skip (reading needs no write permission),
the walk itself needs only `CAP_CHOWN`/`CAP_FOWNER`, and the sentinel is written
**as the worker** through `gosu` after the walk, because root cannot create a
directory in a tree the walk has just given away. Every other mount keeps the
probe unchanged — the exemption is the workspace's alone, and a test asserts the
probe still skips a `:ro` mount so that stays true.

`chown_workspace` also now **reports failure when `setfacl` is absent**, and the
caller stamps the sentinel only on success. Otherwise a session that happened to
boot on an image predating the `acl` install would record an incomplete walk as a
finished v3 handoff and never get the pass again. Everything else in the walk
stays best-effort: a file another process unlinked mid-walk must not cost the
tree its sentinel.

**No separate migration pass is owed** once those two hold: a directory a service
already created `1000:1000` `0755` is repaired by the boot walk on the next
container CREATE, which now actually runs. `compose-generator.ts` is untouched,
so req 4, the docs/128 `docker-socket-proxy` carve-out and `emulator`'s baked-in
`1300:1301` all stand exactly as they were.

**Known cost, accepted rather than designed around.** `HANDOFF_SCHEME` is one
number for every mount, so bumping it also re-walks each repo's shared
`/dep-cache` once per deployment even though v3 changed only the workspace. That
is the price the mechanism's own docstring already names — "one extra walk per
tree per deployment, what the walk costs on a cold tree anyway" — and splitting
the version per mount is a larger change than this one, with its own migration.

## 4. Deploy ordering

This repo's own `docker-compose.yml` **kept** its `user: "1000:1000"` lines
through this change. They worked again because of half B, and deleting them
before half A was deployed would have broken dogfooding on every session running
an older orchestrator — which still refused an undeclared contained service, and
refused the whole file with it. So the ordering constraint was real, and it was a
constraint on *when*, not on *whether*.

**That follow-up is done** —
[docs/272-services-run-as-session-uid](../272-services-run-as-session-uid/plan.md)
(`fec4444e`, 2026-08-17) dropped the lines from `dev`, `onboarding`, `sdk-test`
and `android`, after first confirming the deployed orchestrator accepts a
contained service with no `user:`. Those services now get the session identity
and own their own output, which also retires §3's residual *for this repo*:
nothing here declares a foreign uid any more. `emulator` keeps `1300:1301` on
purpose — a baked-in image account that writes no workspace, reaching the tree
through half B's `group_add`.

*This section read "**keeps** its `user: "1000:1000"` lines for now" until
2026-08-19. Corrected rather than deleted, because the deploy-ordering
constraint it records is the reasoning someone will need if this sequence ever
has to be re-run — and because a plan asserting a superseded state as current is
the same drift §4b is about.*

## 4b. The rule outlived its deletion in six places (2026-08-18)

Re-verifying github#2374 found the code fix intact and working — a live session's
workspace is `2775`/`664` at `sessionUid:1000` — but half A's *deleted* rule still
stated as current fact in six places, four of them load-bearing:

*(2026-08-28: that observation is correct and its implied mechanism is not. The
`2775`/`664` came from the ORCHESTRATOR-side handback, not from the entrypoint's
boot walk — which, per §3, has never claimed a workspace at all. Left in place
because what it verifies is half B's outcome, which is real; noted here so a
later reader does not take it as evidence that the boot walk runs.)*

- **`shipit-docs/plugins.md`** — the sharpest one. It told the agent that a
  contained session refuses a service with no `user:` and to "add one". Adding one
  is what §1 describes as the second way to have broken services, so this page
  actively reproduced the bug for plugin fragments.
- **`shipit-docs/compose.md`**'s empty-list troubleshooting quoted the deleted
  refusal as the one a reader would "most often" hit — contradicting, three
  hundred lines later, the same file's "delete that line" advice.
- **`session-worker-uid.ts`**'s `RESERVED_EGRESS_UIDS` docstring concluded "the
  worker-uid fallback reaches only Open services, where there is no tier to
  escape" *from* the deleted rule. The conclusion is still true, but it now rests
  on `sessionWorkerUid()` throwing for 911/912 rather than on a validation rule
  that no longer exists — so the safety argument needed restating, not deleting.
- **`plugin-compose.ts`**'s `toComposeService` justified reading the declared user
  back with "which a contained session requires it to declare".
- `docs/262-plugins/plan.md` and `docs/150-non-root-session-worker/plan.md`
  repeated the premise.
- `docs/266-orchestrator-git-trust-boundary/requirements.md` carried it as a
  "verified at `compose-generator.ts`" claim under requirement 12 — found by the
  independent reviewer, not by the sweep that found the other five. Requirement 12
  itself is untouched (it is the requester's, and docs/271 only strengthened it);
  what was corrected is the agent-written justification below it.

This is the drift `CLAUDE.md` names: a comment asserting an inherited guarantee
is a claim, not a contract. Each was corrected in place, with the superseded text
quoted, because the reasoning that rested on it is worth keeping.

The seam that let it persist was a **missing test**: `plugin-compose.test.ts`
covered a declared-root refusal under containment and an undeclared fragment in an
*open* session, but never an undeclared fragment in a *contained* one — the exact
case half A changed. Both halves now exist: acceptance when a worker uid is
available (asserted as acceptance, since the failure mode is a refusal that takes
the whole compose file and every one of the project's own services with it), and
the surviving refusal when there is none.

Both set `SHIPIT_SESSION_WORKER_UID` explicitly, and that is the point rather than
housekeeping. The first version of the acceptance test only *read* the ambient
variable — which a session container sets and CI does not — so it passed locally,
failed in CI, and demonstrated nothing in either place. A test for behaviour that
is gated on an environment variable has to own that variable, or the environment
decides what the test means.

## 4c. A session UID has no home directory (2026-10-06, planning#638)

A third way to have broken services, found when the project templates were
started for planning#634: a service ShipIt runs as the session identity started
with `HOME=/`. Docker takes `HOME` from the image's `/etc/passwd` when the
environment does not carry one, no image has an account for a UID in
2000000–2999999, and the fallback is `/` — which that UID cannot write. Anything
that keeps a file below `$HOME` then fails or loses its cache. Measured in
`node:24-slim`: `npm config get cache` gives `/.npm`, and the Astro template
exits with `EACCES: permission denied, mkdir '/.config/astro'`.

**The fix.** `generateComposeOverride` adds `environment: { HOME: /tmp }` to a
service it gives a session UID. `/tmp` is the value ShipIt already gives its own
containers that run as that UID inside a foreign image (`pluginContainerEnv`,
the Compose helper). Those mount a tmpfs there; a service gets no mount and uses
its image's own `/tmp`, so a service with `read_only: true` has a writable home
only if it declares a `tmpfs:` for it. ShipIt adds none: such a service had no
writable home before either, and a tmpfs is charged to the container's memory.

Three conditions, each one a way the unconditional version is wrong:

- **Only a session UID** (`isSessionUid`). A deployment's shared worker UID can
  be an account the image *has* — `node` is 1000 in every `node` image — and
  then its home is real, writable, and may hold what the image put there. Only
  the reserved range is certain to have no account.
- **Never over a declared `HOME`.** Compose merges `environment` by variable
  name and the later file wins — measured on the pinned 5.5.1, the override's
  value replaced a project's `HOME: /data` — so the override must stay silent
  where the project speaks. The raw file cannot answer that, because a value
  from `env_file:` is not in it. The resolved model can: `config` inlines
  `env_file` into `environment` (verified at `validateResolvedServiceFiles`,
  which refuses a model where it did not), so `prepareStart` reads `HOME` there,
  beside the resolved `user:`. A plugin service has no resolved model — its
  whole definition is in the override — so the check reads its `environment`
  directly (an entry with no value declares nothing: `normalizeEnvironment`
  has already dropped it, so that it cannot inherit the orchestrator's). A service secret named `HOME` counts as declared too, because one
  delivery path is an `env_file` in the override, which `environment` outranks.
- **Only where ShipIt supplies the user.** A declared `user:`, and the two
  services that keep their image's startup user, get nothing.

**What it cannot see is an image's own `ENV HOME`.** A Compose `environment`
value outranks the image, and the image need not exist when the override is
written — a `build:` runs after it, and `up` pulls — so reading it would take an
image-inspection step the start sequence does not have. Accepted instead: that
image's `HOME` becomes `/tmp`, and the service no longer reads or writes the
home its image prepared. That can break a service that works — an image that
made its home writable for any UID, or one that keeps its home on a volume —
until the project repeats the value in `environment:`, which `compose.md` tells
it to do.

**What the tests pin.** The override in each case above; that a value from
`env_file:` reaches the check through the resolved model; and the merge itself —
one test runs real Compose over ShipIt's own override and a project file, which
is where "per variable, later file wins" stops being an assumption. That test is
skipped where no Compose binary exists. No test starts a container, so the
writability of `/tmp` in an image is measured, not pinned (planning#638).

## 5. Key files

- `src/server/orchestrator/session-worker-uid.ts` — `addGroupWrite`, called from
  the worktree handoff and from the cross-session group share; and
  `applyDefaultGroupAcl`, the §3 pass over the same directories.
- `src/server/orchestrator/compose-generator.ts` — the relaxed contained-`user:`
  rule, the `group_add` injection, and the `HOME` that goes with a session UID
  (§4c: `SERVICE_HOME`, `declaresHome`).
- `src/server/orchestrator/service-manager.ts` — `prepareStart` reads a declared
  `HOME` from the resolved model (§4c).
- `docker/session-worker/entrypoint.sh` — `chown_workspace`'s mode passes and
  its default-ACL pass, plus the `HANDOFF_SCHEME` that reaches already-claimed
  trees.
- `src/server/orchestrator/git-config.ts` — `pinHomeDefaultFiles`, unrelated to
  the residual but found beside it: the dropped-uid git's
  `/root/.config/git/ignore` warning was the first line of the stderr that
  reported the §3 failure, so the rebase banner named a `/root` permission
  problem instead of the untracked files that actually aborted it. The first fix
  pinned only `core.excludesFile`; `/root/.config/git/attributes` kept producing
  the same warning until `core.attributesFile` was pinned the same way.
- `src/server/shipit-docs/compose.md` — the agent-facing contract, no longer
  self-contradictory.
