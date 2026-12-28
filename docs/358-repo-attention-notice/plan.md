---
issue: planning#733
title: Attention notice for a repository's background failure — plan
description: Background tasks report causes the user can fix; one row per repository and task feeds a strip above the header.
---

# 358 — Plan

Implements [requirements.md](requirements.md).

## Shape (reqs 1, 4, 5, 10)

A notice belongs to a repository, so it travels on the repository: `RepoInfo.notices`, in every
`repo_list` event and the bootstrap. There is no new event and no new client store, and a notice
goes away with its repository.

- **`repo_notices` table** — one row per repository and task (`source`), so a retry cannot add a
  second one. It holds the cause (`problem`), the text, and whether it was dismissed. Being in
  SQLite is what makes it survive a restart.
- **`RepoNoticeReporter`** — the interface for a background task: `failed(repoUrl, notice)` and
  `resolved(repoUrl, source)`. Another task joins by adding a `source` and calling these two.
- **`RepoNoticeBanner`** — a strip above the header, on every screen and width. It is not in
  `TopPanelBanner`: that has one slot, where a lasting https warning would hide this notice and
  this notice would hide an update. Several notices share one row. A hidden repository shows none.

## Which failures give a notice (reqs 7, 8)

1. The task reports only a cause that it recognizes and that the user can fix. For anything
   else (a timeout, a DNS or connection error, a 5xx, a 429, a refused download from the
   storage behind the LFS server) it reports nothing.
2. A first notice needs the same cause on two attempts with no success between them. Attempts are
   normally three minutes apart, so a server that briefly answers 401 or 403 gives none.
3. When a notice exists, dismissed or not, a different cause replaces it at once: the task has not
   worked since, and a user who just tried a fix learns the new cause on the next attempt.
4. An unrecognized failure leaves an existing notice as it is. Only a success, or a repository that
   no longer needs the task (LFS unused, sharing off, or its cache reclaimed), removes it.

## Dismissal (req 6)

`problem` identifies the cause, for example `missing:lfs.example.com:LFS_CREDENTIAL`. A dismissal
holds while it stays the same, also across restarts and changes of wording. The dismiss request
names the problem that was on the screen, so a late click cannot dismiss a newer one. A success
removes the row, so the same problem on a later day shows again. The client removes only the
dismissed notice from its list, because the list may have changed since the request left.

## The shared LFS cache (reqs 2, 3, 9)

`lfsCacheNotice` (`orchestrator/lfs-cache-notice.ts`) turns a failed `fetchLfsIntoCache` into a
notice. It needs the server's answer, and git-lfs 3.3 (the version in the images) makes that hard in
two ways, both measured against a real HTTPS server:

- **A 403 or 404 without a JSON message prints no status**, only "Unable to parse HTTP response".
  The cache fetch therefore runs with `GIT_TRACE=1`, where the status is a line of its own. The
  trace is removed before anything is logged.
- **A 401 to the declared username and password never ends.** git-lfs drops the credential, asks the
  helper again and gets the same one, at more than 200 requests a second until ShipIt's timeout, so a
  refused secret looked like a timeout. The helper for the declared host now reports git's `erase` on
  stderr, and `runGit` stops the process there. That covers the cache fetch, the provisioning pull
  and the push. The diff viewer starts `git lfs smudge` itself (`orchestrator/git-lfs-blob.ts`) and
  stops in the same way.

The host in the server's answer decides the rest: github.com sends the user to the GitHub account;
any other host is compared with the `lfs:` declaration on the ref the cache uses, then with the
reason ShipIt did not present the secret (`LfsHostRefusalReason`). The text is written here, never
copied from git, the secret's refusal, or an invalid declaration, because each of those can contain a
secret.

Two faults on this path gave a wrong cause and are fixed with it:

- **A long `shipit.yaml` lost its declaration in the cache.** `runGit` keeps the last 8192
  characters, so a file longer than that was cut and its `lfs:` section could disappear, while a
  session's checkout read the whole file. `readCacheShipitYaml` reads it whole.
- **GitHub's credential was blamed for another host's refusal.** The unauthenticated retry, with its
  "refused the credential ShipIt holds" log line, now runs only when the refusal is from the
  remote's own host (`lfsRefusedRemoteToken`).

## Key files

- `src/server/orchestrator/services/repo-notices.ts` — the reporter and the dismissal
- `src/server/orchestrator/repo-store.ts` — the `repo_notices` rows
- `src/server/orchestrator/lfs-cache-notice.ts` — causes and texts for the LFS cache
- `src/server/orchestrator/repo-prefetch.ts` — reports each cache fetch
- `src/client/components/RepoNoticeBanner.tsx` — the strip and its details
