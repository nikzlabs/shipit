---
issue: planning#726
title: Session image isolation
description: An image that one session builds must never be what another session runs or builds on.
---

# Session image isolation

All sessions of an install share one Docker image store. An image name in that
store points to one image for everyone, so the last session that builds a name
decides what every session gets for it. PR nikzlabs/shipit#3489 protects only the
names of ShipIt's own images.

The requirement comes from the user's approval of "Stop sessions from replacing
each other's Docker images" (2026-12-22), and from the user's rule in
docs/318-compose-remaining-escapes requirement 7: *"Cross-session/host access
should be fully prevented"*.

1. What one session builds or imports never changes which image another session
   runs or builds on. This holds for every image name, public ones such as
   `node:24-slim` and private ones such as `myapp:dev`.
2. Requirement 1 holds for every way a session can build or import an image: a
   `build:` in its Compose file, and Docker access.
3. Requirement 1 holds in contained and in Open sessions.

## Open questions

- **Q1. May a project keep the image names it uses today?** Two sessions of one
  repository build the same name, for example `image: myapp:dev` with `build:`.
  - *Keep them:* each session gets its own image behind the name, and no project
    changes a file. ShipIt has to translate names, which is the larger work.
  - *Refuse shared names:* a build must use a name that belongs to the session.
    That is a small change in ShipIt, but a Compose file is the same in every
    session of a repository, so each project that sets `image:` beside `build:`
    must remove it.

  *Recommendation:* keep them.
- **Q2. May a session still see and read images that another session built?**
  Today a session with Docker access can list every image on the machine and
  export its contents, and a Compose file can run one by its name. Such an image
  can hold the other project's source code.
  - *No:* a session sees its own images and pulled ones.
  - *Yes, for now:* this work only stops replacing.

  *Recommendation:* no. The names are private either way, so what is added is a
  filter on the list and on the read requests of Docker access.
- **Q3. With Docker access, must `docker build` on top of an image that the
  session built itself keep working in the first version?** The example is
  `docker build -t base .` and then a Dockerfile with `FROM base`. Compose
  builds are not affected.
  - *Not in the first version:* such a build looks for `base` in the registry
    and normally fails; the agent can put both stages in one Dockerfile.
  - *Yes:* ShipIt also has to read and change the Dockerfile inside each upload
    of a build, which is new code that parses input from the session.

  *Recommendation:* not in the first version.
- **Q4. When are a session's images removed?** Today nothing removes a tagged
  image that a session built, so they stay on the disk for good. With an image
  per session there will be more of them, although equal layers are stored once.
  - *When the session is archived:* a restored session builds again.
  - *Never:* as today.

  *Recommendation:* when the session is archived.
- **Q5. Is the build cache part of this work?** All sessions also share one
  builder. A cache folder that a Dockerfile names
  (`RUN --mount=type=cache,id=…`) is shared between sessions, so one session can
  put files in it that another session's build then uses.
  - *No:* docs/291-contained-builds covers it, because it needs a builder per
    session, which that design is about. Requirement 1 then has this gap until
    then, and the docs say so.
  - *Yes:* this work waits for, or includes, a builder per session.

  *Recommendation:* no, and name the gap.

## Resolved questions

None yet.
