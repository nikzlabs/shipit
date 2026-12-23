---
issue: planning#726
title: Session image isolation — design
description: Compares ways to keep one session's images out of another session, and recommends private names behind the project's own names.
---

# Session image isolation — design

For [requirements.md](requirements.md). Nothing here is built, and nothing was
tried on a Docker daemon. The open questions there come first.

## What happens today

Read in the code on `main`, in moby v28.5.2 and in Compose v5.5.1.

- **Any session can move almost any name.** A Compose service with
  `image: node:24-slim` and `build: .` builds under that name, and so does
  `docker build -t node:24-slim`. Only the names in `reserved-images.ts` and the
  ops proxy's image are refused.
- **Services take the local image.** For a service without `build:`, Compose
  pulls an image only when it is missing, unless `pull_policy` says otherwise.
- **Builds take it too.** The daemon's builder looks for a `FROM` image in the
  local store first (`builder-next/adapters/containerimage/pull.go`,
  `ResolveImageConfig`). A `FROM` with a digest gets what the digest says.
- **It needs no attacker.** Two sessions of one repository with the same
  `image: myapp:dev` and `build:` share the name. `buildAndUp`
  (`service-manager.ts`) builds, makes the network namespaces, and then runs
  `up`, which looks the image up by name. A build of the other session that ends
  in between is what starts. ShipIt's own repository has such a name,
  `shipit-dogfood:local`.
- **Reading is open.** The Docker proxy forwards `GET /images/*` unchecked, which
  includes the list of all images and the export of one.
- **The build cache is shared.** A cache folder that a Dockerfile names
  (`RUN --mount=type=cache,id=…`) is one folder for all sessions. The result of
  an ordinary step is reused by any build whose step has the same inputs, and the
  value of a build secret is not an input.
- **Nothing removes tagged images.** `deployment/vps/deploy.sh` prunes untagged
  ones only.

## Options

Goal: requirements 1 to 4. The measure is the gaps that stay open.

| Option | Gaps that stay open | Cost |
|---|---|---|
| **A. Refuse every name that another session could use** | None for names; reading needs its own check | Breaks requirement 4: a Compose file is the same in every session, so no name in it can belong to one |
| **B. Private names behind the project's names** *(recommended)* | The stored results of build steps, and cache folders for an attack on purpose | Name translation in the Compose model and in the Docker proxy, and an ownership check on reads |
| **C. Run services by the registry's digest** | Names that sessions build themselves; every `FROM`; Docker access | A registry request for each new name |
| **D. B, and a builder per session** | None known | B, and one more privileged container and a cache for each session that builds. Such a builder does not see the daemon's images, so each result is copied into the daemon, and a base image that the session built by hand is copied out of it |
| **E. A Docker daemon per session** | None | Every session stores its own copy of every image. Previews, network rules, service status and cleanup all work against one daemon today and would have to follow |

Assumption: the disk, memory and time that D and E need are not measured.

Two ideas that do not work: a name that belongs to the first session that builds
it (the first one can take `node:24-slim`), and a check whether a local image came
from a registry (with the containerd image store, Docker reports a repository
digest for local builds too, `daemon/containerd/image_inspect.go`).

**Recommendation: B.** It is the smallest option that meets requirements 1 to 4
for image names, which is where a session gets a wrong image today. Compared with D
it leaves the build cache, so it needs the exception in Q1; D can follow with docs/291-contained-builds and reuses all of B.

## Shape of option B

ShipIt keeps a random token for each session and maps an image name to a private
name that contains it. Builds and imports write private names only. So a public
name holds what a pull put there, and a session cannot name another session's
image, in a Dockerfile either, because it does not know the token.

**Compose.** ShipIt rewrites the resolved model before `build` and `up`.

- A service with `build:` gets the private name in `image:` and `build.tags`, and
  so does another service of the project that names the same image.
- When a Dockerfile starts from an image that another service builds, that service
  becomes an additional build context (`service:`), which also makes Compose build
  it first. ShipIt adds none for a name that already has a context, that is a stage
  of the Dockerfile, or that the service itself builds. An image that the session
  built by hand becomes a `docker-image://` context with its private name.
- Each build gets its session's cache namespace
  (`BUILDKIT_CACHE_MOUNT_NS`), which separates the cache folders. A Dockerfile
  that brings its own frontend (`# syntax=`) can ignore it; that is the gap in the
  table.

**Docker access.** The proxy maps the names of a build and an import. For a
container create or an image request it uses the session's private image when there
is one. Otherwise it accepts a public name, and refuses an image ID or digest that
belongs only to another session. The image list leaves out other sessions' images.

**At the update.** Q4 decides. To distrust the old images, ShipIt remembers which
public names it pulled since the update, and pulls the others before their first
use.

## To test before implementation

1. Two sessions of one repository start the same `image:` with `build:` at the same
   time, and each runs its own.
2. A Dockerfile that starts from another service's image builds without a registry
   request, and the existing cases stay as they are: a context of the project's own,
   a stage with the same name, and a service that builds under its base image's name.
3. `docker build`, `docker run` and `docker compose up` work through the proxy.
4. A session cannot reach another session's image by name, ID, digest or export.
