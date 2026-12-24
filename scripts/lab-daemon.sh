#!/bin/bash
# Temporary: what Docker itself does (nikzlabs/shipit#3510).
say() { echo "LAB-D $*"; }
st() { docker inspect "$1" --format '{{.State.Status}} running={{.State.Running}} restarts={{.RestartCount}} exit={{.State.ExitCode}} err={{.State.Error}}'; }
setup() {
  docker rm -f hold run-always run-unless stop-always stop-unless >/dev/null 2>&1
  docker run -d --name hold --entrypoint sleep shipit-egress-sidecar:ci infinity >/dev/null
  for p in always unless-stopped; do n=${p%%-stopped}
    docker run -d --name run-$n --network container:hold --restart $p busybox:1.37 sleep 1000 >/dev/null
    docker run -d --name stop-$n --network container:hold --restart $p busybox:1.37 sleep 1000 >/dev/null
    docker stop -t 0 stop-$n >/dev/null
  done
}
report() { for c in hold run-always run-unless stop-always stop-unless; do say "$1: $c: $(st $c)"; done; }
restart_docker() { sudo systemctl reset-failed docker; sudo systemctl restart docker; for i in $(seq 60); do docker info >/dev/null 2>&1 && break; sleep 1; done; sleep 5; }

say "== a mount whose directory is replaced between two runs"
d=$(mktemp -d); chmod 755 $d; mkdir -p $d/ws/data $d/outside; echo inside >$d/ws/data/f; echo OUTSIDE >$d/outside/f
docker volume create -d local -o type=none -o o=bind -o device=$d/ws labvol >/dev/null
docker run -d --name mnt --restart always --mount type=volume,source=labvol,target=/data,volume-subpath=data busybox:1.37 sh -c 'cat /data/f; sleep 1' >/dev/null
sleep 3; mv $d/ws/data $d/ws/old; ln -s $d/outside $d/ws/data; sleep 12
say "absolute link: $(st mnt) logs: $(docker logs mnt 2>&1 | sort | uniq -c | tr '\n' ';')"
docker rm -f mnt >/dev/null; rm $d/ws/data; ln -s ../outside $d/ws/data; mkdir -p $d/ws/x
docker run -d --name mnt --restart always --mount type=volume,source=labvol,target=/data,volume-subpath=x busybox:1.37 sh -c 'cat /data/f; sleep 1' >/dev/null
sleep 3; rmdir $d/ws/x; ln -s ../outside $d/ws/x; sleep 12
say "relative link: $(st mnt) logs: $(docker logs mnt 2>&1 | sort | uniq -c | tr '\n' ';')"
docker rm -f mnt >/dev/null

say "== pre_stop between two runs, $(docker compose version --short)"
mkdir -p $d/c; cat >$d/c/compose.yml <<'EOF'
services:
  q:
    image: busybox:1.37
    command: ["false"]
    restart: always
    pre_stop: [{ command: ["true"] }]
EOF
(cd $d/c; docker compose up -d 2>&1 | tail -1; sleep 6; for i in $(seq 400); do docker compose ps -a --format '{{.State}}' | grep -q restarting && break; sleep 0.05; done
 docker compose stop; say "compose stop exit=$? $(st c-q-1)"; sleep 15; say "15 s later $(st c-q-1)"; docker compose -p c down 2>&1 | tail -1)

say "== docker daemon restarted, no live-restore"; setup; report before; restart_docker; report after
say "== with live-restore"; sudo mkdir -p /etc/docker; [ -f /etc/docker/daemon.json ] && sudo cp /etc/docker/daemon.json /tmp/dj; cat /etc/docker/daemon.json 2>/dev/null
sudo python3 - <<'EOF'
import json,os
p='/etc/docker/daemon.json'; c=json.load(open(p)) if os.path.exists(p) else {}
c['live-restore']=True; json.dump(c,open(p,'w'))
EOF
restart_docker; setup; report before; restart_docker; report after
exit 0
