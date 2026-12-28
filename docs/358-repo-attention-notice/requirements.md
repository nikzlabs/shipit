---
issue: planning#733
title: Attention notice for a repository's background failure
description: A notice in the ShipIt UI when a background task for a repository keeps failing and the user can fix it.
---

# Attention notice for a repository's background failure

1. When a background task for a repository keeps failing and the user can fix it, the ShipIt
   UI shows a clear notice. It is visible without opening a session on that repository and
   without reading logs.
2. The notice names the repository, says what fails and what that means for the user, and
   gives the fix for the actual cause.
3. Where the fix is a place in the UI, such as Project Settings → Secrets, the notice links
   to it.
4. One problem gives one notice, however often the task retries.
5. The notice stays until the problem is gone. It survives a reload and a restart of the
   orchestrator. It goes away by itself after the next success.
6. The user can dismiss it. It does not come back for the same problem, but does for a
   different one.
7. A failure that is likely to pass by itself, such as one timeout or an outage, gives no
   notice.
8. The notice states only what is known, and never shows a secret's value.
9. The first task covered is the fetch into the shared Git LFS cache. Its causes have
   separate texts: no `lfs:` declaration, a declared secret that is missing, a secret that is
   refused or malformed, and access denied by the server.
10. Another repository-level background task can use the same notice.
11. It is readable in light and dark themes and at mobile width.

## Open questions

## Resolved questions

- 2026-12-28 — Where do these requirements come from? The Ops request that started this work,
  which carries the user's words: "shipit should show clearly me that in the UI, as some kind
  of attention notification".
- 2026-12-28 — Which failures count as likely to pass by themselves (req 7)? The request leaves
  the rule to the fix session. The rule is in plan.md → *Which failures give a notice*.
