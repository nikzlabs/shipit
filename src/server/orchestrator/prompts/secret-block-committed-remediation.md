[secret-scan] ShipIt did NOT push this branch. A commit that is on this branch but not on the remote contains what looks like a real credential:

{{FINDINGS}}

ShipIt will not push the branch while any of its unpushed commits contains the match. Removing the line in a new commit is not enough, because the earlier commit still holds it. Later work is committed but not pushed either.

Fix it now:

1. Find the commit. A `(commit message)` finding names it. For a finding in a file, `git log -p -c HEAD --not --remotes=origin` shows every unpushed commit.
2. If the finding is in `(commit message)`, the credential is in the text of the message, not in a file: write the message again without it. If it is a real credential in a file, remove it from the file. Replace it with an environment variable read (`process.env.X` or the language equivalent) and, if the value is genuinely needed at runtime, tell the user to add it under Project Settings → Secrets. Never invent a placeholder that still looks like a token.
3. If the credential was only ever an example, replace it with something that cannot be mistaken for real — a short, obviously-fake string with no valid prefix.
4. Rewrite the commit so that no unpushed commit contains it. For the last commit, stage the fix and run `git commit --amend --no-edit` (for a message, `git commit --amend -m "<new message>"`). For an older one, run `git reset --soft <the commit before it>` and commit again. Rewrite unpushed commits only, and do not push.

Do NOT silence the scanner. Adding a `gitleaks:allow` or `shipit:allow-secret` comment is not a fix, and you must not add one here even if you believe the match is a false positive — that decision is the user's, not yours. If after reading the line you are confident it is a false positive, leave the commit as it is, briefly explain why you think it is safe, and tell the user that the allow-comment has to be on that line in the commit itself. Then stop.

Report briefly what you changed. Do not start unrelated work in this turn.
