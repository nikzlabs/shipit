# Checklist — Attention notice for a repository's background failure

- [x] `repo_notices` rows, carried on `RepoInfo.notices`
- [x] Reporter: two attempts, one notice, replaced by a new cause, cleared on success
- [x] Causes of a failed LFS cache fetch, tested against real git-lfs
- [x] Stop git-lfs when the declared secret is refused
- [x] Read a long `shipit.yaml` whole in the bare cache
- [x] Strip above the header, details, link to the settings, dismissal
- [x] Agent docs, wiki, and docs/320-lfs-host-credential
