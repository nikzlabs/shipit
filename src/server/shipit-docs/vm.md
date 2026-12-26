# A virtual machine for Kubernetes and full Docker

A session container cannot run Kubernetes, and ShipIt refuses privileged containers and host
networking. When the work needs one of these, run a virtual machine (VM) as a Compose
service. You are root in the VM and it has its own Linux kernel, so k3s, kind and Docker
work there as on a normal server. Only the network stays limited, as for any service.

Use it only when the work needs it. For an ordinary database, dev server or worker, a
plain Compose service ([compose.md](compose.md)) is faster and uses less memory.

## Before you start

- **The ShipIt server must have KVM**, the hardware virtualization of Linux. Check with
  `grep kvm /proc/misc`: no output means that it has none, and this recipe cannot work. Tell
  the user so. macOS hosts and many cloud servers have none.
- **x86-64 only.** `uname -m` must print `x86_64`.
- **The VM takes memory from the server**, up to the size you give it. Look at the free
  memory first (`free -g`, "available"), and tell the user the size you chose.
- **It needs a repository with a Compose file.** `docker run --device` is refused, so the
  Docker access of a sandbox cannot start a VM.
- The operator can turn `/dev/kvm` off with `SESSION_ALLOW_DEV_KVM=0`. The service is then
  refused with a message that says so.

## Set it up

**1. Add `vm/Dockerfile`:**

```dockerfile
# Docker for the VM, downloaded here because a build is not limited to the network allowlist.
FROM debian:13 AS debs
RUN apt-get update && mkdir -p /debs/partial \
    && apt-get install -y --no-install-recommends --download-only -o Dir::Cache::archives=/debs \
       ca-certificates curl docker-buildx docker-cli docker-compose docker.io iptables rsync \
    && rm -rf /debs/partial /debs/lock

FROM alpine:3.22
RUN apk add --no-cache qemu-system-x86_64 qemu-img socat xorriso
RUN cd / && base=https://cloud.debian.org/images/cloud/trixie/latest \
    && image=debian-13-genericcloud-amd64.qcow2 \
    && wget -q "$base/$image" "$base/SHA512SUMS" \
    && grep " $image\$" SHA512SUMS | sha512sum -c - \
    && mv "$image" base.img
COPY --from=debs /debs /debs
COPY start.sh /start.sh
CMD ["sh", "/start.sh"]
```

**2. Add `vm/start.sh`:**

```sh
#!/bin/sh
# Boots the VM whose disk is in /vm, and shuts it down cleanly when the service stops.
set -e
cd /vm
[ -f id.pub ] || { echo "No SSH key: run vm/ssh.sh once, then start the service again."; exit 1; }
if [ ! -f disk.qcow2 ]; then
  cp /base.img disk.tmp
  qemu-img resize -q -f qcow2 disk.tmp "${VM_DISK:-30G}"
  mv disk.tmp disk.qcow2
fi
printf 'instance-id: vm\nlocal-hostname: vm\n' > /tmp/meta-data
cat > /tmp/user-data <<EOF
#cloud-config
users:
  - name: dev
    sudo: ALL=(ALL) NOPASSWD:ALL
    shell: /bin/bash
    ssh_authorized_keys: ["$(cat id.pub)"]
runcmd:
  - mount -o ro -L cidata /mnt && apt-get install -y /mnt/debs/*.deb && umount /mnt
  - usermod -aG docker dev
EOF
xorriso -as mkisofs -quiet -o /tmp/seed.iso -V cidata -r -graft-points \
  user-data=/tmp/user-data meta-data=/tmp/meta-data debs=/debs
trap 'echo system_powerdown | socat - unix-connect:/tmp/monitor >/dev/null' TERM INT
qemu-system-x86_64 -enable-kvm -cpu host -smp "${VM_CPUS:-2}" -m "${VM_MEMORY_MB:-4096}" \
  -display none -serial stdio -monitor unix:/tmp/monitor,server,nowait \
  -drive file=disk.qcow2,if=virtio,discard=unmap \
  -drive file=/tmp/seed.iso,if=virtio,format=raw,readonly=on \
  -netdev user,id=n0,hostfwd=tcp::2222-:22,hostfwd=tcp::8080-:8080 \
  -device virtio-net-pci,netdev=n0 </dev/null &
qemu=$!
# The first wait ends when the trap runs; the second one waits for the shutdown.
wait $qemu || wait $qemu
```

**3. Add `vm/ssh.sh`,** which runs a command in the VM:

```sh
#!/bin/sh
# Usage: vm/ssh.sh 'docker ps'. Makes the key on first use; it stays outside the repository.
key=/persist/vm/id
if [ ! -f "$key" ]; then
  mkdir -p /persist/vm && ssh-keygen -q -t ed25519 -N "" -C vm -f "$key" && chmod 600 "$key" || exit 1
fi
exec ssh -i "$key" -p 2222 -o IdentitiesOnly=yes -o ConnectTimeout=5 -o LogLevel=ERROR \
  -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null dev@vm "$@"
```

**4. Add the service** under `services:` in the Compose file that `shipit.yaml` names:

```yaml
  vm:
    build: ./vm
    init: true
    devices: ["/dev/kvm:/dev/kvm"]
    environment:
      VM_CPUS: "2"
      VM_MEMORY_MB: "4096"
      VM_DISK: 30G
    volumes: ["persist/vm:/vm"]
    ports: ["8080:8080"]
    stop_grace_period: 60s
    x-shipit-preview: manual
```

Set no `user:` and no `group_add:`. The service runs as the session's user, and ShipIt adds
the server's KVM group, whose number is different from server to server.

**5. Make the key, start the VM, and wait for its first setup:**

```sh
sh vm/ssh.sh true 2>/dev/null || true
timeout 30 sh -c 'until shipit service list | grep -q "^vm "; do sleep 1; done'  # ShipIt reads the edited file
shipit service start vm &&
timeout 180 sh -c 'until sh vm/ssh.sh true 2>/dev/null; do sleep 2; done'
sh vm/ssh.sh 'cloud-init status --wait'
sh vm/ssh.sh 'docker version --format "{{.Server.Version}}"'
```

The first start builds the image and installs Docker in the VM, which takes one to two
minutes. Later starts take seconds.

## Use it

**Docker** works at once, with `--privileged`, `--network host` and Compose. This and the nginx
example below download from Docker Hub, which a contained session blocks by default (see
"Good to know"):

```sh
sh vm/ssh.sh 'docker run --rm --privileged alpine echo ok'
```

**Kubernetes with k3s:**

```sh
sh vm/ssh.sh 'bash -es' <<'EOF'
set -o pipefail
gh=https://github.com/k3s-io/k3s/releases
v=$(curl -sfI $gh/latest | tr -d '\r' | sed -n 's|^location: .*/tag/||p')
sudo mkdir -p /var/lib/rancher/k3s/agent/images
sudo curl -sfL -o /var/lib/rancher/k3s/agent/images/k3s.tar.zst "$gh/download/$v/k3s-airgap-images-amd64.tar.zst"
curl -sfL https://raw.githubusercontent.com/k3s-io/k3s/main/install.sh | sudo INSTALL_K3S_VERSION="$v" sh -s - --write-kubeconfig-mode 644
timeout 180 sh -c 'until k3s kubectl get node 2>/dev/null | grep -q " Ready"; do sleep 1; done'
k3s kubectl get nodes
EOF
```

All of this comes from GitHub, k3s's own images too, so it works with ShipIt's default network
allowlist. An image that you built with Docker in the VM is not in k3s yet. Copy it there:

```sh
sh vm/ssh.sh 'docker save myapp:dev | sudo k3s ctr images import -'
```

**Your files.** The VM does not see `/workspace`. Copy what it needs, and copy results back:

```sh
tar -C /workspace --exclude=node_modules --exclude=.git -c . | sh vm/ssh.sh 'mkdir -p ~/app && tar -C ~/app -x'
sh vm/ssh.sh 'tar -C ~/app -c dist' | tar -C /workspace -x
```

Edit in `/workspace` and copy again. ShipIt commits only what is in `/workspace`.

**A web app in the Preview pane.** Port 8080 of the VM is the service's preview. Send the app
there, for example:

```sh
# from Docker
sh vm/ssh.sh 'docker run -d --restart unless-stopped -p 8080:80 nginx:alpine'
# or from a k3s deployment named web, whose container listens on port 80
sh vm/ssh.sh 'k3s kubectl expose deployment web --port=8080 --target-port=80 --type=LoadBalancer'
```

Use one of the two: they need the same port. Both come back when the VM starts again. From
this container the app is at `http://vm:8080`. For one more port, add a `hostfwd=tcp::<port>-:<port>` to `-netdev`.

## Good to know

- **The disk stays, the VM does not run for ever.** The disk is in `/persist/vm` and lives as
  long as `/persist` does ([environment.md](environment.md)). When ShipIt stops the session's
  services, for example to free memory, the VM shuts down; start the service again. Docker and k3s start by themselves with the VM.
- **Network limits are the service's** ([compose.md](compose.md) → Network egress), also for root in
  the VM. Private networks stay blocked, where ShipIt can block them for the session. In a session with contained network access, the setup
  above and k3s need nothing extra, but other downloads in the VM need an allowlist entry.
  For images from Docker Hub that is `registry-1.docker.io`, `auth.docker.io`,
  `production.cloudflare.docker.com` and `production.cloudfront.docker.com`; for `apt`, it is
  `deb.debian.org`. Propose what the work needs ([settings.md](settings.md)).
- **On Docker Desktop**, ShipIt refuses `persist/vm:/vm`. Mount `persist:/data` and use `/data/vm` in
  `start.sh`.
- **To start over,** stop the service and delete `/persist/vm/disk.qcow2`.
- **When it does not start,** `shipit service logs vm` shows the VM's console.
  `Could not access KVM kernel module: Permission denied` means that the service
  has no KVM group: ShipIt could not read it from the server. Print it with `ls -ln /dev/kvm`
  in `start.sh`, and set that number in `group_add:` until then.
