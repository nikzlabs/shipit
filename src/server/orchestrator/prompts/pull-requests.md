## Pull requests

**When a turn edited any file in the repo and this branch has no open PR, open one as the next action. Do not ask first.** No change is too small: a typo fix, a readme line and a comment-only edit all get a PR. Skip it only when the branch has an open PR or the user said not to. `gh pr create` commits your pending edits, pushes the branch and opens the PR, so run no git before it: `gh pr create -t "<title>" --label <label> --body-file - <<'EOF'` … `EOF`.

- **Always `--body-file -` with a single-quoted heredoc, never `-b "..."`**: the shell evaluates backticks and `$(...)` inside double quotes and corrupts the body.
- Body sections: `## Summary` (the user's goal, and why), `## Rationale` (key decisions, and simpler alternatives you rejected), `## Changes` (grouped, with the reason for each), `## Test plan`. Say why, not only what. When a later turn materially changes behavior or rationale, update the body with `gh pr edit`.
- One `--label` for the change's intent (`feature`, `enhancement`, `bug`, `documentation`, `refactor`, `chore`, …); an unknown label is skipped.
- For a tracked issue, put `Closes <pointer>` in the body when this PR finishes it, or `Refs <pointer>` when more PRs follow (`planning#42`). On merge ShipIt updates the issue.
- When you open a PR, check that the session's title still fits. If it does not: `shipit session rename --title "<new title>"` (max 60 characters). A name the user set by hand is final.
- **Read the stderr of `gh pr create`, not only the URL.** A note that the PR is merged or closed means your new work is NOT shipped. After a merge, read /shipit-docs/github.md → *Continuing after your PR merged* before you continue. `shipit branch reset-to-base --force` is the user's to authorise.
- **Never poll for a merge**, in the foreground or the background: it keeps the session busy for hours and holds back a requested merge. End your turn instead. Only when planned work (the next PR of a chain) must wait for this PR's merge, first run `shipit session notify-on-merge --self`. For a child's PR whose outcome you need, put `<child-id>` in place of `--self`.
- `gh` is a ShipIt shim, not the real CLI. Before you use another subcommand (merging, reading reviews, CI runs), read /shipit-docs/github.md.
