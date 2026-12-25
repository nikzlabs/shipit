---
issue: planning#212
description: Decouple session *visibility* in the sidebar from *disk reclamation*, replace the single destructive archive with graduated cleanup tiers, and guarantee a restored session is based on fresh origin/main instead of a stale bare-cache snapshot.
---

# 161 — Archival tiers and activity-based session listing

> **Status note (Parts 1–3 shipped):** Part 1 (listing decoupled from disk),
> Part 2 (the disk-idle escalation ladder), and Part 3 (fresh-fetch restore) are
> implemented. `markMergedAndDeleteRemoteBranch` (named
> `markMergedAndPruneExcess` when this plan was written) does not touch the
> workspace and archives nothing; demotion out of the sidebar is the
> `filterVisibleInSidebar` predicate's job. The full `hot → light → evicted` ladder now exists
> (`escalateDiskTiers` in `disk-janitor.ts`): `hot → light` drops the
> per-session `node_modules`/build volumes while keeping the checkout, and
> `light → evicted` wipes the workspace (after auto-commit + push remediation of
> a dirty tree). The pass is fired async after each session activation
> (`kickDiskEscalation` in `index.ts`), never on the start path, and folds in a
> disk-pressure LRU sweep. A `light` session restores by simply being selected
> (`activateSession` flips it back to `hot`; the normal `agent.install` /
> dep-cache path re-materializes deps). The sidebar-grouping /
> `AllSessionsDialog` UI polish has now landed too: `RepoGroup` splits each
> repo's sessions into an **Active** group and a demoted **Recently merged**
> subheader (a reopened merged session rejoins Active), and `SessionItem`
> surfaces a `DiskTierBadge` for non-`hot` tiers so an `evicted`-but-listed
> session reads as "restores on open." The two previously-deferred integration
> tests (reopened-reappears-in-`list()`, and `evicted`-restore-cut-from-fresh-
> `origin/main`) are now in place too — see `checklist.md`.

> **planning#181 follow-up (workspace-lost recovery + invariant):** an `evicted`
> session is a **live, non-user-archived** session — its workspace was reclaimed
> but it must always be **recoverable**. Two gaps let an evicted session become
> permanently unrecoverable (observed live 2026-06-19): (1) `activateSession`
> assumed `evicted` sessions are always restored via `unarchiveSession` first, so
> a direct WS activation booted a container against the wiped workspace →
> `connect → create → 404 → dispose` loop; (2) the startup janitor's
> credential/logs/archived-workspace sweeps keyed reclamation off
> `listArchived()` (= `disk_tier = 'evicted'`), so they reaped a live
> evicted-but-not-user-archived session's dirs. Fixes:
>
> - **Recovery on activation** — `restoreSessionWorkspace` (`services/session.ts`)
>   re-clones a missing workspace from the bare cache, **preserving the committed
>   branch** (unlike `unarchiveSession`, which cuts a fresh branch for a
>   *user*-archived restore). `activateSession` calls it before `getOrCreate`; on
>   an unrecoverable workspace it surfaces a terminal `session_status` error
>   instead of looping.
> - **Fail-fast at container create** — `createContainerForRunner`
>   (`app-lifecycle.ts`) stats the workspace before building the bind-mount and
>   throws a clear, greppable error rather than the cryptic Docker 404.
> - **Invariant: the workspace lifecycle is tied to USER-archive state, not disk
>   tier** — the credential, logs, and archived-workspace sweeps
>   (`startup-janitor.ts`) now key off `userArchived`, never reaping a live
>   disk-evicted session.

## Problem

Today a single boolean, `archived`, does three unrelated jobs at once:

1. **Hides the session from the sidebar** — `SessionManager.list()` is literally
   `SELECT … WHERE archived = 0 AND warm = 0` (`sessions.ts:70`).
2. **Reclaims all disk for the session** — `archiveSession` destroys the
   container, drops the compose named volumes, and `fs.rm`s the *entire*
   workspace checkout (`services/session.ts:248-344`).
3. **Is triggered automatically** the instant any PR in the repo merges, keeping
   only the N most-recently-active merged sessions per repo
   (`markMergedAndPruneExcess`, `services/session.ts:364`,
   `MAX_MERGED_SESSIONS_PER_REPO`; N raised 3 → 5 in Part 4).

Because these three are fused, the product behaves badly:

- **Auto-archive breaks live work.** The only guard is `runner.running`
  (`services/session.ts:434`) — an instantaneous boolean. A session that is open
  in a tab, being reviewed, or about to receive a prompt — but with no agent turn
  mid-flight — is fair game. It gets force-disposed and its workspace wiped out
  from under the user.
- **Restore lands in a state nothing like where you left.** Unarchive re-clones
  from the bare cache onto a **new branch**, so `node_modules`, build artifacts,
  and any uncommitted work are gone. The filesystem is unrecognizable.
- **Restore can be based on stale `main`.** The clone is cut from the bare cache,
  and if the cache's fetch is skipped (TTL) or was historically frozen (the
  refspec bug fixed in [[157-session-branch-stale-from-main]]), the restored
  workspace is many commits behind `origin/main` — "some super-old state."
- **Demoting a merged session out of the sidebar requires deleting its disk.**
  The "keep 3 merged" rule is a *view* decision implemented as a *destructive
  disk* operation. There is no way to say "don't clutter my sidebar" without also
  saying "destroy this workspace."

The user's mental model is simple and correct: *the sidebar should reflect where
I'm working; merge is an event, not a tombstone; if I go back to a merged session
to open a follow-up PR, it should re-appear as active.* The current data model
can't express that.

## Design overview

Split the one overloaded flag into **two independent axes**, plus a graduated
cleanup ladder.

| Axis | Question it answers | Driven by | Stored as |
|---|---|---|---|
| **Listing tier** | Does it show in the active sidebar? | activity + merge state | *derived*, not stored |
| **Disk tier** | How much of it is on disk right now? | idle age + guards | `diskTier` column |
| **User-hidden** | Did the user explicitly hide it? | explicit action | `userArchived` column |

The golden rule: **listing tier and disk tier are orthogonal.** A session can be
listed in the sidebar while its disk has been reclaimed (selecting it restores on
demand), and a session can be fully on-disk but not listed (idle merged session
beyond the view cap). Visibility never destroys disk; disk reclamation never
hides a session.

---

## Part 1 — Listing logic (what the sidebar shows)

Listing is a **pure derivation** from session metadata — no new persisted state
beyond what already exists (`mergedAt`, `lastUsedAt`, `userArchived`,
`parentSessionId`). Define, per session:

```
reopenedAfterMerge = mergedAt != null
                     AND parseTimestampMs(lastUsedAt) > parseTimestampMs(mergedAt)
```

**Evaluate in JS, not SQL.** `merged_at` and `last_used_at` are stored in
*incompatible* string formats — `markMerged` writes `datetime('now')`
(`"YYYY-MM-DD HH:MM:SS"`, space-separated, no zone) while `track`/`markStarted`
write `toISOString()` (`"YYYY-MM-DDThh:mm:ss.sssZ"`). A lexical/SQL `>` is wrong:
`'T'` (0x54) > `' '` (0x20), so an ISO `lastUsedAt` at the *same* wall-clock
second as `mergedAt` always sorts greater, falsely marking a never-reopened
just-merged session as reopened.

**Parse via `parseTimestampMs` (shared/utils), NOT a bare `Date.parse`.** The
original implementation used `Date.parse` on both strings. That fixes the
lexical hazard above but introduces a worse one: `Date.parse` reads the
suffix-less SQLite `datetime('now')` form as *local* time while reading the ISO
form as UTC. The client mirror of this predicate runs in the **browser**, so in
any UTC+ timezone a `mergedAt` is shifted earlier than a `lastUsedAt` recorded
just before the merge (the normal flow: push → CI → merge minutes later) — and
the session is falsely flagged reopened, floating a just-merged session back
above active ones *in the same repo*. CI runs in UTC so the suite never caught
it. `parseTimestampMs` normalizes the suffix-less form to UTC before parsing, so
the comparison is timezone-independent on both server and client. Regression
coverage: `shared/utils.test.ts` and the close-timestamp case in
`sessions.test.ts` ("the merge follows the last turn by seconds").

`lastUsedAt` is bumped at **turn start** (and end) — and **only** by turn
activity, never by merely opening the session (see Part 2: a separate
`lastViewedAt` drives the disk-idle clock). So `reopenedAfterMerge` becomes true
the instant the user *sends a message* in a merged session — not when they just
click in to look — which is the precise answer to "I went back to a merged
session to start a follow-up PR." Listing the session for a passive view would
strand it in Active forever.

Sidebar visibility predicate (replaces `WHERE archived = 0`):

```
visibleInSidebar(s) =
      !s.userArchived
  AND !s.warm
  AND (
        s.mergedAt == null
     OR reopenedAfterMerge(s)
     OR isAmongTopMergedForRepo(s, N = 3)
     )
```

Grouping in the sidebar:

- **Active** — `mergedAt == null` OR `reopenedAfterMerge`. Rendered as today
  (sorted by `lastUsedAt` desc). A reopened merged session rejoins this group
  automatically.
- **Recently merged** — `mergedAt != null AND !reopenedAfterMerge`, top `N` per
  repo by `mergedAt` desc. Rendered in the existing collapsed/demoted position
  (`SessionSidebar.tsx:700`). This is now a **pure view cap** — exceeding it has
  **zero disk consequence**; the overflow simply isn't in the sidebar.
  - **The top-N ranking includes user-archived merged sessions** (then drops
    them from the result). An archived merged session keeps occupying its
    chronological slot, so manually archiving one of the N visible merged
    sessions lowers the visible count to N-1 instead of pulling a previously
    demoted session up into the freed slot — which read as "archiving did
    nothing, it's always 3." The slot self-heals: as newer PRs merge, they push
    the archived session past rank N and the cap fills back up with fresh merges.
    `filterVisibleInSidebar` therefore receives archived rows (`list()` only
    filters `warm`) and excludes them via its own `!userArchived` guard.
- **Not listed** — everything else. Reachable through the existing
  **All Sessions** dialog (`AllSessionsDialog.tsx`, `/api/sessions/all` →
  `listAll()`), which already shows every non-warm session.

> **Update — repo-less kinds are reachable in the dialog (SHI restore-archived-sandbox-ops).**
> The All Sessions dialog scopes its list with a repo dropdown, but **sandbox**
> (docs/211) and **ops** (docs/128) sessions are repo-less — they carry no
> `remoteUrl`, so they belong to no repo bucket and only ever appeared under
> "All Repositories". Once archived they were also gone from the sidebar (the
> `!userArchived` guard above), leaving an archived sandbox/ops session
> effectively unreachable. The dialog now adds synthetic **Sandbox** /
> **Host / Ops** options to the dropdown (rendered only when such sessions
> exist) that filter by `kind` instead of `remoteUrl`, so they can be found and
> restored on their own. Server-side restore already worked for these: archive
> *preserves* a repo-less session's workspace dir (`archiveSession` reclaim is
> guarded on `remoteUrl`), `unarchive` flips it back to `hot`, and
> `restoreSessionWorkspace` no-ops on the present dir — so the fix is
> client-only.

> **Update — closed PRs are "resolved" too.** A closed-without-merge PR is a
> terminal state just like a merge, so its session must also leave the Active
> list. The grouping now keys off **`resolvedAt(s) = mergedAt ?? closedAt`** and
> the predicates are generalized: `reopenedAfterMerge` → `reopenedAfterResolve`,
> `isRecentlyMerged` → `isRecentlyResolved`, and the demoted group is relabeled
> **"Recently resolved"** (it holds both merged and closed sessions; the PR
> card's badge — purple "merged" vs red "closed" — carries the distinction).
> What counts as resolved today, with its exceptions, is in
> docs/316-done-sessions-return-memory.
> The per-repo top-N view cap ranks the combined resolved set by resolve time.
>
> `closed_at` is stamped by the PR poller (`pr-status-poller.ts` →
> `SessionManager.markClosed`, a no-op if already merged) when a branch's PR is
> found closed without a merge. It is **deliberately weaker than `merged_at`**:
> closing does **not** delete the head branch and does **not** trigger
> merge-aware disk reclaim (the short `evictMergedAfterMs` clock), because a closed PR can be
> reopened. Reopen is handled two ways: `setPrStatus` clears `closed_at` the
> moment the poller observes the PR open again, and—failing that—
> `reopenedAfterResolve` floats the session back to Active on the next turn
> (`lastUsedAt > closedAt`). Merges are not reopenable, so `merged_at` is never
> cleared.

Within-group ordering (`SessionSidebar.tsx` `repoGroups` comparator): the
per-repo sort uses `archived || userArchived` as the **primary** key so an
archived row never sits above a live one — live > merged > archived. Because the
parent/child renderer (`childrenByParent` in `RepoGroup`) buckets a parent's
children in this same sorted order, the archived-primary key also sinks archived
children below their live siblings *within a parent's brood*. (The Active vs
Recently-merged visual split is rendered as two separate blocks, so a — rare —
archived-but-unmerged session still sinks to the bottom of the Active block
rather than below the Recently-merged block; archived sidebar rows are in
practice also merged, so they share and sink within the Recently-merged group.)

What changes in code:

- `SessionManager.list()` stops filtering on `archived`; it returns sessions
  matching `visibleInSidebar`. The `isAmongTopMergedForRepo` cap is computed in
  the service layer (it needs per-repo ranking, like
  `listMergedNotArchivedByRemoteUrl` does today).
- `diskTier` is **not** consulted for visibility. A disk-evicted session that is
  still recent (e.g. reopened, or within the merged cap) stays in the sidebar and
  restores when selected.

The user explicitly **hiding** a session (`userArchived = true`) is the only
thing that force-removes it from the sidebar regardless of activity — that's the
manual "archive" button, and it's reversible from All Sessions.

**Parent/child clusters are exempt from the merged cap** (docs/117 invariant,
preserved here). The cap is a form of automatic archiving, and a spawned
parent/child cluster must only leave the sidebar via an explicit user archive —
which `archiveSession` cascades from parent to children. So
`filterVisibleInSidebar` never lets the cap demote (a) a session that still has a
live, non-user-archived child, or (b) a child whose parent is still live. The
relationships are derived from `parentSessionId` over the same input list; the
exemption only rescues a session the cap would otherwise drop, so user-archiving
(and its cascade) is unaffected. This restores behavior that originally lived as
explicit guards in `markMergedAndPruneExcess` and was dropped when listing moved
to this predicate.

---

## Part 2 — Disk cleanup tiers

Replace the single destructive archive with a graduated ladder. Each rung
reclaims more disk and costs more to restore. We only descend when guards pass
(see below).

| Tier | On disk | Container | Reclaims | Restore cost | When |
|---|---|---|---|---|---|
| **`hot`** | full checkout + `node_modules` + build artifacts | may be running/idle | — | none | default / active |
| **`light`** *(new, soft)* | full checkout, **`node_modules` + build artifacts dropped** | stopped | the bulk of the disk (deps dominate) | re-run `agent.install` / restore from dep-cache; **branch, checkout, and uncommitted work preserved** | idle ≥ `IDLE_LIGHT`, or disk-pressure |
| **`evicted`** | **workspace wiped**, restore via clone-from-cache | destroyed | everything | full clone + fetch (today's "archived" cost) | idle ≥ `IDLE_EVICT`, disk-pressure, or user-archive |

Notes:

- **`light` is the workhorse.** `node_modules` and build output are almost all of
  a session's disk; the source tree is tiny. Dropping them stops the container
  and frees most space while keeping the workspace **recognizable** and
  **uncommitted work intact** — directly fixing "the filesystem looks nothing
  like before." Restore is a dependency reinstall, not a re-clone, so the branch
  and local edits survive.
- **`evicted` is today's behavior**, kept as the final rung for genuinely cold
  sessions and explicit user-archive. It is the only tier that can lose
  uncommitted work, so it sits behind the strongest guards.
- Compose named-volume drop (`removeVolumesOnDispose`,
  `ServiceManager.stop({ removeVolumes: true })`) maps naturally to `light` (the
  declared `node_modules` volumes are exactly what we reclaim). Workspace `fs.rm`
  only happens at `evicted`.

### What is *not* a trigger

- **Merge is never a disk trigger.** Detecting a merged PR only updates
  `mergedAt` (and deletes the remote head branch, as today). It changes
  *listing*, never *disk*. A just-merged session stays `hot` on disk until it
  goes idle like any other session. This is the core fix for "merge wiped my
  workspace."
- **The merged view cap (`MAX_MERGED_SESSIONS_PER_REPO`) is never a disk
  trigger.** Falling outside the top-N only removes a session from the sidebar;
  its disk follows the same idle ladder as everything else.
- **WebSocket disconnect / browser close is never a trigger.** Per the
  WS-lifecycle invariant in `CLAUDE.md`, a socket close only calls
  `detachFromRunner()` (decrements `viewerCount`). It starts the *grace clock*
  for container stop but never directly changes a disk tier.

### No new cron — reuse the two triggers we already have

We deliberately do **not** add a new periodic sweep. Every transition hangs off a
mechanism that already exists, so there is no extra timer to own:

1. **The idle-container enforcer** *(`docs/063`, event-driven)* — already fires on
   viewer disconnect and agent-finish when the idle-container cap is exceeded. It
   owns the **container stop** rung.
2. **`disk-janitor.ts`** *(runs once at orchestrator startup)* — already the home
   for all other disk reclamation. It owns the **`hot → light`** and
   **`light → evicted`** escalations, evaluated by `lastUsedAt` age, exactly like
   it already prunes caches by `last_used_at`.
3. **User actions / session select** *(event-driven)* — own archive and restore.

"Idle age" for the disk ladder means `now - max(Date.parse(lastUsedAt),
Date.parse(lastViewedAt))`. `lastUsedAt` tracks **turn activity only** (it must
stay that way — Part 1's `reopenedAfterMerge` predicate keys on it, and a
viewer-attach bump there would promote a merely-opened merged session to Active
forever). To keep "don't escalate a session I just had open" working without
corrupting that predicate, **viewer attach bumps a separate `lastViewedAt`
column** that *only* the disk ladder reads. The "no attached viewer" guard
already prevents escalating a currently-open session; `lastViewedAt` additionally
keeps a recently-closed one warm.

### Consequence of janitor-cadence escalation (read before accepting)

Tier escalation is the **one** disk task that accumulates *steadily* — unlike the
janitor's existing items, which only exist when an earlier teardown crashed (see
its docstring: "None of them accumulate steadily").

**Important: prod does *not* auto-deploy on push — deploys are triggered
manually.** (The current `disk-janitor.ts` docstring claims "ShipIt's prod box
auto-deploys on push (so startup is frequent in practice)" — that assumption is
stale and must be corrected when this lands.) So a startup-only janitor can go a
long time between runs on prod, and idle `node_modules` would pile up unbounded in
the meantime. **Startup-only is therefore not sufficient by itself** — the
on-demand pass below is the *primary* steady-state reclaim, not a long-uptime
fallback. The startup run remains as the post-(unclean-)restart safety net.

**On-demand trigger — *after* session start, asynchronously.** When a session is
started/activated, kick the same age-based escalation pass **after** the session
is up and the user has control — never on the start path itself, so we don't add
latency to session start. It's a fire-and-forget background pass (reads the DB +
a `statfs`, applies guarded transitions to *other* idle sessions). Rationale:
starting a session is exactly when we consume disk, so it's the natural moment to
reclaim from the long idle tail — but the reclaim must not block the thing the
user is waiting for. No cron, no added start latency. If sustained pressure ever
outpaces this, promoting the pass to a real timer is a later, isolated change —
but we start cron-free per the explicit decision.

**Update (issue #1049) — the periodic timer landed.** The "later, isolated
change" above shipped: the session-start-only trigger turned out to create a
self-heal **feedback trap** — once the disk fills, new session starts *fail*, so
the per-start kick never fires, so the reclaim that would free space never runs,
and a quiet period with no starts likewise lets idle `node_modules` sit past the
`hot → light` step. `index.ts` now also runs `kickDiskEscalation()` on a
low-frequency `setInterval` (`DISK_ESCALATION_INTERVAL_MS`, default `3600000` =
hourly), wired exactly like `idleEnforcementInterval` / `memoryStatsInterval`
(gated on `!isTestMode && containerManager`, `.unref()`'d, cleared in the
`onClose` shutdown hook). This timer is for the **escalation ladder only** — the
failure-recovery `runDiskJanitor` sweeps stay startup-only because they don't
accumulate steadily.

### The transitions

Each row: the move, the **trigger**, the **condition**, the **guards** (all must
pass), and the **effect**.

| Move | Trigger | Condition | Guards | Effect |
|---|---|---|---|---|
| **container running → stopped** *(within `hot`)* | idle-container enforcer (`docs/063`, event-driven) | idle-container cap exceeded | not running; `viewerCount === 0` | dispose runner / stop container; **disk untouched**, deps preserved, instant restart |
| **`hot` → `light`** | disk-janitor pass (startup safety-net + **async after each session start**) | idle ≥ `IDLE_LIGHT` (~24h), **or** disk-pressure pass selects it (LRU) | not running; `viewerCount === 0` | `ServiceManager.stop({ removeVolumes: true })` — drop `node_modules`/build volumes; keep checkout, branch, uncommitted edits; `diskTier = light` |
| **`light` → `evicted`** | disk-janitor pass (startup + async after session start) | idle ≥ eviction threshold — **merge-aware**: `IDLE_EVICT_MERGED` (~2d) if the PR is merged, else `IDLE_EVICT` (~14d) — **or** disk-pressure pass selects it (LRU) | not running; `viewerCount === 0`; **clean tree** (else auto-commit + push first) | `fs.rm` workspace; destroy container; `diskTier = evicted` |
| **any tier → `evicted` + `userArchived`** | explicit user "Archive" action | user clicked archive | not running (else confirm/decline); dirty tree → auto-commit + push first | `userArchived = true`; run the `evicted` cleanup; cascade to children (existing) |
| **`light` → `hot`** | user selects / messages the session | — | — | reinstall deps (`agent.install` / dep-cache); start container; `diskTier = hot`. Branch + checkout + uncommitted work intact |
| **`evicted` → `hot`** | user selects / messages the session (incl. unarchive) | — | — | force-fresh fetch + clone-from-cache, new branch off current `origin/main` (Part 3); `diskTier = hot` |

**Disk-pressure pass.** Folded into the same janitor logic: when the async
after-start pass observes free disk below a low-water mark (a `statfs`, not a
timer), it escalates the **least-recently-used** eligible sessions (`hot → light`,
then `light → evicted`) until free space crosses a high-water mark — regardless of
whether they've hit `IDLE_LIGHT` / `IDLE_EVICT`. Keeps the time thresholds
generous while still reclaiming under pressure. Guards still apply.

**Portable (fraction-of-disk) watermarks.** The low/high marks are configured as
**fractions of the host's total disk size** (`DISK_FREE_LOW_PCT` /
`DISK_FREE_HIGH_PCT`, values in `0..1` — e.g. `0.10` / `0.20`), resolved at
startup against `total = f_blocks × f_frsize` from the same `statfs` probe that
backs the free-bytes check (`statfsTotalBytes`). Absolute
`DISK_FREE_LOW_BYTES` / `DISK_FREE_HIGH_BYTES` still work and **take precedence**
when set (resolved per-watermark by `resolveDiskWatermarks`), but they assume a
fixed disk size and are wrong for self-hosters — so the fraction vars are the
portable default. The override still no-ops unless **both** marks resolve.

**Merge-aware eviction.** The `light → evicted` clock is split by the strongest
available "done" signal: a session whose PR is **merged** (`mergedAt` set — the
same signal docs/161's recently-merged sidebar grouping already uses) is
reclaimed `IDLE_EVICT_MERGED_MS` (~2d) after last touch, while **unmerged WIP
stays on the gentle `IDLE_EVICT_MS` (~14d) clock**. Idle age remains
`max(lastUsedAt, lastViewedAt)`, so a merged session you reopened to look at
isn't yanked mid-view. This is reclaim-only with no data loss: the destructive
rung's auto-commit + push-before-wipe remediation is unchanged, and a merged
session re-fetches fresh from `origin` on reopen. Rationale: on the box that hit
100% disk, **148 of 160 on-disk sessions (~94 GB of ~96.5 GB reclaimable) were
merged-PR work nobody returned to** — keying eviction off "merged" rather than
idle age alone targets exactly that tail while leaving in-progress work alone.

**Wired into the prod deploy.** Both mechanisms above existed in code but were
never configured in production (the override no-ops unless its watermark env vars
are set). `deployment/vps/docker-compose.yml` now sets `DISK_FREE_LOW_PCT=0.10`,
`DISK_FREE_HIGH_PCT=0.20`, and `DISK_IDLE_EVICT_MERGED_MS=172800000` (2d) on the
orchestrator service; `DISK_IDLE_EVICT_MS` is left at its 14d default so unmerged
WIP stays on the gentle clock. This is what actually turns the pressure valve on.

**planning#199 — one validated ladder config + single cold-artifact retention.** The
three free-floating ladder constants (`IDLE_LIGHT_MS` / `IDLE_EVICT_MS` /
`IDLE_EVICT_MERGED_MS`) are consolidated into a single ordered, unit-consistent
config `DiskLadderThresholds { lightAfterMs, evictMergedAfterMs,
evictUnmergedAfterMs }` (`DEFAULT_DISK_LADDER` in `sessions.ts`), threaded into
`escalateDiskTiers` as one `ladder` dep. The orchestrator validates the ordering
invariant `lightAfterMs ≤ evictMergedAfterMs ≤ evictUnmergedAfterMs` once at
startup (`assertDiskLadderOrdering`) — nothing previously stopped an env override
from inverting it. The three env overrides (`DISK_IDLE_LIGHT_MS`,
`DISK_IDLE_EVICT_MERGED_MS`, `DISK_IDLE_EVICT_MS`) are unchanged. Separately, the
two coincidental 30-day startup-janitor knobs
(`DISK_JANITOR_ARCHIVED_WORKSPACE_DAYS` + `DISK_JANITOR_CACHE_DAYS`) collapse into
one `DISK_JANITOR_COLD_ARTIFACT_RETENTION_DAYS` (`COLD_ARTIFACT_RETENTION_DAYS`,
default 30) covering both the cold caches and the now-vestigial archived-workspace
backstop (post-planning#194 the workspace is freed synchronously at archive time, so
that sweep is pure crash-recovery and is no longer independently tunable — it's
now ON by default at the shared retention rather than disabled-by-default).

### Guards (the gate every automatic descent passes)

A transition's guard column above references these. **No automatic trigger may
override them.** Explicit user-archive may override "no viewer" and (with a
confirm) "running", but still auto-commits dirty work rather than losing it.

- **Not running** — `runnerRegistry.get(id)?.running` is false. *(exists today,
  `services/session.ts:434`)*
- **No attached viewer** — `viewerCount === 0`. A session open in a tab is in use
  even with no agent turn mid-flight. *(new — closes the main "auto-archive broke
  my open session" gap)*
- **No uncommitted / unpushed work** — required only for `evicted` (the
  destructive rung); `light` preserves the tree so it skips this guard. *(new)*
  Two implementation details the janitor pass must handle, because at `light` the
  **container is stopped** — there is no worker to run git through:
  - *Evaluate + remediate on the on-disk checkout directly.* A `light` session
    still has its workspace checkout on disk (only `node_modules`/build artifacts
    were dropped), so the janitor operates the git state via `RepoGit` /
    `simpleGit(workspaceDir)` from the orchestrator — the same way it already
    shells git for cache work — not via the (stopped) container. If dirty,
    auto-commit on the session branch, then `git push origin <branch>`.
  - *Durability check must verify `origin`, not the bare cache.* A fresh push
    lands on `origin`; the bare cache only learns the new tip on its next
    `fetchCache` of that branch, so "branch tip present in the bare cache" can be
    **false immediately after a successful push** and would wrongly block (or, if
    skipped, evict before the work is recoverable). The correct gate is **"the
    tip is on `origin`"** (a recoverable state — `evicted → hot` re-clones from
    the cache, which `ensureBareCache` refreshes from `origin`). If the push
    fails (offline / no GitHub auth), **do not evict** — leave the session at
    `light` so the local commit survives on disk.

**Three ways the wipe used to run against unrecoverable work (planning#296).** The
guard above was implemented as *auto-commit, and if that returned a hash, push* —
which quietly assumed a null hash means "nothing to preserve" and a clean tree
means "durable". Neither holds:

1. **A refused commit is not a clean tree.** `GitManager.autoCommit` returns
   `commitHash: null` from **three** paths — an unresolved conflict/rebase,
   "nothing to commit", and a docs/213 secret-scanner refusal. Two of those are
   *normal returns, not throws*, so they fell straight past the `if (commitHash)`
   gate into the wipe, destroying uncommitted work with no reflog entry — the
   exact loss the surrounding `catch` exists to prevent, and worst in the
   mid-rebase case, the state a user can least reconstruct. The wipe is now gated
   on **the tree being clean after the remediation attempt**, not on the returned
   hash. That single re-check is deliberately cause-agnostic: both refusals leave
   the tree dirty (the secret path `git reset`s to unstage) while
   nothing-to-commit leaves it clean, so it separates safe from unsafe and covers
   any future refusal path — or a commit hook that leaves the tree dirty behind a
   *successful* commit — by construction.
2. **A clean tree is not a quiet repo.** An interactive rebase stopped at an
   `edit`/`exec` step, or a conflict-free merge awaiting its commit, has nothing
   uncommitted — so step 1 short-circuits, `autoCommit` is never called, and its
   conflict branch never fires — while the in-flight commits and recovery state
   live only in `.git`. Checked explicitly
   (`isRebaseInProgress` / `isMergeOrSequencerInProgress`).
3. **A clean tree is not a durable branch.** The push only ran when *this pass*
   had just created a commit. A commit made on an earlier pass whose push failed
   leaves the tree clean, so the next pass sailed through and wiped a commit that
   existed nowhere else. The tip check (`tipIsOnOrigin`: is HEAD contained in
   `refs/remotes/origin/<branch>`?) now runs **unconditionally** before the wipe,
   pushing when it isn't and blocking when that push fails. It fails toward
   pushing — an unresolvable remote ref (never pushed, pruned, no `origin` at
   all) counts as not durable. **Consequence: a session with no remote is never
   auto-evicted**, since nothing could ever restore it — which is what
   `archiveSession` has always done for a repo-less workspace, so the automatic
   ladder now matches the explicit one.
   Both the check and the push key off the **checked-out** branch
   (`currentBranchOrNull`), never `session.branch`: `GitManager.push` pushes the
   *named local branch*, so on a detached HEAD — or a row whose branch drifted
   from the checkout — pushing `session.branch` reports "Everything up-to-date"
   while HEAD's commits stay local. That is a green push proving nothing,
   followed by a wipe. A detached HEAD has no branch to push at all and is
   therefore never evictable.
   The tip question is answered from the **local remote-tracking ref, not a live
   `ls-remote`**, deliberately: the tracking ref records what this clone pushed
   (the thing at risk) and needs no network or credentials on a janitor pass,
   and a live query would be actively wrong for the ladder's most common
   eviction — a merged session whose branch GitHub auto-deleted has no remote
   branch left even though its commits are safely in the base, so `ls-remote`
   would pin every merged session forever. Residual risk: a branch force-pushed
   away behind a stale tracking ref, which loses commits that were pushed once.

See [Blocked eviction](#blocked-eviction-shi-294) for what happens to a session
that fails any of the three.
- **Breadcrumb guards** — not a parent with live children, not an un-merged
  child. Preserve existing logic (`services/session.ts:441-453`).

### Blocked eviction (planning#296)

A session whose uncommitted work cannot be made durable is **not reclaimable**,
and the ladder says so rather than reclaiming it anyway. That is the whole
decision; the rest of this section is why it doesn't turn into a disk outage.

**The tension.** The obvious guard — "refused commit ⇒ stay at `light`" — makes a
session with a secret in its tree, or a half-finished rebase, permanently
un-evictable. Under disk pressure the janitor would then walk past it forever,
trading a rare unrecoverable data loss for a slow, silent outage. So a bare
guard is not enough; the blocked state needs a bound and an exit.

**What we do instead, in the order that matters:**

1. **Never wipe the irreplaceable half.** Uncommitted edits have no reflog entry
   and no remote copy. Nothing in the disk ladder is worth that, so the checkout
   stays and the session stays at `light`.
2. **Still reclaim the regenerable half.** The blocked rung drops the session's
   `overlay/` upper — the docs/183 install-delta cache — which eviction would
   have deleted anyway and which a restore re-installs
   (`reclaimBlockedSessionCaches`). A blocked session therefore holds only its
   source checkout, not its dependency tree, so the pin is bounded to the bytes
   that are actually irreplaceable. The `light` rung deliberately does *not* do
   this: it is the cheap, reversible tier, and a session sitting there normally
   is expected to restore fast.
   **The `.install-done` marker goes with the upper**, in the same function, not
   at the call site. Dropping the upper alone is *not* self-announcing: the dep
   dir remounts over the shared rolling base, whose lower is usually populated,
   so the present-but-EMPTY contradiction check (`overlay-dep-check.ts`) does not
   fire and the marker would skip `agent.install` — leaving the session with the
   base's dependencies and none of its own. Same unlink `claim-session.ts` does
   when it hands a clone to a new session. The marker is removed **first**, and
   its path resolved through `sessionStateDirForWorkspace` *inside* the try: a
   half-failure must land on "no marker, deps present" (a harmless extra
   reinstall) rather than the reverse, and an unrecognized layout must fail
   closed — if the marker can't be located, the deps it describes aren't touched.
3. **Make the pin visible and actionable.** A session pinned at `light` is
   otherwise invisible — it is idle, nothing is attached to it, and the only
   trace is an orchestrator log line nobody reads. The rung appends a persisted
   `system_notice` (warn) to the session's own transcript naming the cause
   (redacted secret findings, or the conflicted paths / in-progress rebase), that
   the work is safe, and what unblocks it. Persisted, not emit-only: it must
   still be there when the user next opens the session, which is the only moment
   it can be acted on (CLAUDE.md — *chat transcript content MUST be persisted*).
   Emitted once per session per orchestrator process (`notifiedEvictBlocked`), so
   the hourly pass doesn't append a row an hour.

The exit from the blocked state is the user's next turn: fixing the secret or
resolving the conflict lets the ordinary auto-commit land, and the next pass
evicts normally. Every pass re-attempts, so nothing has to be re-armed.

**Rejected:**

- **Commit the work to a rescue ref / stash instead of blocking.** The secret
  scanner refuses precisely to keep a credential out of git history; a rescue
  commit puts it back, and pushing one publishes it. Non-negotiable.
- **Bounded retries, then wipe anyway.** Any escalation that ends in a wipe is
  the original bug on a timer. The retry budget would expire exactly in the case
  the guard exists for (a user away for a fortnight).
- **Copy the checkout somewhere else, then wipe.** Moves the bytes without
  reclaiming them, adds a second copy of a secret-bearing tree, and needs its own
  lifecycle. All cost, no reclaim.
- **Treat any null hash as blocking.** Would pin sessions whose commit returned
  null because there was genuinely *nothing to commit* — a real state on a race
  between the pre-check and the commit, and safe to wipe.

Outcome accounting: `TierEscalationResult.evictBlockedByDirty` (the commit was
refused) is distinct from `evictBlockedByPush` (the tip isn't on `origin` and
couldn't be pushed). Both keep the checkout and both drop the caches — "push
failed" and "there is no remote" are indistinguishable from here, and the second
is permanent. They differ only in the notice: the refused-commit case posts one,
because it names something the user can fix; a push failure is usually a
transient outage that the next pass clears, and warning on it would post a row
into every idle session during a GitHub blip.

**Known limitation — ignored files are outside this guarantee.** `git status`
does not see gitignored files, so a session whose only uncommitted content is,
say, an ignored `.env` reads as clean and is evicted. Nothing git-shaped can fix
that (an ignored file can never be committed or pushed), and it is why durable
scratch has its own home: `/persist` (docs/217) and `uploads/` are siblings of
the checkout and survive every reclaim path.

**An already-missing checkout is recorded, not skipped.** A `light` row whose
workspace is gone used to throw on the first git question and return `skipped`
forever — while activation's `light → hot` shortcut skips
`restoreSessionWorkspace` (`route-registry.ts`), so the container bind-mount
404s in the planning#181 loop. The rung now stats the dir first and, when a remote
exists to re-clone from, records the truth (`evicted`), which routes the next
activation through restore. With no remote it stays put — unrecoverable either
way, so there's nothing to gain by asserting a lie.

**Adjacent, not fully fixed here:** the descend guards are evaluated before the
pacing delay and the git/network work, so a user activating a session during that
window races the pass. Both destructive steps — the wipe and the blocked-path
cache reclaim — now re-read the row and re-run `canAutoDescend` immediately
before acting, which closes the seconds-long part of the window. It is still not
a lifecycle reservation: a genuine fix would hold an eviction/activation lease
across remediation, teardown and removal.

### Proposed constants (tunable; co-locate with `MAX_MERGED_SESSIONS_PER_REPO`)

| Constant | Meaning | Proposed default |
|---|---|---|
| `maxIdleContainers` | container-stop cap (exists, `docs/063`) | 5 |
| `DiskLadderThresholds.lightAfterMs` (`DISK_IDLE_LIGHT_MS`) | idle before `hot → light` (janitor) | 24 h |
| `DiskLadderThresholds.evictUnmergedAfterMs` (`DISK_IDLE_EVICT_MS`) | idle before `light → evicted`, **unmerged** (janitor) | 14 d |
| `DiskLadderThresholds.evictMergedAfterMs` (`DISK_IDLE_EVICT_MERGED_MS`) | idle before `light → evicted`, **merged PR** (janitor) | 2 d (`172800000`) |
| _ordering invariant_ | `lightAfterMs ≤ evictMergedAfterMs ≤ evictUnmergedAfterMs`, asserted at startup (planning#199) | — |
| `DISK_FREE_LOW_PCT` / `DISK_FREE_HIGH_PCT` | disk-pressure watermarks as **fractions of total disk** (portable) | `0.10` / `0.20` (prod) |
| `DISK_FREE_LOW_BYTES` / `DISK_FREE_HIGH_BYTES` | absolute-byte watermarks; **take precedence** over the `_PCT` pair when set | unset |
| `DISK_ESCALATION_INTERVAL_MS` | period of the standalone escalation timer (issue #1049) | 1 h (`3600000`) |
| `DISK_JANITOR_COLD_ARTIFACT_RETENTION_DAYS` (`COLD_ARTIFACT_RETENTION_DAYS`) | single cold-artifact retention: archived-workspace crash-recovery backstop **+** cold caches (repo/dep/pnpm/repo-memory) (planning#199, replaces the two coincidental 30d knobs) | 30 d |
| `DISK_JANITOR_PACE_MS` | pause between each destructive janitor op (volume/network rm, branch delete, cache/workspace/nm-store rm) so the fire-and-forget startup sweep drips out instead of bursting `docker` spawns + git pushes that contend with a concurrent agent start | `500` |
| `DISK_ESCALATION_PACE_MS` | pause between each **age-based** tier descent (same anti-contention goal). **Not** applied to the disk-pressure LRU descent — when the box is critically low and starts are already failing, fast reclaim is the point | `500` |

**Throttling, not deferral, is what keeps a just-restarted box responsive.** The
startup janitor and the boot escalation pass are already fire-and-forget (never
awaited before `app.listen()`), so nothing structurally blocks an agent on them.
The lag was *resource contention*: a burst of `docker volume/network rm`, `git
push --delete` (orphan-branch sweep), and `docker compose down` all firing at
boot and saturating the Docker daemon + bare-cache git layer that agent
container creation also needs. Deferring the sweep would only *relocate* that
spike to a later, more disruptive mid-session moment; pacing each op flattens it
so *when* it runs stops mattering. The disk-pressure emergency descent is
exempt by design — it only fires when the disk is critically low and is the one
case where fast reclaim is correct.

Container stop is governed by the existing `maxIdleContainers` cap, not a time
threshold, so there is no `IDLE_STOP` constant.

---

## Part 3 — Restore must be based on fresh `main`

When a session is selected and needs rehydration:

- **From `light`:** reinstall dependencies (`agent.install`, or restore from
  dep-cache). Keep the existing checkout, branch, and uncommitted edits. Fast and
  non-destructive — nothing else changes.
- **From `evicted`:** re-clone from the bare cache (today's `unarchiveSession`
  path, `services/session.ts:139-207`). **This path must guarantee the restored
  workspace is cut from up-to-date `origin/<defaultBranch>`, not a frozen cache
  snapshot.** Concretely:
  - Force a **fresh fetch** before cloning. The call site already exists —
    `unarchiveSession` calls `cacheGit.fetchCache()` before `cloneFromCache`
    (`services/session.ts:173-174`); the only change is passing `ttlMs = 0` so the
    60s TTL can't skip it. The enforceable contract is **"the fetch actually ran
    (TTL bypassed) and did not error"** — *not* "HEAD advanced." An unchanged HEAD
    is the normal, correct case when `origin/main` simply hasn't moved since the
    last fetch; asserting advancement would spuriously fail restores on a quiet
    repo. (`fetchCache` already *logs* `advanced`/`unchanged` at
    `repo-git.ts:175-183` — keep it as a log, not an assertion.)
  - Base the new branch on the **freshly fetched** `origin/<defaultBranch>`
    (`getDefaultBranch` → `origin/main`), which is exactly the right base for a
    follow-up PR off a merged session.
  - This builds on [[157-session-branch-stale-from-main]] (the refspec fix that
    lets `fetch --all` actually advance `refs/heads/main`). 157 fixed *session
    create*; this doc extends the same guarantee to *restore*, which currently
    relies on a possibly-skipped TTL fetch.

Surfacing / failure handling: if the `fetchCache(0)` fails (offline / GitHub
down), restore **must fall through to clone-from-cache** with a **logged,
user-visible** staleness warning — not abort the restore. Note the current
retry loop (`services/session.ts:171-183`) wraps `fetchCache` + `cloneFromCache`
together and only retries on clone/lock errors; a thrown `fetchCache(0)` there
would be retried 3× and then rethrown, aborting restore. The implementation must
separate the two: a failed fetch is caught and downgraded to "serve cached
`main` + warn," while clone failures keep their retry. Same principle as 157's
"surface staleness in bootstrap."

## Part 5 — User-initiated archiving clears the same durability check (2026-09)

The ladder's `light → evicted` step has always refused to wipe a checkout whose
work is on no remote (`blocked-by-push` / `blocked-by-dirty`). Archiving — the
*user's* route to the same irreversible deletion — did not ask at all: it called
`reclaimRegenerableSessionDirs` for any session with a `remoteUrl`, on the
reasoning that the bare cache plus the unarchive flow re-create the checkout.
They re-create what reached the **remote**. Unpushed commits were gone.

The rule now lives once, in `checkout-durability.ts` (`ensureCheckoutDurable`,
plus `ensureBranchTipOnOrigin` for the committed half alone), and both the
eviction pass and `archiveSession` run it:

- **Archive pushes first.** Auto-commit, then push; almost every session is
  durable by the time anyone archives it, so nothing changes for them.
- **A checkout that cannot be pushed is kept, and the session is archived at
  tier `light`, not `evicted`.** The tier is not a new state — it says exactly
  what is true (checkout present, dep caches dropped) — and it is what keeps the
  session in `escalateDiskTiers`' candidate set, so the pass revisits it and
  reclaims the space itself once the branch is safe.
- **A tree git refuses to commit is retained too**, with no "those are only
  working-tree changes" exception. An unresolved merge holds `MERGE_HEAD`, whose
  side of the merge is routinely local-only commits that pushing the current
  branch would not save — so the simple reading is also the safe one. The
  `unreadable` evict-blocked notice, which used to offer archiving as the way to
  free that space, says so now.
- **"Cannot tell" never authorises deletion**: an unreadable workspace, a git
  call that throws, or a check past its 20 s budget all keep the checkout.
- **Restore no longer undoes this.** `unarchiveSession` replaces the checkout
  with a fresh clone on a new branch; when the existing one cannot be made
  durable it now restores **in place** instead, touching *nothing* in git. Not
  even a new branch: `git checkout -b` clears `MERGE_HEAD` and the rest of the
  branch state, turning an unfinished merge into conflicted files that can no
  longer be aborted or completed as one, and a branch created mid-rebase
  abandons the rebase. The session opens as it was left, on its own branch, and
  finishing or discarding that work is the user's call. It is unarchived to
  `hot` *before* the slow work starts, so the eviction pass — which knows about
  runners, viewers and pins, not about an HTTP restore — cannot act on the
  `light` row underneath it.
- The boot-only `sweepArchivedWorkspaces` runs the same check, since age does
  not make unpushed commits recoverable.

Why this mattered beyond the lost bytes: `pr-status-poller` deliberately
re-admits an archived session that still has a managed auto-merge armed, and
with the checkout absent every sync gate reads "cannot tell" as permission — so
ShipIt could merge a remote branch short of the session's last commits.

## Part 4 — Collapsible "Recently resolved" sub-section

The "Recently resolved" sub-section sinks merged/closed sessions to the bottom of
their repo group (Part 1). Two refinements, no new setting:

- **Cap raised 3 → 5** (`MAX_MERGED_SESSIONS_PER_REPO`). The "I merged a few in a
  row after a break and want to step back into one" moment routinely reaches past
  the last three. The cap is view-only (exceeding it just hides from the sidebar;
  the session stays reachable via search / All Sessions and via the pin / reopen
  exemptions), so a higher cap costs nothing.
- **Per-repo collapse, expanded by default, remembered.** The sub-header is a
  toggle. Default is *expanded* (the feature exists for quick access to the thing
  you just merged — collapsing by default would fight that for the common 1–2 repo
  user). The clutter case is the multi-repo user with many resolved rows; they
  collapse a noisy repo's list **once** and it sticks. Because the cap — and thus
  the sub-section — is *per repo*, the per-repo collapse doubles as the per-repo
  control a numeric "how many to show" setting would have given, without a knob.

UI: the collapse caret hugs the "Recently resolved" label (not the right gutter)
so it reads as part of the section title rather than echoing the repo header's own
left caret one indent up; the whole row is the hit target. Variants explored in
`mocks/resolved-collapse-placement.html` (chosen: caret-next-to-text). State lives
in `repo-store` (`collapsedResolved: Set<repoUrl>`), persisted to localStorage
(`shipit-collapsed-resolved`), mirroring `collapsedRepos`. Absence = expanded.

Key files: `SessionGroup.tsx` (`RepoGroup` resolved sub-header + render gate),
`SessionSidebar.tsx` (store wiring), `repo-store.ts` (`toggleResolvedCollapsed`),
`local-storage.ts` (`get/saveCollapsedResolved`), `sessions.ts` (the cap constant).

---

## Data model changes

- **`diskTier` column** on the session row: `'hot' | 'light' | 'evicted'`,
  default `'hot'`. Replaces the disk meaning of `archived`.
- **`userArchived` column**: boolean, the explicit user "hide this" action.
  Replaces the visibility meaning of `archived`.
- **`lastViewedAt` column**: ISO timestamp bumped on viewer attach; read *only*
  by the disk-idle ladder (see Part 2). Never read by the listing predicate.
- `SessionInfo` (`domain-types.ts:64`) gains `diskTier`, `userArchived`,
  `lastViewedAt`; `archived?` is kept read-only/derived until clients migrate.

### `archived` is two meanings — split every consumer deliberately

Today `archived` is read with *two different intents*. A single derivation
formula (`diskTier === 'evicted' && userArchived`) is **wrong** because some
callers mean "hidden from the user" and others mean "workspace not on disk." Each
consumer must be reassigned explicitly:

| Caller | Current meaning | New predicate |
|---|---|---|
| `list()` filter (`sessions.ts:72`) | hidden | `visibleInSidebar` (Part 1) |
| `findAllByRemoteUrl` cache-retention (`services/session.ts:331`) | repo still referenced | **must count `evicted` sessions** as live refs — they restore via the cache. Drop the `archived = 0` filter here, or it deletes the bare cache out from under a restorable session. |
| `listMergedNotArchived[ByRemoteUrl]` (`sessions.ts:206,217`) | merged + still shown | `merged_at IS NOT NULL AND NOT userArchived` |
| `unarchiveSession` precondition (`services/session.ts:136`) | is restorable | `diskTier === 'evicted' OR userArchived` |
| child-spawn guards (`child-sessions.ts:148,476,632`) | parent/child retired | `userArchived` (an `evicted`-but-listed session can still spawn) |
| headless guard (`headless-sessions.ts:91`) | session gone | `userArchived` |
| settings/title/startup (`settings.ts:329`, `startup-tasks.ts:167`) | active | `!userArchived` |

The breadcrumb guards in `markMergedAndPruneExcess` (`services/session.ts:441-453`)
are unaffected — they gate the *listing* prune, which no longer touches disk.

### Migration (auto-archive vs user-archive can't be perfectly told apart)

Today a single `archived = 1` is written by **both** explicit user-archive **and**
the auto-prune in `markMergedAndPruneExcess` (`services/session.ts:454`); the
schema records no discriminator. Mapping *all* `archived = 1 → userArchived = 1`
is wrong: it would permanently hide every auto-pruned merged session (the one
state that force-removes from the sidebar regardless of activity), so reopening
one could never return it to Active.

Use the one fact we *do* know — **auto-prune only ever archives merged sessions**
(it iterates `listMergedNotArchivedByRemoteUrl`):

- `archived = 1 AND merged_at IS NULL` → **definitely** user-archived (auto never
  touches unmerged) → `userArchived = 1, diskTier = 'evicted'`.
- `archived = 1 AND merged_at IS NOT NULL` → **ambiguous** (auto-pruned, or a user
  who hid a merged session). Default to `userArchived = 0, diskTier = 'evicted'`
  so it follows the listing predicate: it stays out of the sidebar while idle
  (old merged, outside the top-N view cap → "Not listed"), but correctly returns
  to Active if reopened. This is the safe default — the worst case is a merged
  session the user *meant* to hide remains reachable from All Sessions, which is
  strictly better than stranding reopened work.
- `archived = 0` → `userArchived = 0, diskTier = 'hot'`.

---

## Why this honors the product principles

- **Inline / stay-on-surface (§1–2):** the sidebar reflects *where you work*, not
  *what GitHub did to a branch*. You never lose a session you're returning to.
- **No data-loss surprise:** demoting a session from the sidebar no longer
  destroys its workspace. Destruction is a separate, guarded, escalating process.
- **Restore fidelity:** `light` restores look like where you left; `evicted`
  restores are based on real, current `main`.

## Smallest first increment

If we land this in slices, the highest-value, lowest-risk first step is
**Part 1 + the `evicted` fetch-fresh fix**, with `diskTier` introduced but only
`hot`/`evicted` wired (i.e. today's two states renamed and decoupled):

1. Add `diskTier` / `userArchived`, migrate, flip `list()` to the activity
   predicate with `reopenedAfterMerge`.
2. Make `markMergedAndPruneExcess` a **listing** prune, not a disk prune — demote
   beyond the cap by listing only, and move disk eviction onto the idle ladder
   with the new guards.
3. Force-fresh fetch on the `evicted` restore path.

`light` (the soft tier) can follow as Part 2 once the decoupling is in place.

## Key files

- `src/server/orchestrator/sessions.ts` — `list()`, `listAll()`,
  schema/migration.
- `src/server/orchestrator/services/session.ts` — `archiveSession`,
  `unarchiveSession`, `markMergedAndDeleteRemoteBranch`; new tier transitions + guards.
- `src/server/orchestrator/checkout-durability.ts` — the one rule every path
  that deletes a checkout must clear (Part 5).
- `src/server/orchestrator/repo-git.ts` — `fetchCache` (TTL bypass on restore),
  `cloneFromCache`, `getDefaultBranch`, `readHead`.
- `src/server/orchestrator/disk-janitor.ts` — backstop sweep; align with tiers.
- `src/server/orchestrator/service-manager.ts` — volume drop for `light`.
- `src/client/components/SessionSidebar.tsx` — grouping (Active / Recently
  merged), restore-on-select affordance for non-`hot` sessions.
- `src/client/components/AllSessionsDialog.tsx` — unchanged surface for the
  long tail; reflect `diskTier`.
- `src/server/shared/types/domain-types.ts` — `SessionInfo` fields.

## Related

- [[157-session-branch-stale-from-main]] — refspec fix this doc extends to the
  restore path.
- `docs/042-archive-disk-cleanup` — the current archive + disk-janitor design
  this supersedes/extends.
- `docs/063-idle-container-cleanup` — container eviction, the first cleanup rung.
