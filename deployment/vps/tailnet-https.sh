#!/bin/bash
# Https for ShipIt and its previews on a server that is reached over Tailscale.
# Design: docs/353-tailnet-https-previews/plan.md
#
#   tailnet-https.sh                set this server up, or change its name or token
#   tailnet-https.sh token <name>   print a limited deSEC token for a teammate's server
#   tailnet-https.sh serve          run by shipit-tailnet-https.service
#
# Without a terminal: SHIPIT_HTTPS_NAME, SHIPIT_DESEC_TOKEN, SHIPIT_HTTPS_REPLACE=1.
# SHIPIT_HTTPS_PORT picks another port than 443; it becomes part of the address.
set -uo pipefail

SHIPIT_DIR="${SHIPIT_DIR:-/opt/shipit}"
STATE_DIR="${SHIPIT_HTTPS_STATE_DIR:-/etc/shipit/tailnet-https}"
TOOLS_DIR="${SHIPIT_HTTPS_TOOLS_DIR:-/usr/local/lib/shipit}"
UNIT_DIR="${SHIPIT_SYSTEMD_UNIT_DIR:-/etc/systemd/system}"
CONFIG_FILE="$STATE_DIR/config"
TOKEN_FILE="$STATE_DIR/token"
ADDRESS_FILE="$STATE_DIR/address"
PEM_FILE="$STATE_DIR/haproxy.pem"
PROXY_CONFIG="$STATE_DIR/haproxy.cfg"
# Read by the orchestrator (tailnet-https-notice.ts); holds no secret.
STATUS_FILE="$SHIPIT_DIR/.tailnet-https-status.json"
UNIT="shipit-tailnet-https.service"
SIDECAR_IMAGE="shipit-egress-sidecar:prod"
API="https://desec.io/api/v1"

# A bump changes all three lines; the sums are in the release's checksums file.
LEGO_VERSION="5.10.3"
LEGO_SHA256_amd64="7cc659e72831edb002a772269b8c23eddb258f620ab2b3406bda52ea3223aa24"
LEGO_SHA256_arm64="0332bfe7917da3799c1d0e0cba9e4720bdcb757cd7bd2d25495580079be42999"

NAME="" ZONE="" PART="" PORT="443"
TOKEN=""
DESEC_STATUS="" DESEC_BODY=""

fail() {
  echo "" >&2
  echo "Error: $1" >&2
  shift
  local line
  for line in "$@"; do echo "       $line" >&2; done
  exit 1
}

# --- deSEC -------------------------------------------------------------------

# desec <method> <path> [json]: sets DESEC_STATUS (000 without an answer) and DESEC_BODY.
# The token goes in over stdin, so it never shows in the process list.
desec() {
  local out args=(-sS --max-time 30 -K - -X "$1" -w '\n%{http_code}')
  [ -n "${3:-}" ] && args+=(-H "Content-Type: application/json" --data "$3")
  out="$(printf 'header = "Authorization: Token %s"\n' "$TOKEN" | curl "${args[@]}" "$API$2" 2>&1)" || true
  DESEC_STATUS="${out##*$'\n'}"
  DESEC_BODY="${out%$'\n'*}"
  [[ "$DESEC_STATUS" =~ ^2 ]]
}

desec_reason() {
  local detail
  detail="$(jq -r '[.. | strings] | join(" ")' <<<"$DESEC_BODY" 2>/dev/null)" || detail=""
  printf 'deSEC answered %s: %s' "$DESEC_STATUS" "$(printf '%s' "${detail:-$DESEC_BODY}" | tr '\n' ' ' | cut -c1-300)"
}

# Limited tokens may not list tokens, so this tells the two kinds apart.
token_kind() {
  desec GET /auth/tokens/ && { echo full; return; }
  case "$DESEC_STATUS" in
    403) echo limited ;;
    401) echo invalid ;;
    *) echo unknown ;;
  esac
}

# The deSEC domain that holds NAME; empty when the account has none.
find_zone() {
  desec GET "/domains/?owns_qname=$NAME" || return 1
  ZONE="$(jq -r '.[0].name // empty' <<<"$DESEC_BODY")"
  PART="${NAME%".$ZONE"}"
}

# Prints the address NAME points to now; nothing when it is free.
current_address() {
  desec GET "/domains/$ZONE/rrsets/?subname=$PART&type=A" || return 1
  jq -r '.[0].records[0] // empty' <<<"$DESEC_BODY"
}

write_address() {
  local ip="$1" ttl
  desec GET "/domains/$ZONE/" || return 1
  ttl="$(jq -r '.minimum_ttl // 3600' <<<"$DESEC_BODY")"
  desec PATCH "/domains/$ZONE/rrsets/" "$(jq -nc --arg part "$PART" --arg ip "$ip" --argjson ttl "$ttl" \
    '[$part, "*." + $part | {subname: ., type: "A", ttl: $ttl, records: [$ip]}]')" || return 1
  printf '%s\n' "$ip" > "$ADDRESS_FILE"
}

token_label() { printf 'ShipIt %s' "$NAME"; }

# Ids of the limited tokens that an earlier run made for NAME.
earlier_tokens() {
  desec GET /auth/tokens/ || return 1
  jq -r --arg label "$(token_label)" '.[] | select(.name == $label) | .id' <<<"$DESEC_BODY"
}

# With the full token in TOKEN: makes a token that can write three records of NAME, and
# removes the earlier ones, so a replaced server can no longer change the name.
# Sets LIMITED_TOKEN.
make_limited_token() {
  local earlier id policy
  earlier="$(earlier_tokens)" || return 1
  desec POST /auth/tokens/ "$(jq -nc --arg label "$(token_label)" '{name: $label}')" || return 1
  id="$(jq -r '.id' <<<"$DESEC_BODY")"
  LIMITED_TOKEN="$(jq -r '.token' <<<"$DESEC_BODY")"
  # deSEC wants the default rule first. Until it is there, the new token can write everything.
  while IFS= read -r policy; do
    if ! desec POST "/auth/tokens/$id/policies/rrsets/" "$policy"; then
      local status="$DESEC_STATUS" body="$DESEC_BODY"
      desec DELETE "/auth/tokens/$id/"
      DESEC_STATUS="$status" DESEC_BODY="$body"
      return 1
    fi
  done < <(jq -nc --arg zone "$ZONE" --arg part "$PART" '
    {domain: null, subname: null, type: null, perm_write: false},
    ([$part, "A"], ["*." + $part, "A"], ["_acme-challenge." + $part, "TXT"]
      | {domain: $zone, subname: .[0], type: .[1], perm_write: true})')
  for id in $earlier; do desec DELETE "/auth/tokens/$id/"; done
  return 0
}

# --- Questions ---------------------------------------------------------------

confirm() {
  local reply=""
  [ -t 0 ] || return 1
  read -rp "$1 [y/N]: " reply
  [[ "$reply" =~ ^([yY]|[yY][eE][sS])$ ]]
}

check_name() {
  NAME="$(printf '%s' "$NAME" | tr '[:upper:]' '[:lower:]')"
  NAME="${NAME#https://}"
  NAME="${NAME%/}"
  NAME="${NAME%.}"
  local label='[a-z0-9]([a-z0-9-]*[a-z0-9])?'
  [[ "$NAME" =~ ^$label(\.$label){2,}$ ]] && [ "${#NAME}" -le 180 ] \
    || fail "'$NAME' is not a name this server can use." \
      "Give the shared name with a part for this server in front, for example" \
      "alice.ship.example.com."
  if [[ "$NAME" =~ ^[^.]+\.dedyn\.io$ ]]; then
    fail "$NAME is the shared name itself." \
      "Put a part for this server in front, for example alice.$NAME."
  fi
}

ask_token() {
  TOKEN="${SHIPIT_DESEC_TOKEN:-}"
  if [ -z "$TOKEN" ] && [ -t 0 ]; then
    read -rsp "  deSEC token (not shown): " TOKEN
    echo ""
  fi
  [ -n "$TOKEN" ] || fail "no deSEC token given." \
    "Without a terminal, set SHIPIT_DESEC_TOKEN."
  [[ "$TOKEN" =~ ^[A-Za-z0-9_-]+$ ]] || fail "that is not a deSEC token."
}

print_dns_steps() {
  local ds
  echo ""
  echo "  Hand $ZONE to deSEC: add these records where the domain's DNS is now."
  echo ""
  if desec GET "/domains/$ZONE/rrsets/?subname=&type=NS"; then
    jq -r --arg zone "$ZONE" '.[0].records[]? | "      \($zone)   NS   \(.)"' <<<"$DESEC_BODY"
  fi
  if desec GET "/domains/$ZONE/"; then
    ds="$(jq -r --arg zone "$ZONE" '.keys[]?.ds[]? | "      \($zone)   DS   \(.)"' <<<"$DESEC_BODY")"
    if [ -n "$ds" ]; then
      echo ""
      echo "  If the domain uses DNSSEC, also add:"
      echo ""
      echo "$ds"
    fi
  fi
  echo ""
}

# Creates the shared name in the account when the full token's account does not have it yet.
ensure_zone() {
  local kind="$1"
  find_zone || fail "could not read the deSEC account." "$(desec_reason)"
  if [ "$ZONE" = "$NAME" ]; then
    fail "$NAME is the shared name itself." \
      "Put a part for this server in front, for example alice.$NAME."
  fi
  [ -n "$ZONE" ] && return 0
  ZONE="${NAME#*.}"
  PART="${NAME%%.*}"
  [ "$kind" = "full" ] || fail "this token's deSEC account does not hold $ZONE." \
    "Check the name, and that the token comes from the account that holds it."
  echo "==> Creating $ZONE at deSEC..."
  if ! desec POST /domains/ "$(jq -nc --arg zone "$ZONE" '{name: $zone}')"; then
    [[ "$ZONE" != *.dedyn.io ]] || fail "could not create $ZONE at deSEC." "$(desec_reason)" \
      "deSEC stopped giving out new dedyn.io names in September 2026. Use a part of a" \
      "domain you own instead, for example alice.ship.example.com."
    fail "could not create $ZONE at deSEC." "$(desec_reason)" \
      "The token needs the permission to create domains, or create $ZONE on desec.io."
  fi
  [[ "$ZONE" == *.dedyn.io ]] && return 0
  print_dns_steps
  echo "  Then run this script again. Nothing on this server was changed."
  exit 0
}

require_tools() {
  local missing=() pkg
  for pkg in "$@"; do command -v "$pkg" >/dev/null 2>&1 || missing+=("$pkg"); done
  [ "${#missing[@]}" -eq 0 ] && return 0
  echo "==> Installing ${missing[*]}..."
  { apt-get update -qq && apt-get install -y -qq "${missing[@]}"; } >/dev/null \
    || fail "could not install ${missing[*]}."
  # The package starts a service of its own, which nothing here uses.
  if [[ " ${missing[*]} " == *" haproxy "* ]]; then
    systemctl disable --now haproxy.service >/dev/null 2>&1 || true
  fi
}

# --- Certificate -------------------------------------------------------------

# Prints the path of the pinned lego. A failed download falls back to an installed one.
ensure_lego() {
  local arch sum tmp bin="$TOOLS_DIR/lego-$LEGO_VERSION" old
  [ -x "$bin" ] && { echo "$bin"; return 0; }
  case "$(uname -m)" in
    x86_64) arch=amd64 sum="$LEGO_SHA256_amd64" ;;
    aarch64) arch=arm64 sum="$LEGO_SHA256_arm64" ;;
    *) echo "no lego build for $(uname -m)" >&2; return 1 ;;
  esac
  mkdir -p "$TOOLS_DIR"
  tmp="$(mktemp -d)"
  if curl -fsSL --max-time 300 -o "$tmp/lego.tar.gz" \
      "https://github.com/go-acme/lego/releases/download/v$LEGO_VERSION/lego_v${LEGO_VERSION}_linux_$arch.tar.gz" >&2 \
    && echo "$sum  $tmp/lego.tar.gz" | sha256sum -c --status \
    && tar -xzf "$tmp/lego.tar.gz" -C "$tmp" lego \
    && install -m 755 "$tmp/lego" "$bin.new" && mv -f "$bin.new" "$bin"; then
    rm -rf "$tmp"
    for old in "$TOOLS_DIR"/lego-*; do [ "$old" = "$bin" ] || rm -f "$old"; done
    echo "$bin"
    return 0
  fi
  rm -rf "$tmp"
  for old in "$TOOLS_DIR"/lego-*; do
    [ -x "$old" ] && { echo "$old"; return 0; }
  done
  echo "could not download lego $LEGO_VERSION from GitHub, or its checksum did not match" >&2
  return 1
}

# Gets the certificate, or renews it when it is due. Sets CERT_ERROR on failure.
update_certificate() {
  local lego log rc=0
  CERT_ERROR=""
  log="$(mktemp)"
  if ! lego="$(ensure_lego 2>"$log")"; then
    CERT_ERROR="$(tail -n1 "$log" | cut -c1-300)"
    rm -f "$log"
    return 1
  fi
  DESEC_TOKEN="$TOKEN" DESEC_PROPAGATION_TIMEOUT="${DESEC_PROPAGATION_TIMEOUT:-300}" \
    timeout 1200 "$lego" run --accept-tos --path "$STATE_DIR/acme" --cert.name shipit \
      --dns desec --domains "$NAME" --domains "*.$NAME" --force-cert-domains --no-random-sleep \
      >"$log" 2>&1 || rc=$?
  cat "$log"
  if [ "$rc" -ne 0 ]; then
    CERT_ERROR="$(grep -v '^[[:space:]]*$' "$log" | tail -n1 | sed 's/^.* ERROR Error error="//; s/"$//; s/\\"/"/g' | cut -c1-400)"
    [ "$rc" -eq 124 ] && CERT_ERROR="lego did not finish within 20 minutes"
    rm -f "$log"
    return 1
  fi
  rm -f "$log"
  (umask 077; cat "$STATE_DIR/acme/certificates/shipit.crt" "$STATE_DIR/acme/certificates/shipit.key" \
    > "$PEM_FILE.new") && mv -f "$PEM_FILE.new" "$PEM_FILE"
}

cert_date() {
  local value
  value="$(openssl x509 -in "$PEM_FILE" -noout "$1" 2>/dev/null)" || return 1
  date -u -d "${value#*=}" +%Y-%m-%dT%H:%M:%SZ
}

write_status() {
  local next
  next="$(jq -nc --arg name "$NAME" --arg from "$(cert_date -startdate)" --arg to "$(cert_date -enddate)" \
    --arg cert "$CERT_ERROR" --arg address "$ADDRESS_ERROR" \
    '{name: $name, notBefore: $from, notAfter: $to, certificateError: $cert, addressError: $address}')"
  [ "$next" = "$(cat "$STATUS_FILE" 2>/dev/null)" ] && return 0
  printf '%s\n' "$next" > "$STATUS_FILE.new" && chmod 644 "$STATUS_FILE.new" \
    && mv -f "$STATUS_FILE.new" "$STATUS_FILE"
}

# --- Serving -----------------------------------------------------------------

tailnet_ip() { tailscale ip -4 2>/dev/null | head -n1; }

# docs/319-api-reach-through-host req 6: no tailnet listener without this.
sessions_are_kept_away() {
  docker run --rm --network none --cap-add NET_ADMIN \
    --entrypoint /usr/local/bin/probe-firewall.sh "$SIDECAR_IMAGE" >/dev/null 2>&1
}

write_proxy_config() {
  cat > "$PROXY_CONFIG" <<EOF
# GENERATED by deployment/vps/tailnet-https.sh, rewritten on every start.
global
  user haproxy
  group haproxy
  # Node accepts 16 KB of headers, more than HAProxy's default buffer leaves room for.
  tune.bufsize 32768
  ssl-default-bind-options ssl-min-ver TLSv1.2

defaults
  mode http
  # Node closes idle connections by itself; reusing one at that moment would lose a request.
  option http-server-close
  option clitcpka
  timeout connect 10s
  timeout http-request 60s
  timeout http-keep-alive 60s
  # Previews and terminals can be silent for hours.
  timeout client 24h
  timeout server 24h
  timeout tunnel 24h

frontend https
  bind $1:$PORT ssl crt $PEM_FILE alpn h2,http/1.1
  http-request set-header X-Forwarded-Proto https
  default_backend shipit

backend shipit
  server shipit 127.0.0.1:4123
EOF
}

proxy_pid=""
stop_proxy() {
  [ -n "$proxy_pid" ] || return 0
  kill "$proxy_pid" 2>/dev/null || true
  wait "$proxy_pid" 2>/dev/null || true
  proxy_pid=""
}

read_config() {
  [ -f "$CONFIG_FILE" ] && [ -f "$TOKEN_FILE" ] || return 1
  # shellcheck source=/dev/null
  . "$CONFIG_FILE"
  TOKEN="$(cat "$TOKEN_FILE")"
}

# Follows a changed tailnet address, unless another server took the name since.
follow_address() {
  local ip="$1" ours now
  ours="$(cat "$ADDRESS_FILE" 2>/dev/null)"
  ADDRESS_ERROR=""
  [ "$ip" = "$ours" ] && return 0
  if ! now="$(current_address)"; then
    ADDRESS_ERROR="$NAME could not be moved to $ip. $(desec_reason)"
  elif [ -n "$now" ] && [ "$now" != "$ours" ] && [ "$now" != "$ip" ]; then
    ADDRESS_ERROR="$NAME now points to $now, another server. Run the setup again to pick a name."
  elif write_address "$ip"; then
    echo "$NAME now points to $ip."
    return 0
  else
    ADDRESS_ERROR="$NAME could not be moved to $ip. $(desec_reason)"
  fi
  echo "$ADDRESS_ERROR" >&2
  return 1
}

serve() {
  local ip bound="" cert_due=0 address_due=0 before
  read_config || fail "not set up yet. Run: bash $SHIPIT_DIR/deployment/vps/tailnet-https.sh"
  trap 'stop_proxy; exit 0' INT TERM
  trap stop_proxy EXIT
  CERT_ERROR="" ADDRESS_ERROR=""

  until sessions_are_kept_away; do
    echo "Not serving: the egress sidecar check did not pass, so ShipIt cannot keep sessions away from this machine. Checking again in 60 s."
    sleep 60 & wait $!
  done

  while true; do
    ip="$(tailnet_ip)"
    if [ -n "$proxy_pid" ] && ! kill -0 "$proxy_pid" 2>/dev/null; then proxy_pid=""; fi
    if [ -n "$ip" ] && { [ "$ip" != "$bound" ] || [ -z "$proxy_pid" ]; }; then
      [ "$ip" = "$bound" ] || address_due=0
      stop_proxy
      write_proxy_config "$ip"
      haproxy -W -db -f "$PROXY_CONFIG" &
      proxy_pid=$!
      bound="$ip"
    fi
    if [ -n "$ip" ] && [ "$SECONDS" -ge "$address_due" ]; then
      follow_address "$ip"
      address_due=$((SECONDS + 300))
    fi
    if [ "$SECONDS" -ge "$cert_due" ]; then
      before="$(sha256sum "$PEM_FILE" 2>/dev/null)"
      if update_certificate && [ "$before" != "$(sha256sum "$PEM_FILE")" ]; then
        echo "New certificate, valid until $(cert_date -enddate)."
        # The master process loads the new file; open connections stay.
        [ -n "$proxy_pid" ] && kill -USR2 "$proxy_pid"
      fi
      cert_due=$((SECONDS + 43200))
    fi
    write_status
    # `wait` lets a stop signal through at once.
    sleep 10 & wait $!
  done
}

# --- Commands ----------------------------------------------------------------

port_holder() {
  local ip="$1"
  ss -ltnpH "sport = :$PORT" 2>/dev/null | awk -v ip="$ip" -v port="$PORT" '
    $4 == ip ":" port || $4 == "0.0.0.0:" port || $4 == "*:" port || $4 == "[::]:" port' \
    | grep -o '"[^"]*"' | tr -d '"' | sort -u | paste -sd, -
}

setup() {
  local ip kind now earlier_name="" earlier_port="" LIMITED_TOKEN="" holder url
  echo "==> ShipIt — https over Tailscale (the http address stays as it is)"

  sessions_are_kept_away || fail "https access was not added." \
    "ShipIt's egress sidecar did not run on this host, so ShipIt cannot keep sessions" \
    "away from this machine, and it listens on 127.0.0.1 only." \
    "If ShipIt was never deployed here, run deployment/vps/deploy.sh first."
  ip="$(tailnet_ip)"
  [ -n "$ip" ] || fail "this server is not connected to Tailscale." \
    "Run bash $SHIPIT_DIR/deployment/vps/tailscale.sh first."
  require_tools curl jq openssl haproxy

  if read_config; then
    earlier_name="$NAME" earlier_port="$PORT"
    echo "    This server is set up as $NAME. Enter keeps it."
  fi
  PORT="${SHIPIT_HTTPS_PORT:-$PORT}"
  if [ -n "${SHIPIT_HTTPS_NAME:-}" ]; then
    NAME="$SHIPIT_HTTPS_NAME"
  elif [ -t 0 ]; then
    echo ""
    echo "  The name for this server: the shared name with a part for this server in front,"
    echo "  for example alice.ship.example.com."
    read -rp "  Name${earlier_name:+ [$earlier_name]}: " NAME
    NAME="${NAME:-$earlier_name}"
  fi
  [ -n "$NAME" ] || fail "no name given." "Without a terminal, set SHIPIT_HTTPS_NAME."
  check_name
  if [ "$NAME" != "$earlier_name" ] || [ -n "${SHIPIT_DESEC_TOKEN:-}" ] \
    || ! desec GET "/domains/?owns_qname=$NAME"; then
    ask_token
  fi

  if ! systemctl is-active --quiet "$UNIT" 2>/dev/null || [ "$PORT" != "$earlier_port" ]; then
    holder="$(port_holder "$ip")"
    [ -z "$holder" ] || fail "port $PORT is already in use ($holder)." \
      "Nothing was changed. Pick another port, which becomes part of the address:" \
      "    SHIPIT_HTTPS_PORT=8443 bash $SHIPIT_DIR/deployment/vps/tailnet-https.sh"
  fi

  kind="$(token_kind)"
  case "$kind" in
    invalid) fail "deSEC does not accept this token." ;;
    unknown) desec GET /auth/tokens/; fail "could not reach deSEC." "$(desec_reason)" ;;
  esac
  ensure_zone "$kind"

  now="$(current_address)" || fail "could not read $NAME at deSEC." "$(desec_reason)"
  if [ -n "$now" ] && [ "$now" != "$ip" ] \
    && ! { [ "$NAME" = "$earlier_name" ] && [ "$now" = "$(cat "$ADDRESS_FILE" 2>/dev/null)" ]; }; then
    echo ""
    echo "  $NAME already points to $now. This server is $ip."
    if [ "${SHIPIT_HTTPS_REPLACE:-}" != "1" ] \
      && ! confirm "  Does this server replace the one at $now?"; then
      fail "nothing was changed." "Run this again with another name."
    fi
  fi

  if [ "$kind" = "full" ]; then
    echo "==> Making a token that can change only $NAME..."
    make_limited_token || fail "could not make a limited token." "$(desec_reason)"
    TOKEN="$LIMITED_TOKEN"
  fi

  mkdir -p "$STATE_DIR"
  chmod 700 "$STATE_DIR"
  echo "==> Pointing $NAME to $ip..."
  write_address "$ip" || fail "this token cannot change $NAME." "$(desec_reason)"
  (umask 077
    printf '%s\n' "$TOKEN" > "$TOKEN_FILE"
    printf 'NAME=%s\nZONE=%s\nPART=%s\nPORT=%s\n' "$NAME" "$ZONE" "$PART" "$PORT" > "$CONFIG_FILE")

  echo "==> Getting the certificate (this can take a few minutes)..."
  if ! update_certificate; then
    [[ "$ZONE" == *.dedyn.io ]] || print_dns_steps
    fail "could not get the certificate." "$CERT_ERROR" \
      "Run this again; it continues where it stopped."
  fi

  echo "==> Starting the https service..."
  cp "$SHIPIT_DIR/deployment/vps/$UNIT" "$UNIT_DIR/$UNIT"
  systemctl daemon-reload
  systemctl enable "$UNIT" >/dev/null 2>&1
  systemctl restart "$UNIT"

  if ! curl -fsS --noproxy '*' --max-time 10 -H "Host: $NAME:$PORT" -o /dev/null \
    http://127.0.0.1:4123/api/bootstrap 2>/dev/null; then
    echo "==> Restarting ShipIt, so that it answers to the new name..."
    bash "$SHIPIT_DIR/deployment/vps/restart.sh" || fail "ShipIt did not restart."
  fi

  url="https://$NAME"
  [ "$PORT" = "443" ] || url="$url:$PORT"
  echo "==> Checking $url..."
  local i ok=0
  for i in $(seq 1 60); do
    if curl -fsS --noproxy '*' --max-time 5 --resolve "$NAME:$PORT:$ip" -o /dev/null "$url/api/bootstrap" 2>/dev/null; then
      ok=1
      break
    fi
    sleep 2
  done
  [ "$ok" = "1" ] || fail "ShipIt does not answer at $url yet." \
    "Last lines of the service:" \
    "$(journalctl -u "$UNIT" -n 5 --no-pager 2>/dev/null)"

  echo ""
  echo "  Https is ready, for ShipIt and for previews. Worth knowing:"
  echo "    - The certificate renews by itself. ShipIt shows a warning if that fails."
  echo "    - The name is public, and so is its Tailscale address. Only your tailnet can open it."
  echo "    - A device that cannot find the name uses a DNS server that hides private"
  echo "      addresses. deployment/README.md says how to fix that in Tailscale."
  echo ""
  echo "======================================================================="
  echo "  Open ShipIt at   $url"
  echo "======================================================================="
  echo ""
}

make_teammate_token() {
  local LIMITED_TOKEN=""
  NAME="${1:-}"
  [ -n "$NAME" ] || fail "no name given." \
    "Example: tailnet-https.sh token bob.ship.example.com"
  require_tools curl jq
  check_name
  echo "  This needs the full token of the deSEC account."
  ask_token
  case "$(token_kind)" in
    full) ;;
    limited) fail "this token is limited itself; only a full one can make others." ;;
    invalid) fail "deSEC does not accept this token." ;;
    *) desec GET /auth/tokens/; fail "could not reach deSEC." "$(desec_reason)" ;;
  esac
  ensure_zone full
  if [ -n "$(earlier_tokens)" ] && [ "${SHIPIT_HTTPS_REPLACE:-}" != "1" ] \
    && ! confirm "  $NAME already has a token. Make a new one, so that the old one stops working?"; then
    fail "nothing was changed."
  fi
  make_limited_token || fail "could not make a limited token." "$(desec_reason)"
  echo ""
  echo "  For the server $NAME. It can change only that name:"
  echo ""
  echo "      $LIMITED_TOKEN"
  echo ""
  echo "  Send it over a private channel. On that server, your teammate runs"
  echo "  bash /opt/shipit/deployment/vps/tailnet-https.sh and enters the name and this token."
  echo ""
}

if [ "$(id -u)" -ne 0 ]; then
  fail "run as root, e.g. sudo bash $SHIPIT_DIR/deployment/vps/tailnet-https.sh"
fi

case "${1:-}" in
  "") setup ;;
  token) make_teammate_token "${2:-}" ;;
  serve) serve ;;
  *) fail "unknown command '$1'." "Use no command to set up, or: token <name>" ;;
esac
