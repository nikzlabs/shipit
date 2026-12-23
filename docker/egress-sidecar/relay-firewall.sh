#!/usr/bin/env bash
#
# The preview relay's firewall, in both directions (docs/352-preview-webrtc).
#
# Inputs (env):
#   RELAY_PORT       the relay's own port, UDP and TCP
#   RELAY_PUBLISHED  the relay's address on the network its port is published from
#   RELAY_SESSIONS   space-separated "relay address|ShipIt's address|server,server" entries,
#                    one per attached session network
#
# Replaces the whole ruleset in one step, so nothing depends on what ran before. An interface
# that no entry names stays closed: a network is attached first and opened here afterwards.
# Exit 4: installed, but an entry's address was on no interface and got no rules.

set -euo pipefail

# Match mediaPortMin and mediaPortMax in preview-relay/main.go.
MEDIA_PORTS=49152:65535

log() { echo "[relay-firewall] $*"; }
fail() { log "$*"; exit 1; }
is_v4() { [[ "$1" =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]]; }

interface_of() { ip -o -4 addr show | awk -v a="$1" '{ split($4, p, "/"); if (p[1] == a) { sub(/@.*/, "", $2); print $2; exit } }'; }

[[ "${RELAY_PORT:-}" =~ ^[0-9]{4,5}$ ]] || fail "RELAY_PORT is not a port"
is_v4 "${RELAY_PUBLISHED:-}" || fail "RELAY_PUBLISHED is not an address"
published_if="$(interface_of "$RELAY_PUBLISHED")"
[[ -n "$published_if" ]] || fail "no interface has $RELAY_PUBLISHED"

rules=(
  "*filter" ":INPUT DROP [0:0]" ":FORWARD DROP [0:0]" ":OUTPUT DROP [0:0]"
)
# Only answers leave the published network.
for proto in tcp udp; do
  rules+=(
    "-A INPUT -i $published_if -d $RELAY_PUBLISHED -p $proto --dport $RELAY_PORT -j ACCEPT"
    "-A OUTPUT -o $published_if -s $RELAY_PUBLISHED -p $proto --sport $RELAY_PORT -m conntrack --ctstate ESTABLISHED -j ACCEPT"
  )
done
rules+=("-A INPUT -i $published_if -p icmp --icmp-type fragmentation-needed -m conntrack --ctstate RELATED -j ACCEPT")

missing=0
blocked=()
for entry in ${RELAY_SESSIONS:-}; do
  IFS='|' read -r relay shipit servers <<<"$entry"
  is_v4 "$relay" && is_v4 "$shipit" || fail "malformed entry"
  iface="$(interface_of "$relay")"
  if [[ -z "$iface" ]]; then
    log "no interface has $relay; its session stays closed"
    missing=1
    continue
  fi
  [[ "$iface" != "$published_if" ]] || fail "$relay is on the published network"
  # Before the accepts: Docker can give a server's old address to ShipIt and the reverse.
  rules+=("-A INPUT -i $iface -s $shipit -j DROP" "-A OUTPUT -o $iface -d $shipit -j DROP")
  blocked+=("$shipit")
  for server in ${servers//,/ }; do
    is_v4 "$server" || fail "malformed entry"
    rules+=(
      "-A INPUT -i $iface -s $server -d $relay -p udp --dport $MEDIA_PORTS -j ACCEPT"
      "-A OUTPUT -o $iface -s $relay -d $server -p udp --sport $MEDIA_PORTS -j ACCEPT"
    )
  done
done
rules+=("COMMIT")

printf '%s\n' "${rules[@]}" | iptables-restore
if ! printf '%s\n' "*filter" ":INPUT DROP [0:0]" ":FORWARD DROP [0:0]" ":OUTPUT DROP [0:0]" "COMMIT" | ip6tables-restore; then
  # A kernel with IPv6 can give this namespace an IPv6 path later.
  [[ ! -e /proc/net/if_inet6 ]] || fail "the IPv6 rules failed on a kernel with IPv6"
fi

# A dropped UDP send fails at once with EPERM.
refused_locally() {
  local out
  out="$(timeout 3 bash -c "exec 3<>/dev/udp/$1/9 && echo probe >&3" 2>&1 || true)"
  [[ "$out" == *"not permitted"* || "$out" == *"Network is unreachable"* ]]
}
gateway="$(ip route | awk '/^default/ {print $3; exit}')"
for probe in 192.0.2.1 ${gateway:-} "${blocked[@]:-}"; do
  [[ -z "$probe" ]] || refused_locally "$probe" || fail "SELF-TEST FAILED: $probe is not refused"
done

log "installed for ${#blocked[@]} session network(s)"
((missing == 0)) || exit 4
