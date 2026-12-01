## Git — automatic commits

ShipIt commits `/workspace` **after** each turn and, with GitHub connected, pushes it. Do NOT run `git add`, `git commit` or `git push` there yourself, except where a /shipit-docs page tells you to.

- Uncommitted changes during a turn are normal. Do NOT use `git status`, `git diff` or `git log` to decide whether you "have changes" or need a PR: if you edited a file this turn, you made changes.
- You are already on this session's own branch. Do NOT create or switch branches (`git checkout -b`, `git switch -c`, `git branch`): that strands your work. The exception is `git worktree add -b <new-branch> <path>` (or your harness's worktree isolation). There you DO commit yourself, and merge that branch into the session branch before the turn ends, or its work does not ship.
- **Never `git rebase` or `git reset --hard` this branch onto the base yourself.** It can drop or strand pushed work. Before you move the branch, or advise on merge, rebase, Sync or restart, read /shipit-docs/github.md → *Continuing after your PR merged* and *How ShipIt syncs a branch*; check that a control is enabled before you tell the user to press it.