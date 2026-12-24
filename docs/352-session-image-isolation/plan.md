---
issue: planning#726
title: Session image isolation — design
description: Private names behind the project's own image names keep one session's images out of another session.
---

# Session image isolation — design

For [requirements.md](requirements.md).

## The problem

The Docker image store holds one image per name for everyone.

- **Any session could move almost any name**, with `image: node:24-slim` and `build: .`
  in a Compose file, or with `docker build -t node:24-slim`.
- **Services and builds take the local image.** Compose pulls an image only when it is
  missing. The daemon's builder looks for a `FROM` image in the store first (moby
  v28.5.2, `containerimage/pull.go` `ResolveImageConfig`).
- **It needed no attacker.** Two sessions of one repository with the same `image:` and
  `build:` shared the name, and a build that ended between the build and the start of
  the other session was what started there.
- **Reading was open** through the Docker proxy, listing and export included.

## Private names

`SessionImages` (`session-images.ts`) is one instance per install. A session's image is
stored as

    shipit-images.invalid/<install>/<token>/<registry>/<path>:<tag>

- **`token`** is an HMAC of the session id under a key in the credentials directory
  (`.session-images-key`). No session can name another's image, in a Dockerfile or
  through its own BuildKit frontend either, because it cannot guess the token. Every
  answer of the Docker proxy leaves out other sessions' names.
- **`install`** separates two installs on one daemon, so that each removes only its own.
- **`.invalid`** never resolves (RFC 6761), so no registry can serve such a name.

So a public name in the store holds what a registry served, and everything a session
builds or imports is private.

**A public name is trusted by record** (req 9). After ShipIt sees a pull succeed, it
records the name with the image id (`.pulled-images.json`). A stored image without a
matching record counts as absent, and is pulled again before use. That covers the images
from before the update, and also a name that a service with the user's own Docker socket
moved later.

## Compose

`isolateSessionImages` (`compose-images.ts`) changes the resolved model after ShipIt's
checks and before `build` and `up`.

- A service with `build:` gets the private name in `image:` and `build.tags`. Another
  service, or a plugin service, that names the same image gets it too.
- When a Dockerfile takes from an image that another service of the start builds, that
  service becomes an additional build context (`service:`), which also makes Compose
  build it first. For one from an earlier start or built by hand, it is
  `docker-image://` with the private name. Services that build on each other in a circle
  are refused. A service that builds under the name of its
  own base image starts from the public one, so a second build does not stack on the first.
- When the start needs an image that this session has not built, and a service outside the
  start builds it, `ServiceManager.addBuilders` adds that service for the build only
  (`findBuilders`), and what that one builds on in turn. Each is resolved by a `config` run of
  its own, of which only `image`, `build`, `platform` and the build's secrets are kept, and it
  is in no file that `up` reads. The names in the project file select it. One with a variable in
  its name, or with `extends`, is resolved to see what it builds; when that fails, the start
  goes on without it. A start of plugin
  services alone does not read the project file, so it builds nothing for them.
- `dockerfile-images.ts` reads the image names out of the Dockerfile. It selects what to
  look up and is not a boundary. When a name cannot be worked out, or the build context is
  remote, `build.pull` is set, so the builder asks the registry. A build that also uses a
  private image cannot do that, because no registry has it, so it is refused.
- BuildKit takes a build context for a stage of the same name and skips the stage's
  instructions, so `FROM base AS base` on an image the session built is refused.
- Each build gets `BUILDKIT_CACHE_MOUNT_NS` with the session's token, which separates the
  folders of `RUN --mount=type=cache`. For a mount that sets neither `id=` nor
  `sharing=`, BuildKit keeps the value in the step's cache key (`checkShouldClearCacheOpts` in
  its `exec.go`), so another session does not reuse that step or the ones that build on it.
  `Dockerfile.dogfood` has no cache mount for this reason.
- `ServiceManager.buildAndUp` first pulls the public images it needs
  (`ConfinedCompose.pull`, with the registry login that `up` gets), then builds, then
  starts. An absent base image is left to the builder. `pull_policy: always` is done here
  too, so that the record matches what starts.
- Logs and errors show the project's names (`withSessionNames`).

## Docker access

`docker-proxy-images.ts` handles every image request.

- **Create, inspect, history, save:** the session's own image when it has one, else a
  trusted public one, else "No such image", after which the Docker CLI and Compose pull by
  themselves. An id works only for an image that has a name the session may use, so an
  image built or imported without a name gets a private one.
- **List:** the same images, under the session's names. `before` and `since` are refused,
  because they tell whether another session has an image. A saved archive gets the
  session's names too.
- **Build:** the names go private, and `pull=1` is always set. The classic builder reads
  `FROM` as an image id too, also a short one, so without it a session could guess its way
  to another's image. The cost is one registry request per base image and build. The
  proxy reads the Dockerfile in the upload to refuse a build on the session's own image
  with a clear message (req 7); that is a help, not the boundary. Docker starts a build
  when it has the whole upload, so the proxy holds the last part until it has read it.
- **Pull:** recorded when it succeeds, and the session's own image of that name goes, as a
  pull moves the name in Docker.

## Removal

`SessionImages.sweep` removes the images of sessions that are archived, evicted or gone.
It runs in the disk pass (at startup, at each session activation, hourly): after the
evictions by age and before the free space is read, then after each eviction for space. An image that a
container still uses goes in a later pass.

## What stays open

- **The stored results of build steps** (req 6). A step with the same inputs reuses the
  result of another session's build, and the value of a build secret is not an input.
  docs/291-contained-builds separates them.
- **A Dockerfile that the agent changes while its own start downloads images** can name a
  base image that ShipIt did not look at. It finds a public image, at worst one from before
  the update.
- **Downloads are shared.** Every session can use an image that ShipIt or a session with
  Docker access pulled with a login, as before.
- A service with the Docker socket, and an ops session's read-only access (req 5).

## Options that were compared

| Option | Gaps that stay open | Cost |
|---|---|---|
| A. Refuse every name that another session could use | None for names | A Compose file is the same in every session, so no name in it could stay |
| **B. Private names** | The stored results of build steps | Name translation in the Compose model and the proxy |
| C. Run services by the registry's digest | Names that sessions build; every `FROM`; Docker access | A registry request for each new name |
| D. B, and a builder per session | None known | One more privileged container and a cache for each session that builds |
| E. A Docker daemon per session | None | Every session stores its own copy of every image; previews, network rules and status work against one daemon today |

Two ideas that do not work: a name that belongs to the first session that builds it (the
first one can take `node:24-slim`), and a check whether a local image came from a registry
(with the containerd store, Docker reports a repository digest for local builds too).

## Tests

`session-images.docker.test.ts` runs in the CI job "Session Images on Docker": two
sessions through ShipIt's own start path and the real Docker CLI behind the proxy.
