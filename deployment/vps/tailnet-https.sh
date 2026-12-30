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
# A setup collects its files here until it has a certificate, so a failed one leaves a running name alone.
PENDING_DIR="$STATE_DIR/pending"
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

# PART is empty when NAME is the deSEC domain itself.
NAME="" ZONE="" PART="" PORT="443"
TOKEN="" TOKEN_KIND="" LIMITED_TOKEN="" EARLIER_TOKENS="" POINTS_TO=""
DESEC_STATUS="" DESEC_BODY=""

fail() {
  echo "" >&2
  echo "Error: $1" >&2
  shift
  local line
  for line in "$@"; do echo "       $line" >&2; done
  exit 1
}

# desec <method> <path> [json]: sets DESEC_STATUS (000 without an answer) and DESEC_BODY.
# deSEC takes two changes a second, so a refusal for that is tried again.
# The token goes in over stdin, so it never shows in the process list.
desec() {
  local out rc wait_s tries=0 args=(-sS --max-time 30 -K - -X "$1" -w '\n%header{retry-after}\n%{http_code}')
  [ -n "${3:-}" ] && args+=(-H "Content-Type: application/json" --data "$3")
  while true; do
    rc=0
    out="$(printf 'header = "Authorization: Token %s"\n' "$TOKEN" | curl "${args[@]}" "$API$2" 2>&1)" || rc=$?
    DESEC_STATUS="${out##*$'\n'}"
    out="${out%$'\n'*}"
    wait_s="${out##*$'\n'}"
    DESEC_BODY="${out%$'\n'*}"
    [ "$rc" -eq 0 ] || DESEC_STATUS=000
    tries=$((tries + 1))
    [ "$DESEC_STATUS" = "429" ] && [ "$tries" -lt 4 ] && [[ "$wait_s" =~ ^[0-9]+$ ]] && [ "$wait_s" -le 60 ] || break
    sleep $((wait_s + 1))
  done
  [[ "$DESEC_STATUS" =~ ^2 ]]
}

desec_reason() {
  local detail
  detail="$(jq -r '[.. | strings] | join(" ")' <<<"$DESEC_BODY" 2>/dev/null)" || detail=""
  printf 'deSEC answered %s: %s' "$DESEC_STATUS" "$(printf '%s' "${detail:-$DESEC_BODY}" | tr '\n' ' ' | cut -c1-300)"
}

# Limited tokens may not list tokens, so this tells the two kinds apart. Sets TOKEN_KIND.
check_token() {
  if desec GET /auth/tokens/; then
    TOKEN_KIND=full
    return 0
  fi
  case "$DESEC_STATUS" in
    403) TOKEN_KIND=limited ;;
    401) fail "deSEC does not accept this token." ;;
    *) fail "could not reach deSEC." "$(desec_reason)" ;;
  esac
}

# The deSEC domain that holds NAME; empty when the account has none.
find_zone() {
  desec GET "/domains/?owns_qname=$NAME" || return 1
  ZONE="$(jq -r '.[0].name // empty' <<<"$DESEC_BODY")"
  PART=""
  [ "$NAME" = "$ZONE" ] || PART="${NAME%".$ZONE"}"
}

# Sets POINTS_TO to every address that NAME and the names below it point to now. $1 is A or AAAA.
read_addresses() {
  local part found
  POINTS_TO=""
  for part in "$PART" "*${PART:+.$PART}"; do
    desec GET "/domains/$ZONE/rrsets/?subname=$part&type=$1" || return 1
    found="$(jq -er 'if type == "array" then [.[].records[]] | join(" ") else error end' <<<"$DESEC_BODY" 2>/dev/null)" \
      || return 1
    POINTS_TO+=" $found"
  done
}

# Prints the addresses in POINTS_TO that are none of the given ones.
other_addresses() {
  local ip others=""
  for ip in $POINTS_TO; do
    [[ " $* $others " == *" $ip "* ]] || others="${others:+$others }$ip"
  done
  printf '%s' "$others"
}

write_address() {
  local ip="$1" ttl
  desec GET "/domains/$ZONE/" || return 1
  ttl="$(jq -r '.minimum_ttl // 3600' <<<"$DESEC_BODY")"
  desec PATCH "/domains/$ZONE/rrsets/" "$(jq -nc --arg part "$PART" --arg below "*${PART:+.$PART}" --arg ip "$ip" --argjson ttl "$ttl" \
    '[$part, $below | {subname: ., type: "A", ttl: $ttl, records: [$ip]}]')" || return 1
  printf '%s\n' "$ip" > "$ADDRESS_FILE"
}

# Whether the token may change one record. deSEC checks the right, and removing a record that
# does not exist changes nothing.
may_write() {
  desec PATCH "/domains/$ZONE/rrsets/" "$(jq -nc --arg part "$1" --arg type "$2" \
    '[{subname: $part, type: $type, records: []}]')"
}

# A token without the right to manage tokens can still change the whole account.
check_limited_token() {
  local type probe="shipit-check-$RANDOM$RANDOM" proof="_acme-challenge${PART:+.$PART}"
  # Only while no certificate is on its way: the check would remove its proof.
  desec GET "/domains/$ZONE/rrsets/?subname=$proof&type=TXT" \
    || fail "could not check the token." "$(desec_reason)"
  if [ "$DESEC_BODY" = "[]" ]; then
    may_write "$proof" TXT || fail "this token cannot change $NAME." "$(desec_reason)"
  fi
  for type in A TXT; do
    if may_write "$probe" "$type"; then
      fail "this token can change more than $NAME, so this server must not keep it." \
        "Give a token that may manage tokens: the script then makes a limited one and keeps only that." \
        "Or a limited one, from: tailnet-https.sh token $NAME"
    fi
    [ "$DESEC_STATUS" = "403" ] || fail "could not check the token." "$(desec_reason)"
  done
}

# deSEC takes 64 characters.
token_label() {
  local label="ShipIt $NAME"
  [ "${#label}" -le 64 ] || label="${label:0:55}-$(printf '%s' "$NAME" | sha256sum | cut -c1-8)"
  printf '%s' "$label"
}

# Sets EARLIER_TOKENS to the ids of the limited tokens that an earlier run made for NAME.
find_earlier_tokens() {
  desec GET /auth/tokens/ || return 1
  EARLIER_TOKENS="$(jq -r --arg label "$(token_label)" '.[] | select(.name == $label) | .id' <<<"$DESEC_BODY")"
}

# With the full token in TOKEN: makes a token that can write three records of NAME.
# Sets LIMITED_TOKEN, and EARLIER_TOKENS for remove_earlier_tokens.
make_limited_token() {
  local id policy policies
  find_earlier_tokens || return 1
  policies="$(jq -nc --arg zone "$ZONE" --arg part "$PART" --arg suffix "${PART:+.$PART}" '
    ([$part, "A"], ["*" + $suffix, "A"], ["_acme-challenge" + $suffix, "TXT"])
      | {domain: $zone, subname: .[0], type: .[1], perm_write: true}')" || return 1
  # auto_policy creates the token together with the rule that forbids every write.
  desec POST /auth/tokens/ "$(jq -nc --arg label "$(token_label)" '{name: $label, auto_policy: true}')" || return 1
  id="$(jq -r '.id' <<<"$DESEC_BODY")"
  LIMITED_TOKEN="$(jq -r '.token' <<<"$DESEC_BODY")"
  while IFS= read -r policy; do
    if ! desec POST "/auth/tokens/$id/policies/rrsets/" "$policy"; then
      local status="$DESEC_STATUS" body="$DESEC_BODY"
      desec DELETE "/auth/tokens/$id/"
      DESEC_STATUS="$status" DESEC_BODY="$body"
      return 1
    fi
  done <<<"$policies"
}

# With the full token in TOKEN: a replaced server can then no longer change the name.
remove_earlier_tokens() {
  local id left=""
  for id in $EARLIER_TOKENS; do desec DELETE "/auth/tokens/$id/" || left=1; done
  [ -z "$left" ] || warn_earlier_tokens
}

warn_earlier_tokens() {
  echo "    Warning: an earlier token for $NAME may still work. At desec.io, delete" >&2
  echo "    every token named '$(token_label)' but the newest one." >&2
}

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
      "Give a part of a domain you own, for example ship.example.com."
}

print_token_steps() {
  echo ""
  echo "  This needs a token from deSEC, a free DNS service. If you have none yet:"
  echo "    1. Create an account at https://desec.io and log in."
  echo "    2. Open Token Management (https://desec.io/tokens) and click + for a new token."
  echo "    3. Turn on 'Can create domains' and, in the advanced settings, 'Can manage tokens'."
  echo "    4. Click Save. Copy the secret and keep it in a password manager. deSEC shows it only once."
  echo ""
}

ask_token() {
  TOKEN="${SHIPIT_DESEC_TOKEN:-}"
  [ -n "$TOKEN" ] || print_token_steps
  if [ -z "$TOKEN" ] && [ -t 0 ]; then
    read -rsp "  deSEC token (not shown): " TOKEN
    echo ""
  fi
  [ -n "$TOKEN" ] || fail "no deSEC token given." \
    "Without a terminal, set SHIPIT_DESEC_TOKEN."
  [[ "$TOKEN" =~ ^[A-Za-z0-9_-]+$ ]] || fail "that is not a deSEC token."
}

print_dns_steps() {
  local ds ns=""
  if desec GET "/domains/$ZONE/rrsets/?subname=&type=NS"; then
    ns="$(jq -r --arg zone "$ZONE" '.[0].records[]? | "      \($zone)   NS   \(.)"' <<<"$DESEC_BODY")"
  fi
  if [ -z "$ns" ]; then
    echo "  Could not read the records that hand $ZONE to deSEC. $(desec_reason)" >&2
    echo "  desec.io shows them on the domain's page." >&2
    return 1
  fi
  echo ""
  echo "  Hand $ZONE to deSEC: add these records where the domain's DNS is now."
  echo "  They replace any other record of $ZONE there, and of names below it."
  echo ""
  echo "$ns"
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
  find_zone || fail "could not read the deSEC account." "$(desec_reason)"
  [ -n "$ZONE" ] && return 0
  ZONE="${NAME#*.}"
  PART="${NAME%%.*}"
  # The parent of ship.example.com is a whole domain, with its website and mail: hand over the part only.
  [[ "$ZONE" == *.*.* ]] || ZONE="$NAME" PART=""
  [ "$TOKEN_KIND" = "full" ] || fail "this token's deSEC account does not hold $ZONE." \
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
  if [ -n "$PART" ]; then
    echo ""
    echo "  This hands over all of $ZONE. To hand over only $NAME instead, delete"
    echo "  $ZONE at desec.io, create $NAME there, and add the records that desec.io"
    echo "  shows for it where the domain's DNS is now. Then run this script again."
  fi
  print_dns_steps || fail "$ZONE is created at deSEC, but not handed over yet." \
    "Add the records from desec.io where the domain is now, then run this script again."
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

# lego writes several files one after the other. After an interruption they can stay unusable for
# good, because lego then neither reads nor renews them.
stored_certificate_fits() {
  local public
  public="$(openssl x509 -in "$1.crt" -noout -pubkey 2>/dev/null)" && jq -e . "$1.json" >/dev/null 2>&1 \
    && [ "$public" = "$(openssl pkey -in "$1.key" -pubout 2>/dev/null)" ]
}

# Gets the certificate, or renews it when it is due, and writes it to $1. Sets CERT_ERROR on failure.
update_certificate() {
  local pem="$1" lego log rc=0 cert="$STATE_DIR/acme/certificates/$NAME"
  CERT_ERROR=""
  log="$(mktemp)"
  if ! lego="$(ensure_lego 2>"$log")"; then
    CERT_ERROR="$(tail -n1 "$log" | cut -c1-300)"
    rm -f "$log"
    return 1
  fi
  stored_certificate_fits "$cert" || rm -f "$cert".*
  DESEC_TOKEN="$TOKEN" DESEC_PROPAGATION_TIMEOUT="${DESEC_PROPAGATION_TIMEOUT:-300}" \
    timeout -k 30 1200 "$lego" run --accept-tos --path "$STATE_DIR/acme" --cert.name "$NAME" \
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
  if ! stored_certificate_fits "$cert"; then
    CERT_ERROR="lego did not leave a usable certificate"
    return 1
  fi
  if ! (umask 077; cat "$cert.crt" "$cert.key" > "$pem.new") || ! mv -f "$pem.new" "$pem"; then
    CERT_ERROR="could not write $pem"
    return 1
  fi
}

cert_date() {
  local value
  value="$(openssl x509 -noout "$1" <<<"$SERVED" 2>/dev/null)" || return 1
  date -u -d "${value#*=}" +%Y-%m-%dT%H:%M:%SZ
}

# Asks HAProxy itself, so a certificate that it did not load, or a port it could not take, shows.
check_served() {
  local ip="$1" served
  served="$(timeout 10 openssl s_client -connect "$ip:$PORT" -servername "$NAME" </dev/null 2>/dev/null \
    | openssl x509 2>/dev/null)"
  if [ -z "$served" ]; then
    SERVE_ERROR="HAProxy does not answer on $ip:$PORT."
    return 1
  fi
  SERVED="$served"
  if [ "$served" != "$(openssl x509 -in "$PEM_FILE" 2>/dev/null)" ]; then
    # Right after a renewal this is normal; only the second time it is an error.
    [ "$failed_checks" -eq 0 ] || SERVE_ERROR="HAProxy has not loaded the new certificate."
    # The master process loads the new file; open connections stay.
    kill -USR2 "$proxy_pid"
    return 1
  fi
  SERVE_ERROR=""
}

write_status() {
  local next address="$NAME"
  [ "$PORT" = "443" ] || address="$NAME:$PORT"
  next="$(jq -nc --arg name "$address" --arg from "$(cert_date -startdate)" --arg to "$(cert_date -enddate)" \
    --arg cert "$CERT_ERROR" --arg access "$SERVE_ERROR$ADDRESS_ERROR" \
    '{name: $name, notBefore: $from, notAfter: $to, certificateError: $cert, accessError: $access}')"
  [ "$next" = "$(cat "$STATUS_FILE" 2>/dev/null)" ] && return 0
  printf '%s\n' "$next" > "$STATUS_FILE.new" && chmod 644 "$STATUS_FILE.new" \
    && mv -f "$STATUS_FILE.new" "$STATUS_FILE"
}

tailnet_ip() { timeout 10 tailscale ip -4 2>/dev/null | head -n1; }

# docs/319-api-reach-through-host req 6: no tailnet listener without this.
sessions_are_kept_away() {
  timeout 120 docker run --rm --network none --cap-add NET_ADMIN \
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
  local i
  [ -n "$proxy_pid" ] || return 0
  kill "$proxy_pid" 2>/dev/null || true
  for i in $(seq 1 50); do
    kill -0 "$proxy_pid" 2>/dev/null || break
    sleep 0.1
  done
  kill -KILL "$proxy_pid" 2>/dev/null || true
  proxy_pid=""
}

read_config() {
  [ -f "$1/config" ] && [ -f "$1/token" ] || return 1
  # shellcheck source=/dev/null
  . "$1/config"
  TOKEN="$(cat "$1/token")"
}

# Points NAME to this server, unless another server took it since.
follow_address() {
  local ip="$1" ours others
  ours="$(cat "$ADDRESS_FILE" 2>/dev/null)"
  if ! read_addresses A; then
    if [ "$DESEC_STATUS" = "401" ]; then
      ADDRESS_ERROR="deSEC does not accept this server's token any more. Another server may have replaced this one."
    elif [ "$ip" != "$ours" ]; then
      ADDRESS_ERROR="$NAME could not be moved to $ip. $(desec_reason)"
    fi
    return 1
  fi
  ADDRESS_ERROR=""
  if others="$(other_addresses "$ip" "$ours")" && [ -n "$others" ]; then
    ADDRESS_ERROR="$NAME now points to $others, another server. Run the setup again to pick a name."
  elif [ "$POINTS_TO" = " $ip $ip" ]; then
    printf '%s\n' "$ip" > "$ADDRESS_FILE"
    return 0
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
  local ip bound="" cert_pid="" cert_due=0 address_due=0 check_due=0 failed_checks=0 checked=""
  read_config "$STATE_DIR" || fail "not set up yet. Run: bash $SHIPIT_DIR/deployment/vps/tailnet-https.sh"
  trap 'stop_proxy; exit 0' INT TERM
  trap stop_proxy EXIT
  CERT_ERROR="" ADDRESS_ERROR="" SERVE_ERROR=""
  SERVED="$(openssl x509 -in "$PEM_FILE" 2>/dev/null)"

  until sessions_are_kept_away; do
    SERVE_ERROR="The egress sidecar check did not pass, so ShipIt cannot keep sessions away from this machine."
    echo "Not serving: $SERVE_ERROR Checking again in 60 s."
    write_status
    sleep 60 & wait $!
  done

  while true; do
    ip="$(tailnet_ip)"
    [ -n "$ip$proxy_pid" ] || SERVE_ERROR="This server has no Tailscale address."
    if [ -n "$proxy_pid" ] && ! kill -0 "$proxy_pid" 2>/dev/null; then
      proxy_pid=""
      SERVE_ERROR="HAProxy stopped on $bound:$PORT."
      if find_port_conflict "$bound"; then report_port_conflict; fi
    fi
    if [ -n "$ip" ] && { [ "$ip" != "$bound" ] || [ -z "$proxy_pid" ]; }; then
      [ "$ip" = "$bound" ] || address_due=0
      stop_proxy
      write_proxy_config "$ip"
      haproxy -W -db -f "$PROXY_CONFIG" &
      proxy_pid=$!
      bound="$ip"
      check_due=$((SECONDS + 5))
    fi
    if [ -n "$ip" ] && [ "$SECONDS" -ge "$address_due" ]; then
      # deSEC allows an account 2000 requests a day, for all its servers together.
      if follow_address "$ip"; then address_due=$((SECONDS + 3600)); else address_due=$((SECONDS + 300)); fi
    fi
    # In the background: a slow download or DNS check must not hold up the two steps above.
    if [ -n "$cert_pid" ] && ! kill -0 "$cert_pid" 2>/dev/null; then
      cert_pid=""
      CERT_ERROR="$(cat "$STATE_DIR/certificate-error" 2>/dev/null)"
      # Let's Encrypt allows five failures an hour.
      if [ -z "$CERT_ERROR" ]; then cert_due=$((SECONDS + 43200)); else cert_due=$((SECONDS + 3600)); fi
      check_due=0
    fi
    if [ -z "$cert_pid" ] && [ "$SECONDS" -ge "$cert_due" ]; then
      { update_certificate "$PEM_FILE"; printf '%s' "$CERT_ERROR" > "$STATE_DIR/certificate-error"; } &
      cert_pid=$!
    fi
    if [ -n "$proxy_pid" ] && [ "$SECONDS" -ge "$check_due" ]; then
      checked=1
      if check_served "$bound"; then
        failed_checks=0
        check_due=$((SECONDS + 300))
        # HAProxy answers this machine, but Serve gets what other devices send. A restart cannot
        # change that, so it is no failed check.
        if find_port_conflict "$bound" && [ "$PORT_HOLDER" = "Tailscale Serve" ]; then
          report_port_conflict
          check_due=$((SECONDS + 10))
        fi
      else
        failed_checks=$((failed_checks + 1))
        check_due=$((SECONDS + 10))
      fi
    fi
    # Right after a start nothing is known yet; the last status then stays.
    [ -z "$checked$SERVE_ERROR" ] || write_status
    # HAProxy runs but does not answer: systemd ends what is left of this run, a renewal
    # included, and starts a new one.
    [ "$failed_checks" -lt 12 ] || [ -n "$cert_pid" ] || fail "$SERVE_ERROR Starting again."
    # `wait` lets a stop signal through at once.
    sleep 10 & wait $!
  done
}

# Prints what listens on the port besides this service; nothing when it is free for HAProxy.
# ss shows a listener that is bound to one interface as 100.64.0.1%tailscale0:443, one for IPv4 and
# IPv6 as *:443, and one for IPv6 only as [::]:443, which leaves IPv4 free.
port_holder() {
  local line pid own others="" names
  while IFS= read -r line; do
    own=""
    for pid in $(grep -o 'pid=[0-9]*' <<<"$line" | cut -d= -f2); do
      own=1
      ps -ww -o cgroup= -p "$pid" 2>/dev/null | grep -qE "/${UNIT//./\\.}(/|\$)" || { own=""; break; }
    done
    [ -n "$own" ] || others+="$line"$'\n'
  done < <(ss -ltnpH "sport = :$PORT" 2>/dev/null | awk -v ip="$1" -v port="$PORT" '
    { address = $4; sub(/%[^:]*:/, ":", address) }
    address == ip ":" port || address == "0.0.0.0:" port || address == "*:" port || address == "[::ffff:" ip "]:" port \
      || address == "[::ffff:0.0.0.0]:" port')
  [ -n "$others" ] || return 0
  names="$(grep -o '"[^"]*"' <<<"$others" | tr -d '"' | sort -u | paste -sd, -)"
  printf '%s' "${names:-another program}"
}

# Prints what Tailscale Serve does on the port: first the flag that names the entry, or
# "foreground", then each address with its target. Nothing when Serve does not use the port.
serve_entry() {
  timeout 10 tailscale serve status --json 2>/dev/null | jq -r --arg port "$PORT" --arg ip "$1" '
    def entry($kind):
      .TCP[$port] as $tcp | select($tcp | .HTTPS or .HTTP or .TCPForward)
      | (if $tcp.HTTPS then "https" elif $tcp.HTTP then "http"
         elif $tcp.TerminateTLS then "tls-terminated-tcp" else "tcp" end) as $flag
      | ($kind // $flag),
        if $tcp.TCPForward then "tcp://\($tcp.TerminateTLS // $ip):\($port) -> \($tcp.TCPForward)"
        else (.Web // {} | to_entries[] | select(.key | endswith(":" + $port))
          | (.key | if $port == {https: "443", http: "80"}[$flag] then rtrimstr(":" + $port) else . end) as $host
          | .value.Handlers // {} | to_entries[]
          | "\($flag)://\($host)\(.key) -> \(.value | .Proxy // .Path // .Redirect // "a fixed text")")
        end;
    [entry(null)], [.Foreground // {} | .[] | entry("foreground")] | select(length > 0) | .[]' 2>/dev/null
}

# Sets PORT_HOLDER to what else uses the port, and for Tailscale Serve also SERVES and SERVE_OFF.
# An entry of Serve counts also while HAProxy listens: Tailscale hands it what other devices send.
find_port_conflict() {
  local entry
  PORT_HOLDER="" SERVES="" SERVE_OFF=""
  entry="$(serve_entry "$1")" || entry=""
  if [ -z "$entry" ]; then
    PORT_HOLDER="$(port_holder "$1")"
    [ -n "$PORT_HOLDER" ]
    return
  fi
  PORT_HOLDER="Tailscale Serve"
  SERVES="$(tail -n +2 <<<"$entry")"
  entry="$(head -n1 <<<"$entry")"
  [ "$entry" = foreground ] || SERVE_OFF="sudo tailscale serve --$entry=$PORT off"
}

# After find_port_conflict.
report_port_conflict() {
  SERVE_ERROR="Port $PORT is in use by $PORT_HOLDER${SERVE_OFF:+ (to turn it off: $SERVE_OFF)}."
}

# After find_port_conflict. $1 is the first line.
fail_port_conflict() {
  local free=8443 other serves
  [ "$PORT" != "$free" ] || free=9443
  other="    SHIPIT_HTTPS_PORT=$free bash $SHIPIT_DIR/deployment/vps/tailnet-https.sh"
  [ "$PORT_HOLDER" = "Tailscale Serve" ] \
    || fail "$1" "Pick another port, which becomes part of the address:" "$other"
  mapfile -t serves <<<"$SERVES"
  if [ -n "$SERVE_OFF" ]; then
    set -- "$1" "To free the port, turn off what is listed here, and nothing else:" "    $SERVE_OFF"
  else
    set -- "$1" "To free the port, stop the 'tailscale serve' command that runs in a terminal."
  fi
  fail "$1" "It serves:" "${serves[@]/#/    }" "${@:2}" \
    "What is listed then stops working. Run this setup again afterwards." \
    "Or keep it and pick another port here, which becomes part of the address:" "$other"
}

setup() {
  local ip ours others running_name="" known_name="" name port dir url full_token="" earlier_tokens=""
  echo "==> ShipIt — https over Tailscale (the http address stays as it is)"

  if ! sessions_are_kept_away; then
    # One by one: a unit that does not exist would keep the other one running.
    systemctl disable --now "$UNIT" >/dev/null 2>&1
    systemctl disable --now shipit-tailscale-preview.service >/dev/null 2>&1
    fail "this server gets no https access." \
      "ShipIt's egress sidecar did not run on this host, so ShipIt cannot keep sessions" \
      "away from this machine, and it listens on 127.0.0.1 only." \
      "If ShipIt was never deployed here, run deployment/vps/deploy.sh first."
  fi
  ip="$(tailnet_ip)"
  [ -n "$ip" ] || fail "this server is not connected to Tailscale." \
    "Run bash $SHIPIT_DIR/deployment/vps/tailscale.sh first."
  require_tools curl jq

  if read_config "$STATE_DIR"; then
    running_name="$NAME" known_name="$NAME"
    echo "    This server is set up as $NAME."
  fi
  if read_config "$PENDING_DIR"; then
    known_name="$NAME"
    echo "    The last setup, for $NAME, did not finish."
  fi
  PORT="${SHIPIT_HTTPS_PORT:-$PORT}"
  [[ "$PORT" =~ ^[1-9][0-9]{0,4}$ ]] && [ "$PORT" -le 65535 ] || fail "'$PORT' is not a port."
  if [ -n "${SHIPIT_HTTPS_NAME:-}" ]; then
    NAME="$SHIPIT_HTTPS_NAME"
  elif [ -t 0 ]; then
    echo ""
    echo "  The name for this server, for example ship.example.com. When several servers share"
    echo "  that name, put a part for this server in front, for example alice.ship.example.com."
    read -rp "  Name${known_name:+ [$known_name]}: " NAME
    NAME="${NAME:-$known_name}"
  fi
  [ -n "$NAME" ] || fail "no name given." "Without a terminal, set SHIPIT_HTTPS_NAME."
  check_name
  name="$NAME" port="$PORT"
  for dir in "$PENDING_DIR" "$STATE_DIR"; do
    TOKEN=""
    read_config "$dir" && [ "$NAME" = "$name" ] && break
    TOKEN=""
  done
  NAME="$name" PORT="$port"
  if [ -z "$TOKEN" ] || [ -n "${SHIPIT_DESEC_TOKEN:-}" ] \
    || ! desec GET "/domains/?owns_qname=$NAME"; then
    if [ -z "${SHIPIT_DESEC_TOKEN:-}" ]; then
      echo ""
      echo "  If a teammate gave you a token for $NAME, enter that one. From a token"
      echo "  of your own, this server makes a limited one for its name, and keeps only that."
    fi
    ask_token
  fi

  if find_port_conflict "$ip"; then
    fail_port_conflict "port $PORT is already in use ($PORT_HOLDER). Nothing was set up."
  fi
  require_tools openssl haproxy

  check_token
  ensure_zone

  read_addresses AAAA || fail "could not read $NAME at deSEC." "$(desec_reason)"
  [ -z "${POINTS_TO// /}" ] || fail "$NAME has an IPv6 address ($(other_addresses))." \
    "Devices would go there instead of here. Delete its AAAA records at desec.io, or pick another name."
  read_addresses A || fail "could not read $NAME at deSEC." "$(desec_reason)"
  ours="$ip"
  [ "$NAME" != "$running_name" ] || ours="$(cat "$ADDRESS_FILE" 2>/dev/null)"
  others="$(other_addresses "$ip" "$ours")"
  if [ -n "$others" ]; then
    echo ""
    echo "  $NAME already points to $others. This server is $ip."
    if [ "${SHIPIT_HTTPS_REPLACE:-}" != "1" ] \
      && ! confirm "  Does this server replace the one at $others?"; then
      fail "nothing was changed." "Run this again with another name."
    fi
  fi

  if [ "$TOKEN_KIND" = "full" ]; then
    echo "==> Making a token that can change only $NAME..."
    make_limited_token || fail "could not make a limited token." "$(desec_reason)"
    full_token="$TOKEN"
    TOKEN="$LIMITED_TOKEN"
  else
    check_limited_token
  fi

  { mkdir -p "$PENDING_DIR" && chmod 700 "$STATE_DIR"; } || fail "could not write to $STATE_DIR."
  [ -z "$EARLIER_TOKENS" ] || touch "$PENDING_DIR/earlier-tokens"
  (umask 077
    printf '%s\n' "$TOKEN" > "$PENDING_DIR/token" \
      && printf 'NAME=%s\nZONE=%s\nPART=%s\nPORT=%s\n' "$NAME" "$ZONE" "$PART" "$PORT" > "$PENDING_DIR/config") \
    || fail "could not write to $PENDING_DIR."

  echo "==> Getting the certificate (this can take a few minutes)..."
  if ! update_certificate "$PENDING_DIR/haproxy.pem"; then
    [[ "$ZONE" == *.dedyn.io ]] || print_dns_steps
    fail "could not get the certificate." "$CERT_ERROR" \
      "Run this again; it continues where it stopped."
  fi
  # Another server can have taken the name in the meantime.
  read_addresses A || fail "could not read $NAME at deSEC." "$(desec_reason)"
  others="$(other_addresses "$ip" "$ours" $others)"
  [ -z "$others" ] || fail "$NAME now points to $others, another server." "Run this again."
  echo "==> Pointing $NAME to $ip..."
  write_address "$ip" || fail "could not point $NAME to this server." "$(desec_reason)" \
    "Run this again; it continues where it stopped."
  [ ! -f "$PENDING_DIR/earlier-tokens" ] || earlier_tokens=1
  { mv -f "$PENDING_DIR/token" "$STATE_DIR/token" && mv -f "$PENDING_DIR/haproxy.pem" "$PEM_FILE" \
    && mv -f "$PENDING_DIR/config" "$STATE_DIR/config" && rm -rf "$PENDING_DIR"; } \
    || fail "could not write to $STATE_DIR."

  echo "==> Starting the https service..."
  { cp "$SHIPIT_DIR/deployment/vps/$UNIT" "$UNIT_DIR/$UNIT" && systemctl daemon-reload \
    && systemctl enable --quiet "$UNIT" && systemctl restart "$UNIT"; } \
    || fail "could not install or start $UNIT."
  if [ -n "$full_token" ]; then
    TOKEN="$full_token"
    remove_earlier_tokens
    TOKEN="$LIMITED_TOKEN" full_token=""
  elif [ -n "$earlier_tokens" ]; then
    warn_earlier_tokens
  fi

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
  if [ "$ok" != "1" ] && find_port_conflict "$ip"; then
    fail_port_conflict "ShipIt does not answer at $url: port $PORT is in use ($PORT_HOLDER)."
  fi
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
  NAME="${1:-}"
  [ -n "$NAME" ] || fail "no name given." \
    "Example: tailnet-https.sh token bob.ship.example.com"
  require_tools curl jq
  check_name
  echo "  This needs the full token of the deSEC account."
  ask_token
  check_token
  [ "$TOKEN_KIND" = "full" ] || fail "this token is limited itself; only a full one can make others."
  ensure_zone
  find_earlier_tokens || fail "could not read the deSEC account." "$(desec_reason)"
  if [ -n "$EARLIER_TOKENS" ] && [ "${SHIPIT_HTTPS_REPLACE:-}" != "1" ] \
    && ! confirm "  $NAME already has a token. Make a new one, so that the old one stops working?"; then
    fail "nothing was changed."
  fi
  make_limited_token || fail "could not make a limited token." "$(desec_reason)"
  remove_earlier_tokens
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
