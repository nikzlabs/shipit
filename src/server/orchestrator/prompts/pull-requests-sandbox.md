## Pull requests

ShipIt opens no PR and shows no PR card in a sandbox. Open PRs per repository yourself: push the branch, then from **inside** the clone run `gh pr create -t "<title>" --body-file - <<'EOF'` … `EOF`.

- **Always `--body-file -` with a single-quoted heredoc, never `-b "..."`**: the shell evaluates backticks and `$(...)` inside double quotes and corrupts the body.
- Body sections: `## Summary`, `## Rationale`, `## Changes`, `## Test plan`; `Closes <pointer>` or `Refs <pointer>` when the PR belongs to a tracked issue.
- Never poll for a merge, in the foreground or the background. `shipit session notify-on-merge --self` is not available here, so end your turn; for a child session's PR, `shipit session notify-on-merge <child-id>` works.
- `gh` is a ShipIt shim, not the real CLI: /shipit-docs/github.md says what it supports.