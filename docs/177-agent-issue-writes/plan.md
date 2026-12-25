---
issue: planning#88
title: Agent issue writes — through the unified tracker interface, not MCP
description: Let the agent comment on, edit, re-status, and re-assign issues across all trackers via one ShipIt-brokered Tracker write interface, with a do-then-surface provenance card. Includes the cross-tracker status/assignee mapping.
---

# Agent issue writes

## What this decides

docs/175 gives the agent **read** access to issues through ShipIt's tracker
registry. This doc extends that to **writes** — commenting, editing title/
description, setting status, and setting assignee — and makes the load-bearing
architectural decision behind it:

> Issue writes go through **one ShipIt-brokered tracker interface**
> (`shipit issue comment`/`edit`/`status`/`assign`), implemented per-tracker as an
> in-house `Tracker` adapter method. They do **not** go through an external
> per-tracker MCP or a tracker-specific CLI (`gh issue`).

**Settled decisions** (confirmed with the user):

- **Gating: do-then-surface.** The agent writes immediately; an inline, persisted
  provenance card records the write with an undo affordance. No per-action modal.
- **v1 scope: comment + edit + status + assignee** — the full common-denominator
  write surface, including the cross-tracker status/assignee mapping designed
  below. (Issue *creation* stays out — see Out of scope.)
- **External MCPs: unchanged.** This design neither relies on nor prescribes the
  role of user-connected MCPs; ShipIt's existing MCP support stands as-is and
  this doc takes no position on it.

## Why not "MCP for Linear + `gh` for GitHub"

The tempting alternative is each tracker's "native" tooling: the Linear MCP for
Linear, `gh issue` for GitHub. We reject it for the unified interface. The
reasons, in order of weight:

### 1. Tracker coverage must not depend on a third-party MCP

This is the deciding argument. Whether a tracker *has* an MCP — and whether that
MCP is complete, well-maintained, and secure — is outside ShipIt's control. Jira
may ship a mediocre MCP; a self-hosted or internal tracker may ship none. If
writes are MCP-shaped, ShipIt's support for a tracker is hostage to someone
else's integration quality and release cadence.

Through the `Tracker` interface, adding a tracker's writes is a **bounded,
in-house adapter** — the same adapter that already does reads — that ShipIt owns,
tests, and gives uniform behavior: identical `TrackerIssue` shape, identical error
handling, the same untrusted-content provenance envelope (docs/176), the same
confirmation/visibility flow. **Coverage becomes a ShipIt decision, not an
ecosystem bet.**

### 2. Containment — the token must stay out of the container (docs/172)

ShipIt keeps the Linear token **orchestrator-side, never in the container** (the
same posture as the GitHub token, brokered by the `gh` shim). An in-container MCP
that writes needs that token *inside* the container, regressing exactly the
credential-isolation property docs/172 Gap 2-R protects, and talks straight to the
tracker API outside ShipIt's planned egress allowlist (Gap 1). A brokered write
keeps the token in the orchestrator **and** routes the mutation through ShipIt,
where it is observable and gateable. For a mutating, identity-attributed action,
brokered beats MCP decisively.

### 3. Consistency — one contract, not three inconsistencies

docs/175 already routes **reads** through the unified interface. MCP+`gh` would
make reads and writes use different mechanisms even for the *same* tracker, and
different trackers use different mechanisms. The unified write interface collapses
all of it — same surface, same behavior, regardless of backing tracker.

### 4. Visibility — ShipIt is the surface (§1/§2)

A write made via MCP is invisible to ShipIt: it can't render it in the Issues tab,
show a provenance card, or persist it to chat history. A brokered
`shipit issue comment` lets ShipIt render and persist "agent commented on TRACKER-28"
inline.

### Scope of the interface (and what stays outside it)

The unified interface covers the **common denominator the coding agent needs** —
read, comment, edit title/body, status, assignee — which maps across GitHub,
Linear, and a future Jira. Tracker-specific richness (Linear projects, cycles,
documents, sub-issues) is **out of scope for the interface**; this design does not
route it through ShipIt and takes no position on whether a user connects an
external MCP for it. That is deliberately left unchanged.

## Design

Extend the read-only `Tracker` interface with write methods, implement them per
adapter, and expose them through the `shipit issue` shim docs/175 introduces:

```
shipit issue comment <pointer> -b <body>
shipit issue edit    <pointer> [--title T] [--body B]
shipit issue status  <pointer> <state>
shipit issue assign  <pointer> <user|me|--none>
```

### Interface additions

```ts
interface Tracker {
  addComment(id: string, body: string): Promise<TrackerComment>;
  updateIssue(id: string, patch: { title?: string; description?: string }): Promise<TrackerIssue>;
  setStatus(id: string, status: string): Promise<TrackerIssue>;
  setAssignee(id: string, assignee: string | null): Promise<TrackerIssue>;
}
```

The transport already exists in both adapters — only the mutations are new:

- **Linear** (`trackers/linear/adapter.ts`): reuse `linearGraphql()` with
  `commentCreate`, `issueUpdate` (title/description/`stateId`/`assigneeId`).
- **GitHub** (`github-auth-issues.ts` already does `createIssue` via `fetchGitHub`):
  `POST issues/:n/comments`, `PATCH issues/:n` (title/body/state/assignees).

### Status mapping across trackers

Status is the genuinely hard part, because trackers model it differently:

| Tracker | Status model |
|---|---|
| GitHub | Binary `open`/`closed` (+ `state_reason`: completed / not_planned). No workflow states. |
| Linear | Team-defined workflow states, each carrying a normalized **type**: `triage`, `backlog`, `unstarted`, `started`, `completed`, `canceled`. State *names* are team-specific ("In Progress", "In Review", "Done"). |
| Jira (future) | Project workflow; you cannot set a status directly — you apply a valid **transition** from the current state. |

`TrackerIssue.status` already exposes `{ name, type }` (the read adapters normalize
into the six types). `setStatus(id, status)` accepts **either** a normalized type
**or** a native state name, and the adapter resolves it:

- **Normalized type** (portable, the common denominator): the agent passes e.g.
  `started` / `completed` / `canceled`. Each adapter maps it:
  - GitHub: `completed` → close (state_reason completed); `canceled` → close
    (not_planned); `started`/`unstarted`/`backlog`/`triage` → open. Lossy but
    deterministic.
  - Linear: pick the team's state whose `type` matches; if several share a type
    (e.g. two `started` states), choose the team's default for that type, and
    surface the alternatives (see error contract).
  - Jira: find a transition whose target status category matches the type and
    apply it.
- **Native name** (precise override): the agent passes the literal state, e.g.
  `"In Review"`. The adapter matches it against the tracker's available states /
  transitions.

**Discovery + error contract (makes this usable):** the read path
(`getIssue`) gains an optional `availableStatuses: { name, type }[]` so the agent
can pick a valid target up front; and a `setStatus` that fails on an unknown/
ambiguous value returns a structured error **listing the valid options** rather
than a bare 4xx, so the agent retries with a concrete name. This keeps the
common case one-shot (`status completed`) while making the precise case
self-correcting.

### Assignee mapping across trackers

Assignee needs **identity resolution** — the agent has a handle/name/email, the
tracker wants an internal id:

- `setAssignee(id, "me")` → the identity behind ShipIt's stored token. **Note the
  asymmetry:** the GitHub token is the *acting user's* own token, so `me` is that
  user. The Linear token is a **single deployment-wide personal API key**
  (`CredentialStore`, per `linear/adapter.ts`), so Linear `viewer`/`me` resolves
  to whoever issued that PAT — the same identity for *every* ShipIt user, not the
  acting user. See *Identity & attribution* below.
- `setAssignee(id, "<login|email|display name>")`:
  - GitHub: treat as a login; `PATCH issues/:n { assignees: [login] }` (must be a
    collaborator — surface GitHub's error if not).
  - Linear: resolve the string against workspace users (by displayName/email) to an
    `assigneeId`; on no/ambiguous match, return candidates (same error contract as
    status).
  - Jira (future): resolve to accountId.
- `setAssignee(id, null)` (`--none`) → unassign.

### Do-then-surface: the write provenance card

The agent calls the verb; the broker performs the write synchronously and returns
the result. ShipIt then **emits and persists a provenance card** in the transcript
— "Agent commented on github:owner/repo#1047", "set TRACKER-28 → In Review",
"assigned #42 to @alice" — with an **undo** affordance:

- **Undo is a reverse brokered write.** To make it possible, each write captures
  what it needs to revert: `addComment` returns the new comment id (undo =
  delete it); `updateIssue`/`setStatus`/`setAssignee` snapshot the **prior value**
  (the service reads the issue immediately before mutating) so undo restores it.
  The card carries that snapshot. **The assignee snapshot must capture the prior
  assignee's tracker-internal id** (GitHub login / Linear `assigneeId`) read from
  the raw API response — *not* `TrackerIssue.assignee` (which carries only
  `{ name, avatarUrl }`, no id). Undoing from the display name would re-run the
  same name→id resolution that `setAssignee` itself flags as ambiguous, so undo
  could mis-resolve or fail; replaying an exact id avoids that.
- **No pre-confirmation modal.** The card is the review surface, consistent with
  how ShipIt treats commits and PR creation (agent acts, card surfaces inline),
  not a per-action gate — which would be shell-shaped friction (§5).
- **Persisted, not emit-only.** "Agent commented on …" is transcript content, so
  it follows the `emitChatCard` + `PersistedMessage`-field pattern (CLAUDE.md
  "Chat transcript content MUST be persisted") and is idempotent-by-id so
  reconnect/reload never double-render or clobber an undone state.

**Identity & attribution.** Token isolation holds for both trackers (the token
stays orchestrator-side; only the result returns to the container). But
*attribution* differs and the card wording must not overstate it: a GitHub write
is made with the acting user's own token, so it is genuinely "the user's" action.
A **Linear** write is made with the deployment-wide PAT, so on Linear it is
attributed to the PAT owner — the same identity for all ShipIt users on the
deployment, not the acting user. The provenance card (and any audit text) should
therefore not claim per-user authorship for Linear writes; it should attribute
them to the ShipIt agent / workspace PAT. Closing this gap (true per-user Linear
attribution) would require per-user Linear auth, which is out of scope here and
noted as a limitation rather than solved. What marks a comment as an agent's on
either tracker is the text prefix ShipIt adds to it (docs/346-agent-comment-prefix).

This is the outward-action backstop in place of a pre-gate: every write is
visible, attributable, and reversible. It composes with docs/176 (so a write the
agent was *steered* into by malicious issue content is still surfaced and
undoable) and docs/172 (egress/token isolation).

### Write idempotency across crash/retry (planning#114)

The write relay (`handleWrite` in `api-routes-issues.ts`) must be **idempotent**
against turn resume/retry. When a turn crashes (exit 137 / OOM) and is retried —
or the agent CLI session is resumed — the tail `shipit issue …` shim re-executes
as a fresh subprocess and POSTs an identical write again. The original code minted
a fresh `randomUUID()` card and performed the real tracker write on *every*
invocation, so one retry loop posted ~12 duplicate comments to the same issue
(distinct cardIds + timestamps, no model reasoning between them) — the same
non-idempotent bug class PR #1287 fixed for the *permission* relay
(`permission-broker.ts` `openRequest()` keys on `toolUseId`).

The read card dedups via `runner.recordedCards`, but that is **turn-scoped**
(reset by `resetRunnerTurnState`) so it can't span the resume boundary — the
duplicates land in different turns. A stable `toolUseId` isn't available end to
end either: the shim is a plain Bash-invoked CLI with no tool-use id, and
`--resume` re-mints tool ids on replay. So `handleWrite` dedups on the write's
**content** — a `(sessionId, tracker, verb, issueId, sha256(content))` key — in a
**sliding 10-minute window** (`recentWrites`, app-lifetime closure in
`registerIssueRoutes`). A byte-identical write seen again within the window
short-circuits: no second tracker write, no second card; the original result
(including its `cardId`) is returned so the shim still sees `ok: true`. The window
slides on each hit so a sustained retry storm is fully absorbed, while a
genuinely distinct write (different content, or the same content after the window
quiesces) still gets its own write + card.

A write that **sets a value** (status, assignee, field edit, comment edit, label
edit) drops the finished writes of the same verb on the same target when it
finishes: after A and then B, an A is a new write, not a retry. A label rename drops
the edits of the new name too, so that a rename after a rename back is a new write. A
write whose card the user undid is not reused either. The cost: a crashed turn that
repeats both A and B writes both again and ends on the same value. Comments and
creates keep the plain window, because a repeat there would post twice.

`recentWrites` holds finished writes only. A second identical request that arrives
while the first is still running joins it through `writesInFlight` and gets the
same result, or the same error (`writeOnce`, shared with `handleLabelWrite`). A
failed write is in neither map once it settles, so a later retry writes. The two
requests share the error because the tracker can have accepted a write that
reported a failure, and an automatic second attempt could then post twice. An edit
of relations or links is never reused after it finishes, but it is shared while it
runs, so its key includes the relations and links. The join happens before the
session's runner is looked up, because after an orchestrator restart that lookup
can take seconds and two requests could otherwise miss each other. Regression
coverage:
`integration_tests/agent-issue-write-idempotency.test.ts`.

### Brokering path (same shape as docs/175 reads)

`shipit issue comment` → worker `/agent-ops/issue/comment` (allowlisted, injects
trusted `SESSION_ID`) → orchestrator `POST /api/sessions/:id/issue/comment` →
`commentOnIssueForTracker()` service → `TrackerRegistry.get(tracker).addComment()`.
Token stays in `CredentialStore`; only the result (and the undo snapshot) returns
to the container.

## Out of scope

- **Creating issues** — stays human-gated via the bug-filing review card
  (docs/164). This doc updates issues the work already concerns; it does not file
  new ones.
- **Tracker-specific richness** (projects, cycles, documents, sub-issues) — not
  routed through the interface; external MCP support is unchanged and unprescribed.
- **Injection hardening of content the agent reads before writing** — docs/176.

## Implementation notes

- **Builds on the docs/175 read path (landed separately on `main`).** docs/175's
  read slice — `src/server/shared/issue-ref.ts` (`parseIssueRef`), `shipit issue
  view/list`, the `/agent-ops/issue/{view,list}` relay, the session-scoped read
  routes, and `getIssueForTracker` — landed independently on `main`; this PR was
  rebased onto it and adds **only the writes** on top of that foundation (the
  write methods on the `Tracker` interface + adapters, the write services +
  `undoIssueWrite`, the `/issue/{comment,edit,status,assign}` routes + relay, the
  write shim verbs, and the provenance card). Writes reuse the read path's
  `getIssue` to snapshot prior state for undo and `parseIssueRef` for pointer
  resolution.
- **GitHub write calls live in `trackers/github/adapter.ts`, not
  `github-auth-issues.ts`.** The adapter already injects `fetchImpl` (so reads
  and writes are testable against a fake) using the same headers as
  `fetchGitHub`; `github-auth-issues.ts` uses the un-injectable global `fetch`
  and stays as-is for the bug-filing `createIssue`.
- **Undo transport:** the card's Undo button sends a `undo_issue_write` WS
  message → `ws-handlers/issue-write-handlers.ts`, which reads the persisted
  card (`findIssueWriteCard`), runs `undoIssueWrite`, and patches the card
  (undoing → undone / failed) through the shared `persistCardTransition`
  primitive. A bare `updateIssueWriteCard` DB patch would be clobbered if the
  user clicks Undo while the card's proposing turn is still in flight — that
  turn's finalize rebuilds from the stale `recordedCards` snapshot and reverts
  the undo. `persistCardTransition` patches the recorded card in place while the
  turn runs (falling back to the DB patch once finalized), so the undo state
  survives a switch/reload either way. The prior assignee's internal id is
  surfaced on the read type as `TrackerIssue.assigneeId` (populated from the raw
  API node), so the snapshot captures an exact id rather than the display name.

## Extension — labels + priority on create/edit (planning#94)

`create`/`edit` originally carried only title/body. planning#94 adds two attribute
flags, tracker-neutral but explicit about per-tracker capability:

- **`--label NAME`** (repeatable / comma-separated) on both `create` and `edit`.
  Resolved against the tracker's **existing** labels by name (case-insensitive):
  Linear via `issueLabels` → `labelIds`, GitHub via `GET .../labels` (GitHub's
  write API would otherwise auto-create an unknown name). An unknown/ambiguous
  name is **rejected** with the candidate list (`TrackerResolutionError`,
  `kind: "label"` → 422) — same contract as assignee resolution — so a typo can't
  spawn a stray label. On `edit` labels are **additive**: the service merges the
  requested names into the issue's existing set (the adapter `updateIssue` is a
  wholesale replace, so the service passes the merged set); undo restores the
  prior set by replacing back to it.
- **`--priority P`** on both verbs. **Linear-native**: `resolveLinearPriority`
  maps `urgent|high|medium|low|none` (or a native name) to Linear's numeric
  field. **GitHub has no priority field**, so `--priority` is **rejected** there
  (shim-side before the round-trip, and a server-side backstop in the GitHub
  adapter) rather than silently no-oped — the honest option (a) from the issue,
  with `--label 'priority: high'` suggested as the label-convention alternative.

The do-then-surface card reflects the applied labels/priority (folded into the
write `summary`), `--json` returns the resolved `labels` + `priority`, and the
`edit` undo snapshot gains `previousLabels` / `previousPriority`. `TrackerIssue`
gains an optional `labels: string[]` populated by both adapters.

## Extension — `--parent` for sub-issue nesting (planning#208)

The read model (docs/206) surfaces `parentId` / `parentIdentifier`, but the write
surface had no way to *set* them — building an umbrella issue with children meant
dropping into the Linear UI. planning#208 adds **`--parent <pointer>`** on both
`create` and `edit`, tracker-neutral in shape but Linear-only in capability:

- The value is the same tracker-neutral pointer everything else takes (a key like
  `planning#206` or a Linear issue URL); the shim resolves it to the parent's issue key
  via `parseIssueRef`. The Linear adapter resolves that key → the parent's UUID
  (`resolveUuid`) and sets `parentId` on the `issueCreate` / `issueUpdate` input.
- **Linear-only.** **GitHub issues are flat** (no parent/sub-issue relation), so
  `--parent` is **rejected** there — shim-side before the round-trip, and a
  server-side backstop in the GitHub adapter (`rejectParent`, `kind: "parent"` →
  422), mirroring `--priority`. Never silently dropped.
- **Detach via `--parent none`** (also `null`/`detach`) on `edit` — sends
  `parent: null` → `parentId: null`, consistent with `assign --none`. On `create`
  a detach sentinel is a no-op (a new issue has no prior parent), so the shim
  doesn't forward it.
- **Additive/idempotent**, and `edit` undo restores the prior relation: the
  snapshot gains `previousParentId` (the prior parent's internal id, or `null`
  when top-level), and undo re-parents to it verbatim (resolving the UUID) or
  detaches back when there was none.

`--json` on a write also returns the resolved `parent` (the parent identifier),
folded alongside `labels`/`priority`. The `IssueWriteUndo` `edit` variant carries
`previousParentId?: string | null`.

## Extension — `comment edit` (planning#88)

A comment used to be write-once. `shipit issue comment` posted one and nothing
took it back, so an agent that posted a wrong or stale comment could only post
another saying to ignore the first — which matters because `CLAUDE.md` has agents
commenting on every design-doc update, so the mistakes accumulated in the surface
meant to be read.

```
shipit issue comment edit <reference> --comment <id> -b BODY [--tracker NAME] [--json]
```

**Why now.** docs/247's Linear → shipit-planning migration replays 1,344
comments, and comments were the one thing it writes that could not be corrected
afterwards — issue bodies stay editable, comments did not. That is not a
*blocker* (docs/247's pilot gate catches a bad format for the cost of reading a
single issue, far cheaper than re-driving 1,344 writes), but edit removes the
one-way door behind that gate. An earlier draft dismissed edit as useless
insurance because re-editing every comment costs another full pass; that argument
does not survive the migration's actual constraint, which is that **wall-clock is
free** — the copy can run unattended overnight, so a second pass is a real remedy.

### Addressing a comment: reference **and** id

The verb takes the issue reference *plus* `--comment <id>`, rather than the
comment id alone. A comment id is **backend-global** on both trackers, so the
reference is what names the destination (the rule every other operation follows)
and what scopes the id — and the pairing is then something the adapter can
*check*, closing the substitution hole a bare global id would open. It costs the
caller nothing: `shipit issue view <ref> --comments --json` already returns each
comment's `id` alongside the issue, so both ids come from one read.

### The authorship guard — decided: yes, and it is own-authorship

Editing a comment the agent did not write silently rewrites a human's words, and
both backends permit it with sufficient access. **ShipIt refuses it.** The
adapter compares the comment's author against the identity ShipIt writes as (the
acting user's GitHub token; the deployment's Linear PAT) and throws
`TrackerPermissionError` → **403** on a mismatch.

Three things settled the call. The value of the feature is entirely in fixing
*ShipIt's own* bad comments — nothing in the motivating cases wants to touch a
human's words, so the guard costs no capability anyone asked for. The
do-then-surface card is a weaker backstop here than elsewhere: an undo restores
the text, but only if a human reads the transcript and notices, and a rewritten
comment does not announce itself the way a new one does. And it is exactly the
concern that keeps `delete` out of scope — the answer legitimately *could* have
differed for edit (it is reversible where delete is not), but reversibility
addresses the recovery, not the intrusion.

The guard is **own-authorship**, not agent-authorship: ShipIt cannot distinguish
a comment its agent posted from one the same identity posted through the tracker
UI, and does not need to. On GitHub that identity is the acting user, so "your
own comment" is the honest reading. On Linear it is the deployment-wide PAT
owner, so an agent can edit what any ShipIt agent on that deployment posted but
never a human member's comment — which is the property that matters. This is the
same PAT asymmetry *Identity & attribution* above describes, applied to a guard
rather than to a card's wording.

Two further guards ride along, both enforced in the adapter (server-side, so a
direct relay POST cannot bypass them): the comment must belong to the named
issue, and on Linear that issue must belong to the declared team
(`assertOwnTeam`, the check `deleteComment` already applies).

### Undo, and the dedup key

Undo restores the previous body — the symmetric reverse write, matching the
existing `edit` snapshot pattern. The prior body is returned by
`Tracker.updateComment` itself rather than fetched separately: the adapter must
read the comment anyway to run the guards, so the snapshot comes off the same
response the checks ran against and costs no extra round-trip.

`handleWrite`'s dedup key is session + tracker + verb + `issueId` + hash(content),
and a comment edit is scoped to a **comment**, not an issue. The comment id
therefore has a slot of its own (`part`) rather than
the `issueId` slot, which stays the issue because it doubles as the card's undo
target. Keying on the issue alone would collapse two edits to *different*
comments on the same issue — silently dropping the second and returning the
first's card as if it had succeeded, leaving a comment un-fixed with nothing to
show for it. Replay of the *same* edit is still absorbed (planning#114). Pinned by
`agent-issue-write-idempotency.test.ts`.

The card is a distinct verb (`comment-edit`, "Edited a comment on …") rather than
a reuse of `comment`, because a rewrite is not a new comment and its undo is a
different operation. Its second line shows the **new** body; the prior text is
one Undo click away, and two clamped blockquotes would not fit the two-line card.

## Extension — `label edit` (planning#88)

`label create` (docs/230) was the only label verb, and it refuses a name that
already exists in any casing. With no edit and no delete, and Undo reaching only
the most recent write, **a label that existed with the wrong color or casing was
permanently wrong through ShipIt.** docs/247 hit this for real: `Feature` and
`priority: high` were minted grey by an earlier reachability probe that passed no
`--color`, and Linear's `Bug` collided with GitHub's default lowercase `bug` —
the corpus's two most-used labels, 147 issues between them, and nothing in the
product could fix them.

```
shipit issue label edit --tracker NAME --name NAME [--new-name NAME] [--color '#rrggbb'] [--description TEXT] [--json]
```

`--name` selects the label (matched **case-insensitively**, which is what makes a
mis-cased label reachable at all); at least one of `--new-name` / `--color` /
`--description` says what to change. Like `label create` it names its destination
(req 13) and is do-then-surface, with a `label-edit` provenance card whose Undo
restores the prior values.

### Rename is in scope — it is not a re-labeling

The open question was whether renaming belonged here at all, on the grounds that
a recolor is invisible to every issue carrying the label while a rename "silently
re-labels" them. That framing turns out not to survive contact with either
backend: **both rename in place** (`PATCH /repos/:o/:r/labels/{name}` with
`new_name`; Linear's `issueLabelUpdate`). No association is created or destroyed
— the same label displays a different string. So the blast radius is "147 issues
now show `Bug` instead of `bug`", which is precisely the intent, and the reverse
write is exactly symmetric: rename back, again touching nothing else.

It also isn't a new capability. Both trackers let a human rename, recolor and
delete labels from their own UI; what was missing was doing it inside ShipIt
(§1/§2 — docs/230 made this same argument for `create`). And the motivating
incident *requires* rename: a casing collision has no other fix.

Two guards keep it honest. Renaming onto a name a **different** label already
holds is refused with a 409 rather than merged — neither backend merges cleanly,
and a silent merge is the one outcome no undo could reverse. A casing-only
rename (`bug` → `Bug`) is the label itself, not a collision, so it is allowed.
And an edit that would change nothing is a 409 too, rather than a card whose Undo
restores what it already was.

### `label create` keeps failing on an existing name

Deliberately not update-if-different. `create` is reachable from
`--create-missing-labels`, where the name comes from a `--label` value that may
be a typo; a create that quietly repainted a live label carried by 147 issues is
the worst outcome a typo could have. Failing keeps the typo protection planning#94
established, and the rejection is no longer a dead end — it now names `label
edit`. Correcting a label is a deliberate act, so it gets a deliberate verb.

### The dedup key, and what occupies the `issueId` slot

`handleWrite`'s key is session + tracker + verb + `issueId` + hash(content), and
a label write is not scoped to an issue at all. Both label verbs go through a
shared `handleLabelWrite` that keeps the same key shape, with the slot naming
**the label being written**: empty for a `create` (the label does not exist yet,
so its name rides in the hashed content alongside color and description) and the
target's name for an `edit` — the object being mutated, exactly as the slot holds
the issue for every issue verb. Keying an edit on anything shared would collapse
two edits to *different* labels into one, silently dropping the second and
returning the first's card as if it had succeeded — the trap `comment edit`
avoided by putting the comment id in its key. Replay of the same edit
is still absorbed (planning#114).

### Undo restores only what changed

The snapshot carries `previousName` / `previousColor` / `previousDescription`
for exactly the fields the write touched, plus `labelId` — the id **after** the
write, because on GitHub the name IS the id, so a rename moves it. A field the
edit never set is absent from the snapshot and is left alone by the undo rather
than being reset to a guess.

The Linear adapter re-reads the label's team before mutating and refuses another
team's (`assertOwnTeam`, the guard `deleteUnusedLabel` already applies) — a label
id is workspace-global, so the check lives in the adapter where a direct relay
POST cannot bypass it. A workspace-level label (no team) is reachable by every
team including the declared one, so it is left alone.

## Proposed — deleting a label

Still out of scope, and `label edit` does not change the answer — it removes most
of the pressure for one. Deleting is a genuinely destructive act on shared
config, and the asymmetry is worse than `comment delete`'s: re-creating the label
mints a fresh one that **no issue carries**, so "Undo" would restore the name and
silently lose every association. An Undo button that lies is worse than no
button. The honest escape hatch already exists and is a §3 case rather than a
gap: both trackers delete labels from their own UI, with a warning naming how
many issues it will be stripped from — a deliberate one-way act, taken with the
count in hand.

## Proposed — deleting a comment

Deliberately still out of scope, and it should not ride in on edit's
justification. `deleteComment` already exists on both adapters (reachable today
only through a write card's Undo), so it looks like the cheap half, but:

- **The id is backend-global.** docs/248's review had to add a team-ownership
  assertion to the Linear one precisely because a re-pointed name could hand it an
  id belonging to another team. `comment edit` now demonstrates the shape a guard
  would take (issue-belonging + own-authorship), so this is tractable — but it is
  a design decision, not a mechanical port.
- **Undo is asymmetric.** An edit undoes cleanly by restoring the previous body.
  A delete does not: re-posting the text mints a new comment with a new id, author
  and timestamp, so "undo" would be a visibly different object. That asymmetry
  needs to be stated in the card rather than papered over, and nobody has decided
  how.

With `comment edit` shipped, a wrong comment is already recoverable by rewriting
it, which removes most of the pressure for a delete.

## Key files

- `src/server/orchestrator/trackers/tracker.ts` — add write methods + `TrackerComment`, optional `availableStatuses` on read types; `updateComment` (planning#88) and `TrackerPermissionError` (a refusal, not a resolution failure → 403).
- `src/server/orchestrator/trackers/linear/adapter.ts` — `commentCreate`/`issueUpdate` + state/user resolution via `linearGraphql()`.
- `src/server/orchestrator/trackers/github/adapter.ts` — `addComment`/`deleteComment`/`updateIssue`/state/assignees via the adapter's injectable `fetchImpl` + `githubHeaders` (the `fetchGitHub` header pattern; testable against a fake). `github-auth-issues.ts` is unchanged — it keeps the global-`fetch` `createIssue` for bug-filing only.
- `src/server/orchestrator/services/issues.ts` — `commentOnIssueForTracker` / `updateIssueForTracker` / `setIssueStatusForTracker` / `setIssueAssigneeForTracker`, each snapshotting prior state for undo; `updateLabelForTracker` (planning#88) with the 404 / merge-409 / no-op-409 pre-checks.
- `src/server/orchestrator/api-routes-issues.ts` — session-scoped write routes; `handleLabelWrite` is the shared create/edit label path (runner + dedup + card), `emitLabelCard` mints both label verbs' cards.
- `src/server/session/agent-shim/shipit.ts` — `shipit issue comment`/`edit`/`status`/`assign`; `shipit-issue.ts`'s `handleIssueLabel` covers `label create`/`edit` and refuses `label delete` with the reason.
- `src/server/orchestrator/trackers/{linear,github}/adapter.ts` — `findLabel` (case-insensitive lookup carrying id + description) and `updateLabel` (rename in place; Linear re-reads the label's team and refuses another team's).
- `chat-card-persistence.ts`, `chat-history.ts`, `session-data.ts` — persist + rehydrate the write provenance card; wire undo.
- `src/client/components/visual-elements.ts` — `buildVisualElements` must include `issueWrite` in its `hasCardContent` allow-list. The provenance card rides on an empty-text, tool-less assistant message (the `issueWrite` field IS the content); if it isn't allow-listed, the grouping layer silently drops the message and the card never renders (regression fixed alongside docs/178's `compaction` card, which had the identical omission). Covered by `visual-elements.test.ts`.

## Related docs

- `docs/175-agent-issue-access/` — the read interface this extends.
- `docs/176-issue-content-injection-hardening/` — safe consumption of issue content the agent reads before acting.
- `docs/172-agent-containment/` — why the token stays out of the container (Gaps 1, 2-R).
- `docs/164-*` (bug-filing) — issue *creation* as a human-gated act.
- `docs/170-inline-tracker-issues/` — the read-only `Tracker` registry + adapters being extended.
- `docs/247-shipit-private-planning/` — the migration that wanted `comment edit`: it replays 1,344 comments, the one thing it writes that could not be corrected afterwards.
