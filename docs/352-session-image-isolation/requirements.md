---
issue: planning#726
title: Session image isolation
description: An image that one session builds must never be what another session runs, builds on or reads.
---

# Session image isolation

All sessions of an install share one Docker image store. An image name in that
store points to one image for everyone, so the last session that builds a name
decides what every session gets for it. PR nikzlabs/shipit#3489 protects only the
names of ShipIt's own images.

The feature comes from the user's approval of "Stop sessions from replacing each
other's Docker images" (2026-12-22). Requirements 2, 4 and 5 restate decisions the
user made earlier; each names its source.

1. What one session builds or imports never changes which image another session
   runs or builds on. This holds for every image name, public ones such as
   `node:24-slim` and private ones such as `myapp:dev`.
2. A session cannot list, run, build on or export an image that another session
   built. Source: docs/318-compose-remaining-escapes requirement 7, no reach into
   another session, on purpose or not.
3. Requirements 1 and 2 hold for a `build:` in a Compose file and for Docker
   access, in contained and in Open sessions.
4. A project keeps its Compose file: the image names it uses today still work in
   each session. Source: docs/318-compose-remaining-escapes requirement 6, which
   keeps ordinary stacks working unchanged.
5. Two kinds of access stay outside requirements 1 and 2, as the user decided for
   each: a Compose service that the user gives the Docker socket
   (docs/319-api-reach-through-host requirement 9), and the read-only Docker access
   of an ops session (docs/318-compose-remaining-escapes requirement 8).
6. The stored results of build steps stay shared between sessions: a step with the
   same inputs can reuse the result of another session's build. This is an exception
   to requirements 1 and 2 until each session has its own builder.
7. In the first version, a session with Docker access cannot run `docker build` on
   top of an image that the session built itself. ShipIt refuses it with a message
   that says to use one Dockerfile with two stages. A `build:` in a Compose file can
   use such an image.
8. ShipIt removes the images that a session built when it deletes the session's
   checkout, or when the user archives the session if that comes first. A session
   that is only done, never archived, thus loses its images about 2 days after its
   last use when its pull request merged. A restored session builds its services
   again; an image that was built or imported by hand is gone.
9. A public image that is in the store at the update is not trusted: ShipIt
   downloads it once more before a session uses it.

## Open questions

None.

## Resolved questions

- 2026-12-23 — Q1, which isolation level? Private names only, one shared builder.
  A builder per session costs one more privileged container and its own cache for
  each session that builds. (Requirement 6)
- 2026-12-23 — Q2, must `docker build` on top of an image the session built itself
  work in the first version? No, refuse it with a clear message; supporting it means
  that ShipIt changes the Dockerfile inside each upload. (Requirement 7)
- 2026-12-23 — Q3, when are a session's images removed? Together with its checkout,
  or at archive if that comes first. The first recommendation was archive only; the
  user pointed out that most sessions are never archived, only done after the pull
  request merged, so their images would stay for ever. (Requirement 8)
- 2026-12-23 — Q4, are the images trusted that are in the store at the update? No,
  each is downloaded once more, which costs the download and needs the registry.
  (Requirement 9)
