---
issue: planning#726
title: Session image isolation — design
description: Compares five ways to keep one session's images out of another session, and recommends private names behind the project's own names.
---

# Session image isolation — design

For [requirements.md](requirements.md). Nothing here is built. The choice below
waits for the open questions there; Q1 decides between options A and B.

## What happens today

Read in the code on `main` (2026-12-22). None of it was tried on a Docker daemon.

- **Anyone can move a name.** `validateReservedImageUse` (`compose-generator.ts`)
  and `reservedImageRefusal` (`docker-proxy-sanitize.ts`) refuse only the names in
  `reserved-images.ts`. A Compose service with `image: node:24-slim` and
  `build: .` builds under that name, and so does `docker build -t node:24-slim`.
- **Services take the local image.** `up` pulls only an image that is missing, so
  another session's `image: node:24-slim` runs what was built.
- **Builds take it too.** Docker's builder looks for a `FROM` image in the local
  store first and asks the registry only when it is missing (moby v28.5.2,
  `builder/builder-next/adapters/containerimage/pull.go`, `ResolveImageConfig`).
  A `FROM` with a digest is safe.
- **It needs no attacker.** Two sessions of one repository with the same
  `image: myapp:dev` and `build:` share the name. `buildAndUp`
  (`service-manager.ts`) builds, makes the network namespaces, and then runs
  `up`, which looks the image up by name. A build of the other session that ends
  in between is what starts.
- **A service without `image:` is separate already.** Compose names its image
  `<project>-<service>`, and the project name holds the session's ID.
- **Reading is open as well.** The proxy forwards `GET /images/*` unchecked, which
  includes the list of all images and the export of one (Q2).
- **Nothing removes these images.** `deployment/vps/deploy.sh` prunes untagged
  images only (Q4).

ShipIt's own image builds are not affected: the deployment scripts build with
`--pull`, and the base images are pinned by digest.

## Options

Goal: what another session builds never changes what my session runs or builds on,
and projects keep working. The measure is the gaps that stay open.

| Option | Gaps that stay open | What it costs |
|---|---|---|
| **A. Refuse names that do not belong to the session** | None for names, if every other name is refused | Every project that has `image:` beside `build:` must change its Compose file. `docker compose` inside a session with Docker access fails, because it chooses its names itself |
| **B. Private names behind the project's names** *(recommended)* | The build cache (Q5) | A name translation in the Compose model and in the Docker proxy. `FROM` on an own image through Docker access (Q3) |
| **C. Start services from the registry's digest** | Private names of two sessions of one repository; every `FROM`; Docker access | A registry request at each start: no start without the registry, and rate limits |
| **D. A name belongs to the session that built it first** | A name nobody built yet can be taken: the first session to build `node:24-slim` keeps it | The second session of a repository cannot build its own image |
| **E. A Docker daemon per session** | None, the build cache included | Each session stores and pulls its own copy of every image, and runs one more daemon, which needs a privileged container or a rootless setup that docs/264-docker-sandboxes-evaluation did not adopt |

Assumptions, not measured: the disk and memory that E needs, and how many
projects set `image:` beside `build:`. ShipIt's own repository does
(`shipit-dogfood:local`).

A sixth idea does not work: to check at start whether the local image came from a
registry. With Docker's containerd image store, an image that was built locally
also reports a repository digest (moby v28.5.2,
`daemon/containerd/image_inspect.go`, `collectRepoTagsAndDigests`).

**Recommendation: B.** It is the only option that closes the name gap and lets
projects stay as they are, without a second daemon. E is the complete answer and
the right one to look at again if docs/291-contained-builds ends with a builder
per session.

## Shape of option B

One function maps a name to a private name that holds the session's ID. A build
or an import only ever writes private names. A public name in the store is then
always what a pull put there, and requirement 1 follows for every reader,
without a check at the place of use.

**Compose.** ShipIt already rewrites the resolved model before `build` and `up`.

- A service with `build:` gets the private name in `image:`, and in `build.tags`.
- Another service that names the same image gets the private name too.
- A Dockerfile that starts from such an image gets it through
  `build.additional_contexts`: BuildKit uses a context with the name of a `FROM`
  image in its place. To test before implementation.

**Docker access.** The proxy maps `t` of a build and `repo` of an import to the
private name. For a container create or an image inspect, it uses the session's
private image when there is one, else the name as given. The image list shows the
project's names again. A Compose start looks for the private name in the same way,
so an image the agent built by hand is found.

**Existing installs.** A name that a session moved before the update stays as it
is until it is pulled again. The plan for that has to be made before
implementation; pulling every public name again at the first start is one way.

## To test before implementation

1. `additional_contexts` with a local private image replaces `FROM` in Docker's
   built-in builder, with no registry request.
2. Two sessions of one repository start the same `image:` with `build:` at the
   same time, and each runs its own.
3. `docker build`, `docker run` and `docker compose up` with the classic builder
   work through the proxy with the names translated.
