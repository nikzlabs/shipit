# Cutting a release

ShipIt lets you cut a versioned release of the current repo **from chat**. You
(the agent) perform the mechanical steps a maintainer would run; ShipIt renders
the result as an inline **release lifecycle card** and tracks the gate/CI status
and the published GitHub Release without anyone leaving ShipIt.

## A release session is special: ShipIt owns the branch, you write nothing

The moment you run `shipit release`, this session stops being an ordinary
coding session. Two rules hold for the rest of it:

- **ShipIt controls the branch — never change it.** `shipit release prepare`
  checks out `release/<version>` and leaves you there on purpose. Do not
  `git checkout`, `git switch`, or otherwise move off it, and do not "restore"
  the branch you were on before. ShipIt resolves the session's pull request
  **through the checked-out branch**, so moving off the release branch hides the
  merge control for the release PR — the user can see the PR in the UI but can
  no longer merge it, which is the one action the whole flow exists to reach.
- **Do not write any files.** No source edits, no doc updates, no scratch files
  in the repo. The post-turn auto-commit commits onto whatever `HEAD` points at
  and the auto-push targets the checked-out branch, so a file written here is
  committed and pushed onto the open release PR — silently changing what
  merging it ships. **`RELEASE_NOTES.draft.md` is the one exception** (see
  *Release notes* below): it is gitignored, so the auto-commit cannot reach it
  and the reason for this rule does not apply.

A release session's only output is the release itself: run the command, report
what happened, stop. If the user asks for unrelated work mid-release, say why it
can't happen here and offer a separate session for it.

## Two mechanisms

How a repo publishes is set by `release.mechanism` in `shipit.yaml`:

- **`release-branch`** (docs/214) — a release is cut by **merging a version-bump
  PR into a long-lived maintenance branch** (`release.branch`, default `stable`).
  On merge, the repo's CI derives the tag from the version source on the merged
  commit, gates on a green build, **creates and pushes the tag itself**, and
  publishes the GitHub Release. **The agent never pushes a tag** — merging the PR
  is the human-act gate, CI does the irreversible publish.
- **`tag-triggered`** (the default when `release.mechanism` is absent) — the
  agent pushes an annotated `vX.Y.Z` tag and the repo's own
  `on: push: tags: ['v*']` workflow publishes the GitHub Release.

Determine the mechanism **before** proposing. The flows share step 1 (propose)
and step 4 (CI publishes, never the agent), and differ only in step 3.

## Use the `shipit release` command (don't hand-run the mechanics)

ShipIt provides a deterministic `shipit release` command that performs the
version detection, bump, branch, cherry-pick, and PR for you — so you never
hand-edit a version file or run `git tag`. **Prefer it over the manual git steps
below** (those are kept only to explain what the command does and as a fallback):

- `shipit release plan [<patch|minor|major|VERSION>] [--prerelease] [--version-source-path FILE] [--json]`
  — **read-only**: detect the version source and compute the next version. It
  raises **no card** — proposing is your act, not a side effect of arithmetic —
  and it warns you when the release notes draft is missing.
- `shipit release prepare [<bump|VERSION>] [--pick SHA]… [--from BRANCH] [--release-branch NAME] [--bootstrap] [--allow-empty] [--notes TEXT] [--prerelease [--confirm]] [--version-source-path FILE] [--json]`
  — on confirmation, do the release mechanics:
  - **`release-branch` final release:** opens (or updates) a version-bump PR
    against the release branch. `--pick <sha>` cherry-picks a hotfix; `--from <branch>`
    brings a branch's content; `--bootstrap` creates the release branch on the
    first release. It refuses to create one when the remote cannot be read, or has
    the branch and this clone did not fetch it. **Merging the PR is the release** — CI tags + publishes. You
    stop at the open PR. `--from` takes the incoming branch's tree **wholesale**
    (a tree-override, not a three-way merge), so it ships exactly that branch's
    content at the new version and **never stops on a merge conflict** — even when
    the release branch carries a divergent hotfix (those are expected to be
    forward-ported to the source branch anyway). `--pick`, which ships a selective
    subset, can still conflict and aborts with the offending commit named.
    - **Content-free guard:** a bare `prepare` with no `--pick`/`--from` brings no
      new commits over the release branch, so it would ship only the version bump —
      a release identical to the previous one. This is **refused** with an error
      naming the fix: pass `--from <branch>` (e.g. `--from main`) to bring content,
      or `--allow-empty` to cut a bump-only release on purpose. (`--bootstrap`
      implies this — the first release legitimately ships everything on the new
      branch.)
    - **Hand-made commits:** a re-run rebuilds `release/<version>`. `prepare`
      **refuses** when the last commit of that branch on the remote is not its own
      version bump, so a commit added by hand is not lost, and when the remote or
      the branch's pull request cannot be looked up.
    - **Dead-PR guard:** if `release/<version>`'s only pull request is already
      merged or closed and cannot host new work, `prepare` **refuses** rather
      than reporting that dead PR as an updated release. The error names the PR,
      the branch it targeted, and the remedy — which differs by cause: re-run
      with `--release-branch <that branch>` when this run targeted a different
      one, pass `--from <branch>` when the release would carry no changes, or
      release a different version (a fresh `release/<version>` branch) when the
      old base is gone. The version bump has already been pushed to
      `release/<version>` at that point; nothing publishes until a PR carries it.
    - **Wrong-base guard:** ShipIt matches an existing pull request by branch
      name alone, so an OPEN `release/<version>` PR into one maintenance branch
      would otherwise be reused by a run targeting a different one — reporting
      your requested branch beside a PR that does not target it, and publishing
      through the wrong branch on merge. `prepare` **refuses** when the PR's base
      isn't the release branch this run asked for, and checks this *before*
      touching the branch, so a mistyped `--release-branch` doesn't cost the open
      PR its diff and checks. Re-run with `--release-branch <the branch that PR
      targets>` to continue that PR, or release a different version, which starts
      from a fresh branch. **Closing the PR does not help** — a closed pull
      request still blocks the branch (it lands on the dead-PR guard above);
      retargeting it on GitHub does work.
    - **Ignored files in the way:** when the release branch has a file or
      symlink where your branch has a directory, git will not replace the
      directory while untracked files are inside, and ignored files count.
      ShipIt's own plugin skill copies are such files: `prepare` clears them
      itself and puts them back before it answers, so they need nothing from
      you. If other ignored files remain, `prepare` **refuses**, names the
      directory, and says where the session is — for a refused checkout that is
      the branch it started on, with nothing moved. List the files with
      `git status --short --ignored`, move them out of the workspace (they are
      ignored, so this changes nothing the release ships), and re-run.

    **Cold-start caveat — the merge-trigger workflow must be on the branch.**
    GitHub Actions evaluates a workflow as it exists *on the branch that was
    pushed*. Merge-publish only fires when the merge leaves the merge-triggered
    `release.yml` (`on: push: { branches: [<branch>] }`) on the maintenance branch.
    If it leaves **no** workflow or the **legacy tag-triggered** one
    (`on: push: { tags: ['v*'] }`), merging the bump PR matches no trigger and
    runs **nothing** — the PR merges cleanly but **no tag, no Release**. `plan`
    and `prepare` detect this and print a **⚠ warning** when it applies. `plan`
    reads the workflow on the maintenance branch as it is now; `prepare` reads the
    one that the release brings, so its answer is the one that counts. If you see
    it, **relay it to the user and do not present the merge as the release**.
    The fix is to bring the merge-triggered workflow into the release: `--from
    <branch>` from a branch that has it, `--pick` of the commit that adds it, or
    `--bootstrap` when the release branch doesn't exist yet and the default branch
    has it. A pick takes the whole commit, so check what else that commit changes before you add it to a hotfix.
  - **prerelease (rc):** `shipit release prepare --prerelease` proposes the rc;
    re-run with `--confirm` to cut + push the `vX.Y.Z-rc.N` tag (a tag push is
    always confirmation-gated). The tag names a new commit that changes only the
    version, on top of the session's last commit or, with `--from <branch>`, that
    branch on the remote. The commit is on no branch, and the session's branch and
    files do not change. A commit that already has that version, or a repository with
    `release.version-source: tag`, gets no extra commit. CI publishes it as a GitHub prerelease.

There is intentionally **no** `shipit release tag`/`publish`/`push` — publishing
is CI's job. The manual git in §3 below is the same thing done by hand; reach for
it only if the command is unavailable.

## The flow

### 1. Propose — never act without confirmation

When the user asks to cut/tag/publish a release:

1. Read the version source. ShipIt auto-detects the ecosystem in this priority order:
   - `package.json` (Node) — the `version` field
   - `Cargo.toml` (Rust) — `[package].version`
   - `pyproject.toml` (Python) — `[project].version` or `[tool.poetry].version`
   - `VERSION` (any) — plain semver string, first line
   - Tag-only — no version file; next version inferred from the latest `v*` git tag

   If `shipit.yaml` has a `release.version-source` key, use that instead of
   auto-detecting. For a monorepo where the version file isn't at the root,
   `release.version-source-path` says *where* it is (e.g.
   `packages/api/package.json`) while `release.version-source` says how to parse
   it. If **multiple** version sources are found, ask the user which one to
   release before proposing, and offer to persist the answer in `shipit.yaml`.
2. Compute the next [semver](https://semver.org) for the requested bump
   (`patch`/`minor`/`major`, or the explicit version the user named).
3. Derive the tag: `v{version}` (e.g. `v0.3.0`).
4. Draft a short notes preview, and write the full notes to
   `RELEASE_NOTES.draft.md` — see *Release notes* below.
5. **Emit a proposal marker** on its own line of your reply, then stop and wait.
   Make it the end of the turn, with no `session_status` call after or before it:
   a turn that waits for the user is complete without one.

```
<!--shipit:release {"action":"propose","version":"0.3.0","bumpType":"minor","tag":"v0.3.0","prerelease":false}-->
```

ShipIt shows a **release lifecycle card** with **Confirm & publish** / **Cancel**.
The user confirms there, or replies "yes, ship it" in chat. Until they reply, the session
is marked as waiting for them and ShipIt holds automatic turns, as for a question
(`/shipit-docs/wiki/chat.md` → *When you need the user*). **Do not bump,
commit, tag, open a PR, or push in the proposal turn.**

**For a final release the marker is the only thing that raises that card** (for an
rc, `shipit release prepare --prerelease` raises it), and on a repo that
publishes authored notes it raises nothing until the draft exists — step 4 is a
precondition, not a courtesy. No marker carries a `notes` field: the card links
to the draft file, so what the user confirms is what will actually publish.

When the user clicks **Confirm & publish**, ShipIt injects a templated reply that
leads with a provenance marker (`[Release card → Confirm & publish]`). Treat that
marker as a signal: the message is the user's **intent** to publish this version,
not a verbatim command to execute literally — follow the repo's release mechanism
and **re-check the current repo state first**, especially the auto-publish
warning that `prepare` prints, adapting if a merge won't actually tag yet.

### 2. Idempotency — check before you act

- **`release-branch`:** check whether the version's tag already exists
  (`git ls-remote --tags origin v0.3.0`). If it does, the release already
  shipped — emit `already-released` and stop. Otherwise check whether an open
  release PR already exists for this version before opening a second one.
- **`tag-triggered`:** check both locally and on the remote:
  ```
  git tag --list v0.3.0
  git ls-remote --tags origin v0.3.0
  ```
  If it exists, emit and stop:
  ```
  <!--shipit:release {"action":"already-released","tag":"v0.3.0","version":"0.3.0"}-->
  ```

### 3a. `release-branch` — open a version-bump PR into the branch

Run **`shipit release prepare <bump> [--pick <sha>…] [--from <branch>] [--bootstrap]`** —
it creates the `release/<version>` branch off the maintenance branch, brings in
the work, bumps the version source, and opens (or updates) the PR. You do **not**
push a tag. The equivalent by hand, if the command is unavailable:

```
git fetch origin
git checkout -B release/0.3.0 origin/stable
#   release from main → git merge --no-ff origin/main
#   hotfix            → git cherry-pick <sha-from-main> [<sha> …]
# Set the version to 0.3.0.
git commit -am "Release v0.3.0"
```

Open the PR with **base = the maintenance branch**:

```
gh pr create --base stable -t "Release v0.3.0" --body-file - <<'EOF'
Release v0.3.0 — merge to tag + publish.
EOF
```

**Merging that PR is the release.** On merge, `release.yml` derives `v0.3.0`
from the merged commit's version source, gates on a green build, creates +
pushes the tag, and publishes the GitHub Release. Your job ends at the open PR;
the user merges; CI does the rest.

> The steps above are exactly what `shipit release prepare` runs for you — prefer
> the command; this manual sequence is the fallback.

### 3b. `tag-triggered` — bump, commit, tag, push

This is the **one** sanctioned exception to "don't run git yourself". For a
confirmed release you take explicit control so the tag points at exactly the
right commit (ShipIt's auto-commit would create that commit only after the turn
ends):

```
# Set the version to 0.3.0.
git add -A && git commit -m "Release v0.3.0"
git tag -a v0.3.0 -m "Release v0.3.0"
git push origin HEAD
git push origin v0.3.0
```

Then emit a tagged marker including the tag's commit SHA:

```
# sha=$(git rev-parse v0.3.0)
<!--shipit:release {"action":"tagged","tag":"v0.3.0","version":"0.3.0","sha":"<full-sha>"}-->
```

### 4. Do not create the GitHub Release yourself

Never run `gh release` — it is blocked by the `gh` shim by design. The repo's own
CI publishes the GitHub Release: from the **merged bump PR** (`release-branch`)
or the **pushed tag** (`tag-triggered`). Your job ends at the open PR or the
pushed tag + marker; ShipIt surfaces the published notes on the card when CI
finishes.

## Prereleases (release candidates)

rc's do **not** go through the maintenance branch (they must not advance the
stable line). For a `release-branch` repo, cut an rc with
**`shipit release prepare --prerelease`** (then re-run with `--confirm` to push
the `vX.Y.Z-rc.N` tag — a tag push is always confirmation-gated); CI publishes it
as a GitHub *prerelease*. The candidate is for the next patch; pass `minor`,
`major` or a full `X.Y.Z-rc.N` for another one. A final version with
`--prerelease`, or a candidate without it, is refused. The by-hand equivalent is pushing a `vX.Y.Z-rc.N` tag
on a commit whose version file says `X.Y.Z-rc.N`,
with `"prerelease": true` in the marker. For a `tag-triggered` repo, set
`"prerelease": true` and use a `vX.Y.Z-rc.N` tag the same way.

## Marker reference

All markers are single-line HTML comments with a JSON payload, invisible in the
rendered chat — they drive the card.

| Marker | When | Effect |
|---|---|---|
| `{"action":"propose", …}` | After computing the next version **and writing the notes draft** | Card → **proposed** (Confirm/Cancel), linking the draft. Ignored while a required draft is missing |
| `{"action":"tagged","tag":…,"sha":…}` | After pushing the tag (tag-triggered) | Card → **gating**, polling starts |
| `{"action":"already-released","tag":…}` | Tag already exists | Card → "already released" |
| `{"action":"cancelled"}` | User cancelled | Card dismissed |

## Release notes

By default the published GitHub Release body is whatever `gh release create
--generate-notes` produces: one line per merged pull request since the previous
tag. To publish something shorter, **write the notes yourself and let the user
edit them** (docs/309-agent-authored-release-notes).

**On a repo set up for it this is required, not optional** — `prepare` and CI
both refuse a final release without notes. Two greps tell you whether a repo is
set up: the release workflow must publish `.release-notes/<tag>.md`, and
`RELEASE_NOTES.draft.md` must be in `.gitignore`. Where either is missing, skip
this entirely — there a draft is only a stray file. ShipIt's own repo satisfies
both. Then:

1. **Before you emit the proposal marker** — there is one action, **Confirm &
   publish**, and it accepts the notes as well as the release, so the draft has
   to exist by the time the card appears. ShipIt enforces this rather than
   trusting it: on a repo set up for authored notes, a propose marker with no
   draft raises **no card at all**, and `shipit release plan` warns you first.

   **Summarize what this release ships, which is not `<release-branch>..<source>`.**
   A squash-merged maintenance branch has release commits unreachable from the
   source branch, so that range returns everything since the branches diverged,
   already-released work included. Use the payload instead: for `--from
   <branch>`, that branch's work since the previous release's point on it (anchor
   on the previous release's version-sync commit on that branch, or on the
   previous tag's date); for
   `--pick`, exactly the picked commits; for `--bootstrap`, the branch as a
   first release; for `--allow-empty`, say it ships no changes. Say in chat
   which anchor you used, so the user can tell whether the summary covers the
   right span. Write it to **`RELEASE_NOTES.draft.md`** at the repo root:
   grouped highlights in the user's terms, not one line per commit or per PR,
   which is the thing the generated notes already do. Write it as final text: it
   is what publishes unless the user edits it.
2. **Tell the user the draft is there** and that they can edit it before
   confirming. The card links to it, and the file tree opens it too. It is
   gitignored, so their edit
   cannot dirty the working tree `prepare` refuses to run against, and it
   survives the checkout onto the release branch.
3. `shipit release prepare` commits it as **`.release-notes/<tag>.md`** beside
   the version bump — so the notes are part of the diff the user merges — and
   deletes the draft only once the PR exists. Re-running `prepare` for the same
   version rebuilds the branch from scratch; it recovers the notes already on
   the pushed release branch, so a retry never silently drops them.
4. On merge, CI publishes that file **as it exists at the tag** verbatim with
   `--notes-file`, appending the `**Full Changelog**` link (a supplied body gets
   no link of its own).

**There is no fallback.** A final release never publishes the generated per-PR
list: `prepare` refuses a release with no notes (before touching the branch, so
the fix costs nothing), and CI fails the publish if the tag carries no notes
file. Write the draft or the release does not go out. **Release candidates are
the sole exception** — an rc reaches no install automatically, so it keeps
generated notes.

The file is version-stamped, so a release can never inherit the previous
release's text.

The same file is what **Settings → Update** shows as the changelog for a pending
stable update, in place of its raw commit list — so a compact draft is what the
user reads in-product as well as on GitHub.

## Per-repo configuration (shipit.yaml)

`shipit release plan` and `prepare` stop when `shipit.yaml` is not valid, also when
the error is outside `release:`. Fix the file first.

```yaml
release:
  mechanism: release-branch      # tag-triggered (default) | release-branch | brokered
  branch: stable
  version-source: package.json   # package.json | Cargo.toml | pyproject.toml | VERSION | tag
  version-source-path: packages/api/package.json
```

Those four keys are the whole schema, and all of them are optional.
`release-branch` requires a file-backed `version-source` (not `tag`) — a branch
push has no tag to read the version from.

Some fixed values are **not** configurable, so do not look for a key that sets
them: the tag is always `v<version>`, a release candidate is always
`v<version>-rc.<n>`, and the release workflow is always
`.github/workflows/release.yml`.

## Monorepo disambiguation

When multiple version files are detected, do **not** guess. Surface the ambiguity:

> "I see `packages/app/package.json` (1.2.3) and `packages/lib/package.json` (0.9.0)
>  — which one are we releasing, or is this a coordinated bump?"

On resolution, offer to write the `release:` block (`version-source` +
`version-source-path`) in `shipit.yaml` so the next release skips the question.

## Scaffold a release workflow

If the repo has **no release workflow**, you can scaffold one and open a PR — CI
still does the publish, so the repo gets the same hands-off auto-publish flow
without anyone leaving ShipIt. Use this when the user asks to "set up releases",
or when a release request hits a repo whose `.github/workflows/release.yml` is
absent.

### Detect → offer → write → PR

1. **Detect.** Check whether a release workflow already exists at
   `.github/workflows/release.yml`. If one is present, don't scaffold — use the
   normal release flow above.
2. **Offer.** Tell the user you can scaffold a merge-triggered auto-publish
   workflow, and confirm the parameters before writing:
   - **version source** — auto-detect (`package.json` / `Cargo.toml` /
     `pyproject.toml` / `VERSION`). A `release-branch` workflow needs an
     authoritative *file* version source; a tag-only repo can't use it (a branch
     push has no version to read). If multiple version files are detected
     (monorepo), ask which one — don't guess.
   - **release branch** — the long-lived maintenance branch a release is cut by
     merging into (default `stable`).
   - **gate** (optional) — a command to run before tag + publish (e.g.
     `npm test`). It is written into the workflow you scaffold, not into
     `shipit.yaml`.
   - **prerelease** — whether to also accept `vX.Y.Z-rc.N` tags for release
     candidates.
3. **Write** these four files into the workspace:
   - `.github/workflows/release.yml` — the auto-publish workflow (one workflow,
     gates + tags + publishes in the same run).
   - `.github/release.yml` — the categorized release-notes config.
   - `.github/scripts/shipit-read-version.mjs` — a tiny Node helper the workflow
     runs (via `setup-node`, even in non-Node repos) to read the version. It
     uses the **same logic** ShipIt uses to bump the version, so the tag CI
     creates can never silently disagree with the version source.
   - `.github/scripts/shipit-write-version.mjs` — the write-side counterpart,
     used by the `sync-default-branch` job (below) to bump the version source on
     the default branch with the same logic.
4. **Open a PR** via the normal auto-PR flow (you don't push the workflow to the
   default branch directly — it lands as a reviewable PR like any other change).

### How the scaffolded workflow publishes

A release is cut by **merging a version-bump PR into the release branch**. On
that merge the workflow reads HEAD's version, tags the commit, and publishes the
GitHub Release in the same run — it never *moves* the release branch. The agent
never pushes a tag for a final release; **merging the PR is the human-act gate**,
and CI does the irreversible publish. (When prereleases are enabled, an
`vX.Y.Z-rc.N` tag pushed directly is published as a GitHub prerelease via the
workflow's tag path.)

After a green publish, a **`sync-default-branch`** job forward-ports the released
version onto the repo's default (development) branch — the version bump lands
only on the maintenance branch, so the default branch's version source would
otherwise drift behind every release. It opens a small chore PR
(`release-sync/vX.Y.Z` → the default branch) bumping only the version source;
merge it to keep the default branch in sync. The default branch is resolved at
runtime (`gh repo view`), so it needs no extra config and works for `main` or
`master`; it skips when the default branch *is* the maintenance branch (the merge
already advanced it). The PR is best-effort labeled `ignore-for-release` so it
stays out of the next release's notes.

## Still unsupported (future phases)

- Orchestrator-brokered Release creation via the GitHub Releases API.
- Channel promotion (stable/edge) for arbitrary repos.
