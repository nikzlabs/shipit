---
issue: planning#360
title: Compose service egress containment
description: Internal-network bootstrap and per-service namespace enforcement for Compose runtime containers.
---

# Compose service egress containment

Implements [requirements.md](./requirements.md).

Compose runtime services use a dedicated, trusted network-namespace holder for
each service. ShipIt starts the holder on the internal session network, attaches
its private egress bridge, installs the Tier A/B/C controls, opens only this
session's own two subnets, and waits until the resolver and the proxy listen. The Compose
service then starts with `network_mode: container:<holder>`, so its original image
entrypoint and command have allowlisted access from their first instruction
(req 2).

Open sessions on a host with the local block (docs/319-api-reach-through-host)
start the same way, with the open policy and no resolver or proxy. Where neither
applies, Compose networking is unchanged (req 6).

Repository-defined networks are dropped, so each service is only on the session
network. This requires Docker Compose 2.24.4 or newer. `NET_ADMIN` is rejected,
and contained services receive `no-new-privileges`, because either escape would
let service code alter or bypass the namespace firewall. Repository-defined DNS is
replaced while containment is active. Contained services must have a numeric,
non-root, non-reserved runtime UID and lose `SETUID` and `SETGID`. Thus repository
images cannot assume the resolver or proxy UIDs that the namespace firewall
trusts. Root-init images require an Open session.

## Startup ordering

The holder runs `sleep` from the sidecar image, with no capabilities, and contains
no repository entrypoint or command. After the build and before `up`,
`ServiceManager.buildAndUp` asks for one holder for each service that `up` can
start: the named ones and everything they depend on. `ensureServiceNamespaces`
creates them with the service DNS aliases and contains them. If any step fails,
Compose startup is not invoked (req 5). Only then does ShipIt write the override
with the holders' ids and run Compose.

ShipIt does not replace or reconstruct the image entrypoint, command, or health
check. So this works for an image with no shell, and for
`depends_on: service_healthy`, where `up` itself waits for a service to become
healthy.

- **Fields.** Docker refuses most network fields beside a container network mode.
  `takeServiceNamespaces` moves `hostname`, `domainname`, `extra_hosts`, `dns`,
  `dns_search`, `dns_opt` and the `net.*` sysctls to the holder, turns `links` into
  aliases of the target, and drops `networks` and `expose`. A link alias then holds
  for the whole session, not only for the service that declares it. An interpolated
  one is known only when that service is part of the start, so a start of its target
  alone gives the target a new holder without it.
- **Identity.** A holder that still runs with the same configuration is kept. Its id
  is in the override, so a kept holder keeps the service container, and a new one
  makes Compose recreate it. The old holder stays while its service runs, because the
  start can fail. When Compose stops that service, before it starts the replacement,
  `retireNetnsHolders` removes the old holder: both answer to the service's name, and a
  dependent that got the old address would be refused. It also clears the cache of the
  session's resolvers (SIGHUP to dnsmasq), which outlive the start and would answer
  with the old address for Docker's 10 minutes. After `up`, ShipIt removes each
  holder that no service container joins and no other start in progress uses. So when a
  dependency of a running start is edited and started again, its name has two addresses
  until the first start ends.
- **Refresh.** A change of the allowlist replaces the resolver and the proxy of each
  running holder. ShipIt pauses the services on a holder meanwhile, so they see a
  delay and not a DNS failure. A service that Compose starts in that same second is
  not covered.
- **A holder that dies** takes the service's network with it, and only a new start
  helps. The listing therefore reports such a service as exited, with an error that says so,
  also while Docker waits to restart it. Docker then refuses the restart, because the service
  cannot join a namespace that is gone.
- **Addresses.** The service container has no address. The listing
  (`compose-container-listing.ts`) and the API guard's origin index read the
  holder's.
- **Teardown.** ShipIt removes the holders before `down`, because Compose keeps a
  network that still has a container on it. The holder has Compose's project label
  and not its config hash, so ShipIt's listings and the stack reaper see it and
  Compose does not take it for a service.
- **The holder can have a Compose service label too, ShipIt's own.** `docker compose build`
  labels the sidecar image with `com.docker.compose.service=egress-sidecar`, and a container
  inherits its image's labels (Compose 2.38 set none). Code that lists a session's services
  leaves out what has the holder label: without that, each edit of the Compose file removed the
  holders of running services as orphans. The holder of a service that leaves the file stays
  until the end of the next start, as that of any service without a container.
- **The session network** exists before the first `up`, so ShipIt creates it with
  Compose's own labels, and the override calls it external.
- **The Docker proxy** refuses the holder like a sidecar, by its `shipit-egress-`
  label. This does not limit an agent with Docker access: it can exec in the service
  as any user, and the containers it starts have the open policy anyway
  (docs/319-api-reach-through-host).

**Req 2 does not hold for a service with several replicas.** They cannot share
ports, so they cannot share a holder, and Compose has one definition for all of
them. Such a service keeps the older start: ShipIt pauses each running container,
contains its own namespace, and resumes it. One that ends before the pause has nothing to
contain: ShipIt takes its outgoing network away, so that a later start has no route
before its own pass, and does not fail the start of the others.

Docker keeps the network attachment of a stopped container, and Compose can start the same
container again with a new namespace that has no firewall. `restart: "no"`, which such a service
always gets, prevents that only for Docker's own restarts. So `detachStoppedServices` takes every service container that does not run off the egress
network: before a start, at the end of each pass, and when Docker reports the exit of a service.
The end of the pass covers one that ended before or during it. The exit event covers the time from
there to the moment `up` starts the container, which can be minutes when `up` waits for a health
check. **What stays open:** a replica that ends while `up` runs, and that Compose starts before
ShipIt has handled the event, has a route and no firewall until the pass after `up`. That pass also
runs when `up` fails, because a failed `up` can have started some services. If the pass itself cannot
run, for example because Docker does not answer, the gap lasts until the next pass of the session. When the event is lost,
because the stream to Docker is interrupted, this holds for a replica that ends at any moment of `up`.

The start described here is also how a service from before
an upgrade is refreshed, until its next start. A service that names its own
`network_mode` gets no holder either; Compose refuses it in an isolated session,
because the override adds the session network.

## Restart policies (req 7)

A service on a holder keeps the `restart:` of its file. Docker restarts it in the holder's
namespace, so the rules, the resolver and the proxy are there from its first instruction, except
during a rule refresh (below). The mounts
need no new check: each start of a container goes through the same Docker code, which keeps a volume
subpath inside its volume, and every other path belongs to ShipIt
(docs/317-compose-persist-mount, docs/318-compose-remaining-escapes).

**What each boundary must stop:**

- *A service with no holder* (several replicas) must not run again in a new namespace with a route and
  no firewall. It gets `restart: "no"`.
- *A holder that ended* must not give its service another network. Docker refuses the start.
- *A rule refresh* must not leave a moment without rules. `init-firewall.sh` sets the policy to DROP
  before it rebuilds them. ShipIt cannot freeze a service that waits for its restart. If Docker starts
  it during the refresh, it can miss its resolver and fail a lookup, but it has no more access.
- *A stop* must hold. `docker stop` cancels a pending restart. `always` is passed on as
  `unless-stopped`: they differ only when the Docker daemon restarts and keeps its containers
  (`live-restore`), where `always` also starts a service that was stopped. Compose skips a container
  between two runs, or one that a rule refresh holds frozen, when it cannot run its `pre_stop` hook
  there, and reports success. ShipIt then stops it a second time, without the hook.

`deploy.restart_policy` stays refused: it would win over the `restart: "no"` of a service with no
holder, and `restart:` can say the same.

**Docker restarts, or ShipIt does, never both.** ShipIt has restarts of its own: during an install, just
after it, and after an out-of-memory kill. They do not apply to a container that Docker restarts, so a
limit such as `on-failure:3` holds. The override marks such a container with the label
`shipit-docker-restarts`, which its events and listings carry: the answer then belongs to the container
that ended, also when an edited definition has failed to replace it. A service that has given up during an
install is started once more when the install ends, as every failed `auto` service is.

**Status.** An exit event does not tell whether Docker restarts the container; the listing that follows
does. So the exit of such a service changes only its count, and the listing sets the status: `starting`
between two runs, `running` in one, both with the last exit code and the number of restarts, and
`error` once Docker has given up. The text goes away with the next start by a person, the agent or
ShipIt. A restart that fails makes no Docker event, so a service that waits for one is looked at again
after 65 seconds; Docker waits one minute at most.

## Alternatives

- **An entrypoint wrapper that waits for a marker** needs the image's own
  entrypoint and command read back, and a static binary for images with no shell.
  It deadlocks with `depends_on: service_healthy`: `up` waits for the health check
  before the rules go in.
- **Pausing a container on its Docker start event** leaves a window of some
  milliseconds, so a fast program would fail at random.
- **Keeping the pause after `up`** left each service without DNS for about two
  seconds, and longer behind a health-gated dependency (nikzlabs/shipit#3471).

## Scope boundary

This feature contains Compose **runtime service containers**. Docker BuildKit
build steps run in daemon-managed build containers before a Compose service
exists, so they are outside this service-network policy. Repository trust gates
whether ShipIt runs repo-declared builds. Build-network containment needs a
separate daemon/BuildKit design and is not presented as protection supplied by
this feature.

## Key files

- `src/server/orchestrator/compose-netns-holder.ts` — the holders: which services get one, their configuration, reuse and removal.
- `src/server/orchestrator/compose-service-egress.ts` — serialized, fail-closed containment of each namespace.
- `src/server/orchestrator/service-manager.ts` — makes the namespaces before `up` and removes them before `down`.
- `src/server/orchestrator/compose-generator.ts` — the override and service hardening.
- `src/server/orchestrator/session-container.ts` — policy resolution, serialization, and allowlist refresh.
- `src/server/orchestrator/egress-reload.ts` — parent-scoped agent sidecar reload.
- `scripts/verify-compose-start-network.ts` — req 2 and req 7 against a real Docker daemon and Compose, in the CI job "Egress Sidecar Image", with an image labelled as `docker compose build` labels it.
