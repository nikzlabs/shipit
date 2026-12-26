---
issue: planning#728
title: VMs for agents — local VM test
description: A VM with Docker and Kubernetes ran inside a normal Compose service on 2026-12-24, with no change to ShipIt. What was measured, how to repeat it, and what was not tested.
---

# Local VM test

**Result: it works.** On 2026-12-24 a full Ubuntu VM ran inside a normal Compose service of
a ShipIt session, and Docker, k3s and kind ran inside the VM. ShipIt's code was not changed.

Requirements: [requirements.md](./requirements.md).

## How it is built

```
ShipIt server
└─ Compose service (a container, not root)
   └─ QEMU, with /dev/kvm
      └─ Ubuntu 24.04 with its own kernel
         └─ Docker, k3s, kind
```

ShipIt refuses privileged containers, and k3s or kind inside a container normally needs one. In
the VM they use the VM's own kernel, so ShipIt's rules for containers stay as they are.

## Results

One server, one session with open network access, a VM with 4 CPUs and 8 GB.

| Check | Result |
|---|---|
| Start until SSH works | about 14 s |
| `docker run --privileged` | works |
| `docker build` with `FROM` an image built in the VM, run with `--network host` | works |
| k3s | node Ready in 12 s |
| Web app in k3s, opened from the session's container | HTTP 200 |
| kind cluster | Ready, 51 s in total |
| Restart of the service | app answers after 24 s, data kept |
| Private network, metadata address and the session's gateway, from root in the VM | blocked |
| Internet from the VM | open |

The VM's traffic leaves through the service's container (QEMU user-mode networking), so
ShipIt's network rules for that service apply to it.

## How to repeat it

Needs a session with a repository and open network access, on an x86-64 Linux server with KVM.
These steps were run exactly as written on 2026-12-24.

**1.** Prepare the VM's files in `/persist/vmtest`. The private key stays there, outside the
repository:

```sh
(
set -e
mkdir -p /persist/vmtest
cd /persist/vmtest
ssh-keygen -q -t ed25519 -N "" -f id
chmod 600 id
curl -fsSLo base.img https://cloud-images.ubuntu.com/minimal/releases/noble/release/ubuntu-24.04-minimal-cloudimg-amd64.img
printf 'instance-id: vmtest-1\nlocal-hostname: vmtest\n' > meta-data
cat > user-data <<EOF
#cloud-config
users:
  - name: dev
    sudo: ALL=(ALL) NOPASSWD:ALL
    shell: /bin/bash
    ssh_authorized_keys: ["$(cat id.pub)"]
EOF
)
```

**2.** Add `/persist/vmtest/start.sh`:

```sh
#!/bin/sh
stat -c 'kvm group: %g' /dev/kvm
cd /vm
[ -f disk.qcow2 ] || qemu-img create -q -f qcow2 -b base.img -F qcow2 disk.qcow2 30G
xorriso -as mkisofs -quiet -o seed.iso -V cidata -J -r user-data meta-data
exec qemu-system-x86_64 -enable-kvm -cpu host -smp 4 -m 8192 \
  -display none -monitor none -serial file:console.log \
  -drive file=disk.qcow2,if=virtio -drive file=seed.iso,if=virtio,format=raw,readonly=on \
  -netdev user,id=n0,hostfwd=tcp::2222-:22,hostfwd=tcp::8080-:30080 \
  -device virtio-net-pci,netdev=n0
```

**3.** Add `vmtest/Dockerfile` to the workspace:

```dockerfile
FROM alpine:3.22
RUN apk add --no-cache qemu-system-x86_64 qemu-img xorriso
```

**4.** Add the service to the Compose file that `shipit.yaml` names (`compose: docker-compose.yml`).
In a file that has services, put `vmtest:` under its `services:`:

```yaml
services:
  vmtest:
    build: { context: ./vmtest }
    image: vmtest:local
    command: ["sh", "/vm/start.sh"]
    init: true
    devices: ["/dev/kvm:/dev/kvm"]
    group_add: ["993"] # the server's kvm group, see step 5
    volumes: ["persist/vmtest:/vm"]
    x-shipit-preview: manual
```

**5.** Run `shipit service start vmtest`, then `shipit service logs vmtest`. If the log's
`kvm group:` is not 993, put that number in `group_add` and start the service again.

**6.** In the VM, install Docker and k3s, and publish a web app on port 30080. The last line
prints 200:

```sh
(
set -e
vm() { ssh -i /persist/vmtest/id -p 2222 -o ConnectTimeout=5 -o LogLevel=ERROR -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null dev@vmtest "$@"; }
n=0; until vm true 2>/dev/null; do n=$((n+1)); [ $n -lt 60 ]; sleep 2; done
vm 'bash -es' <<'EOF'
set -o pipefail
cloud-init status --wait >/dev/null || true
sudo apt-get update -qq
sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -qq docker.io curl >/dev/null
sudo docker run --rm --privileged alpine sh -c 'mount -t tmpfs none /mnt && echo ok'
curl -sfL https://get.k3s.io | sudo sh -s - --write-kubeconfig-mode 644
timeout 180 sh -c 'until k3s kubectl get node 2>/dev/null | grep -q " Ready"; do sleep 1; done'
k3s kubectl create deployment web --image=nginx:alpine
k3s kubectl create service nodeport web --tcp=80:80 --node-port=30080
k3s kubectl rollout status deployment/web --timeout=180s
EOF
curl -sS -f --retry 20 --retry-delay 2 --retry-all-errors -o /dev/null -w '%{http_code}\n' http://vmtest:8080/
)
```

**7.** Afterwards, stop the service, undo the changes in the workspace and delete
`/persist/vmtest`.

**The group is necessary.** A service runs as the session's user, and `/dev/kvm` belongs to
the server's KVM group. Without `group_add`, QEMU stopped with "Could not access KVM kernel
module: Permission denied".

## Limits

- **The server must offer KVM.** `grep kvm /proc/misc` in a session shows whether its kernel
  has it. macOS hosts and many cloud servers do not
  (docs/292-microvm-session-isolation-evaluation).
- The operator can turn it off with `SESSION_ALLOW_DEV_KVM=0`.
- The VM uses the server's memory, up to its full size.
- On Docker Desktop, ShipIt refuses `persist/vmtest:/vm`. Mount `persist:/data` there and use
  `/data/vmtest`.
- It needs a Compose file. ShipIt's Docker proxy refuses `docker run --device`.

## A second server, with contained network access

The user ran the test on another ShipIt server on 2026-12-24, in a session with contained network
access, and gave the agent's report:

| Check | Result |
|---|---|
| Group of `/dev/kvm` | 991, not 993. Without `group_add`, KVM did not open |
| Ubuntu image, `get.k3s.io`, Docker Hub | blocked, not on the allowlist |
| VM with Debian 13, whose package site the user had allowed | boots in 11 s |
| Docker, a privileged container, k3s from GitHub with its node Ready | works |
| The session's gateway from the VM | blocked |

This changed the recipe: it must not depend on sites that a contained session cannot reach.

## The recipe for agents

`/shipit-docs/vm.md` is the maintained recipe; the steps above are the record of the first test.
It uses Debian 13, takes the VM's image and Docker packages from the service's image build, which
the allowlist does not limit, and takes k3s with its own images from GitHub, which is on ShipIt's
default allowlist. It was run on the first server on 2026-12-24, with 2 CPUs and 4 GB, and with
the KVM group written by hand:

| Check | Result |
|---|---|
| First start until Docker works, with the service's image built | 30 s |
| Docker installed with no package list downloaded in the VM | yes |
| k3s and its system pods, with Docker Hub, `get.k3s.io`, `update.k3s.io` and Debian's sites blocked in the VM | node Ready in 28 s, pods run |
| An image built in the VM, run in k3s | works |
| The app at the session's preview address, through ShipIt's preview proxy | HTTP 200 |
| Stop | the guest powers off cleanly, 7 s |
| Restart | the app answers after 41 s, data kept |

## With the KVM group added by ShipIt

On 2026-12-26 the recipe ran again on the first server, after ShipIt was updated with the group
change. The service had no `group_add`, and the session had open network access.

| Check | Result |
|---|---|
| `/dev/kvm` in the service | QEMU opens it |
| Service start until Docker answers | 55 s |
| `docker run --privileged` | works |
| k3s | installed and Ready in 17 s; all its system pods run |
| An image built in the VM, run in k3s, opened from the session and through the preview proxy | HTTP 200 |
| Stop | the guest powers off cleanly, 7 s |
| Restart | the app answers after 42 s, data kept |

One fault was found: a script that adds the service and starts it at once fails with
`Unknown service: vm`, because ShipIt lists a new service about 0.9 s after the edit. Step 5 of
the recipe now waits for it. The setup steps with this wait ran in one script, from an empty disk,
in 31 s.

## Not tested

- This recipe in a session with contained network access. The blocked sites above stand in for it.
- A sandbox session.
