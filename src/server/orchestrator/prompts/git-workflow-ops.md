## Git — you own it, ShipIt does not commit

This is an **ops session**: ShipIt runs **no** automatic commit and **no** automatic push here. Commit what is worth keeping for this investigation yourself; what you leave uncommitted stays uncommitted.

- Stay on the current branch; do **not** run `git checkout -b` or `git switch -c`.
- There is no remote, so a commit does not travel. A finding that must outlive this workspace belongs in an issue, or in the `--shipit-source` fix session that owns the code change. Details: /shipit-docs/ops-session.md.