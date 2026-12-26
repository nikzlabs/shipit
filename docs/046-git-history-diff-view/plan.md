
# 046 — Git History Diff View

## Problem

The git history tab (`GitHistory.tsx`) shows a list of commits with rollback buttons, but there's no way to inspect what actually changed in a given commit. Users need to understand what each commit introduced before deciding whether to rollback.

The existing `DiffPanel` is purpose-built for the **turn diff** workflow (accept/reject changes from the latest Claude turn). It's tightly coupled to `lastCommitPair` and includes accept/reject actions that don't apply when browsing historical commits. We need a read-only diff view that can be triggered from the history tab.

## Design

### Approach: Reuse `DiffPanel` in read-only mode

Rather than building a separate diff component, extend `DiffPanel` to support a read-only mode. The Monaco DiffEditor, file list sidebar, and diff stats are all reusable. The only difference is that historical diffs should **not** show accept/reject buttons.

### User interaction

1. User is on the **History** tab viewing the commit list
2. Each commit row shows a **"diff"** button (visible on hover, like the existing rollback button)
3. Clicking "diff" switches to the **Changes** tab and loads the diff for that commit (parent..commit)
4. The `DiffPanel` renders in **read-only mode** — no checkboxes, no accept/reject buttons, just a "Close" button
5. Clicking "Close" returns to the History tab

### Data flow

```
GitHistory commit row → onClick "diff"
  ↓
onViewDiff(commitHash) callback fires
  ↓
App.tsx handler:
  1. Fetches GET /api/sessions/:id/git/diff?to={commitHash}
  2. Sets gitStore.turnDiff = response
  3. Sets gitStore.historyDiffMode = true  (new flag)
  4. Switches rightTab to "changes"
  ↓
DiffPanel renders with diff data
  - historyDiffMode=true → hides checkboxes and accept/reject buttons
  - Shows only Close button
  ↓
Close → clears historyDiffMode, switches back to "history" tab
```

### Key design decisions

1. **Reuse the `/api/sessions/:id/git/diff` endpoint.** It takes `from` and `to` and returns `TurnDiffData`. For a single commit, the client sends `to` alone.

2. **The server finds the parent.** Without `from`, it compares the commit with its first parent, or with git's empty tree for a root commit, which shows all of it as additions. The commit list cannot answer this: it stops at 50 commits, and around a merge the next row is often not the parent.

3. **Add `readOnly` prop to `DiffPanel`** rather than creating a separate component. When `readOnly=true`:
   - Hide file checkboxes
   - Hide "Accept All" and "Reject Selected" buttons
   - Show only a "Close" button in the action bar
   - Optionally show the commit message in the header

4. **Add `historyDiffMode` flag to git store** to track whether we're viewing a historical diff vs a turn diff. This controls:
   - Which "Close" behavior to use (return to history tab vs return to preview)
   - Whether to clear `lastCommitPair` when closing

5. **Counts use the same two-dot range as the file list.** A three-dot range needs a merge base, which the empty tree does not have, so a root commit would show zero added lines.

## Changes required

### Server (minimal)

`from` is optional on `GET /api/sessions/:id/git/diff` (`GitManager.firstParentOrEmptyTree`). The rest of `getTurnDiff()` handles any pair of commits.

### Client

#### `src/client/components/GitHistory.tsx`
- Add `onViewDiff: (commitHash: string) => void` prop
- Add a "diff" button to each commit row (hover-visible, like rollback)

#### `src/client/components/DiffPanel.tsx`
- Add optional `readOnly?: boolean` prop
- Add optional `commitMessage?: string` prop
- When `readOnly=true`:
  - Hide all checkbox inputs in file list
  - Hide "Accept All" / "Reject Selected" buttons in action bar
  - Show commit message in header (if provided)
  - Keep the file list, diff viewer, and stats unchanged

#### `src/client/stores/git-store.ts`
- Add `historyDiffMode: boolean` state (default `false`)
- Add `setHistoryDiffMode: (mode: boolean) => void` action
- Reset `historyDiffMode` in the `reset()` action

#### `src/client/App.tsx`
- Wire `onViewDiff` handler in `GitHistory`:
  1. Fetch the commit's diff from the API
  2. Set `turnDiff` and `historyDiffMode = true`
  3. Switch `rightTab` to `"changes"`
- Modify `DiffPanel` rendering: pass `readOnly={historyDiffMode}` and `commitMessage`
- Modify close handler: if `historyDiffMode`, clear the diff state and switch back to "history" tab

### Tests

#### `src/client/components/GitHistory.test.tsx`
- Test that diff button appears on commit rows
- Test that `onViewDiff` is called with the commit's hash

#### `src/client/components/DiffPanel.test.tsx`
- Test that `readOnly=true` hides checkboxes and action buttons
- Test that commit message is shown when provided
- Test that close button is still present in read-only mode

#### `src/server/integration_tests/` (existing)
- Verify that the existing diff endpoint works with arbitrary commit ranges (likely already covered by `diff-review.test.ts`)

## Scope

This feature is intentionally minimal:
- No multi-commit range selection (just single commit diffs)
- No cherry-pick or revert from the diff view (rollback already exists)
- No inline commenting on historical diffs
- No diff caching (diffs are fetched fresh each time; they're fast for typical commit sizes)
