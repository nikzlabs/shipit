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

## Open questions

- **Q1. Which isolation level?** Both options below keep the containers in the
  Docker daemon ShipIt uses today.
  - *Private names:* ShipIt gives each session its own images behind the names a
    project uses. One builder stays shared, and with it the stored results of build
    steps: a step with the same inputs reuses the result of another session's
    build. The value of a build secret is not one of those inputs. This is an
    exception to requirements 1 and 2 until builds are separate.
  - *Private names and a builder per session:* the build cache is separate too.
    Each session that builds needs one more privileged container and its own
    cache on the disk, and a session's first build starts with an empty cache.

  *Recommendation:* private names now. A builder per session belongs to
  docs/291-contained-builds, which needs a builder of its own anyway, and private
  names stay useful with it.
- **Q2. With Docker access, must `docker build` on top of an image that the
  session built itself work in the first version?** The example is
  `docker build -t base .` and then a second `docker build` with `FROM base`. A
  `build:` in the Compose file can use `base` in both cases.
  - *Not yet:* the build is refused with a message that says what to do instead,
    which is one Dockerfile with two stages.
  - *Yes:* ShipIt also has to change the Dockerfile inside each upload.

  Both read the Dockerfile in the upload, so that a private `base` is never looked
  up in a public registry by mistake. *Recommendation:* not yet.
- **Q3. When are a session's images removed?** Today nothing removes a tagged
  image that a session built. With images per session there are more of them,
  although equal layers are stored once.
  - *When the session is archived:* a restored session builds its services again.
    An image that the agent built or imported by hand is gone for good.
  - *Never:* as today, and the disk fills up over time.

  *Recommendation:* when the session is archived.
- **Q4. What happens to the images that are in the store at the update?** ShipIt
  cannot tell which of them a session built.
  - *Do not trust them:* a service pulls its image once more, and builds pull their
    base images once more. That costs the download and needs the registry.
  - *Trust them:* no download, but a name that was replaced before the update stays
    replaced.

  *Recommendation:* do not trust them.

## Resolved questions

None yet.
