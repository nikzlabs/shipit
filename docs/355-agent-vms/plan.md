---
issue: planning#728
title: VMs for agents — plan for the local VM
description: A documented recipe that runs a VM as a Compose service, and the KVM group that ShipIt adds to a service with /dev/kvm.
---

# VMs for agents: the local VM

Implements req 1, 2, 5 and 6 of [requirements.md](./requirements.md) for a VM on the ShipIt
server. The remote VM (req 3, 4) is not designed yet; its questions are open.

## Design

**The VM is a Compose service that runs QEMU** (req 1, 2, 5). ShipIt already lets a service map
`/dev/kvm`, for the Android emulator (docs/213-agent-android-build). So there is no new session
type, setting or command: ShipIt starts, stops, logs and previews the VM as any service.

**The recipe is `/shipit-docs/vm.md`** (req 5). The agent copies three small files and one service
into the project. Its choices:

- The guest image and Docker's packages are in the service's image. A build is not limited to the
  network allowlist, so the VM's setup also works in a contained session, where Ubuntu's, Debian's
  and k3s's own sites are blocked. k3s and its images come from GitHub, which is allowed by default.
- The guest image is copied to `/persist/vm` once, and the VM keeps its disk there.
- QEMU uses user-mode networking. The VM's traffic then leaves from the service's network
  namespace, where ShipIt's firewall for the service applies to it, also for root in the VM.
- `start.sh` turns the service's stop into a power-off of the guest, so its disks are written.
- The SSH key is made on first use in `/persist/vm`, with `chmod 600`: the default ACL there
  makes new files readable by the group, and `ssh` refuses such a key.

**ShipIt adds the KVM group** (req 6). A service runs as the session's user, and `/dev/kvm` belongs to
a group whose number differs between servers. At a start, when a service maps `/dev/kvm`:

1. `ServiceManager.kvmGid` asks `ConfinedCompose.deviceGid`, which runs `stat` in the Compose helper
   container with the device. The orchestrator's own container does not have the device.
2. `rewriteResolvedModel` adds that number to the service's `group_add`.

When the group cannot be read, ShipIt logs it and starts the service without it. On a server
without KVM, Docker then refuses the service with its own message. This gives a service nothing
new: a project could already write the number in `group_add`.

Plugin services are not covered, because a plugin cannot declare `devices:`.

## Alternatives

| Option | Why not |
|---|---|
| The recipe finds the number and writes it in the Compose file | The committed file fails on another server |
| ShipIt ships a VM image and a `shipit vm` command | More to build and keep, for the same result |
| Sysbox, a runtime that allows nested Docker | The server's owner must install it, and it shares the server's kernel |

## Key files

- `src/server/shipit-docs/vm.md` — the recipe
- `src/server/orchestrator/compose-helper.ts` — `deviceGid`
- `src/server/orchestrator/compose-generator.ts` — `requestsKvm`, `rewriteResolvedModel`
- `src/server/orchestrator/service-manager.ts` — `kvmGid`
- `src/server/orchestrator/session-images.docker.test.ts` — the group on a real Docker with `/dev/kvm`
