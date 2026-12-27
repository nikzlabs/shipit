#!/usr/bin/env bash
# Sourced helpers for local install, update, and stop scripts.

SHIPIT_HOME="${SHIPIT_HOME:-$HOME/.shipit}"
COMPOSE_FILE="$SHIPIT_HOME/docker/local/prod/compose.yml"
CHANNEL_FILE="$SHIPIT_HOME/.release-channel"
COMPOSE_STACK="shipit-prod"
EGRESS_SIDECAR_IMAGE="shipit-egress-sidecar:prod"

# Stable is the latest final release: the branch tip can be a release that was merged but
# not published. Fetch first, so that the tags are current.
shipit_channel_ref() {
  local channel tag rc=0
  channel="$(cat "$CHANNEL_FILE" 2>/dev/null || echo stable)"
  case "$channel" in
    stable)
      git -C "$SHIPIT_HOME" ls-remote --exit-code --heads origin refs/heads/stable >/dev/null || rc=$?
      # Status 2 is "no such branch"; any other failure says nothing about the branch.
      if [ "$rc" -eq 2 ]; then
        echo "origin/main"
        return 0
      fi
      if [ "$rc" -ne 0 ]; then
        echo "Error: Could not ask origin for its stable branch. Run this again." >&2
        return 1
      fi
      tag="$(git -C "$SHIPIT_HOME" tag --no-column --merged refs/remotes/origin/stable \
        | { grep -E '^v[0-9]+\.[0-9]+\.[0-9]+$' || true; } \
        | sort -V \
        | tail -n1)"
      if [ -z "$tag" ]; then
        echo "Error: No final release tag (vX.Y.Z) is reachable from origin/stable, so the stable channel has nothing to install." >&2
        echo "  To follow main instead, write 'edge' to $CHANNEL_FILE and run this again." >&2
        return 1
      fi
      echo "refs/tags/$tag"
      ;;
    edge)
      echo "origin/main"
      ;;
    *)
      echo "Error: invalid release channel '$channel' in $CHANNEL_FILE (expected 'stable' or 'edge')." >&2
      return 1
      ;;
  esac
}

# Ignore untracked operator state because reset --hard does not remove it.
shipit_sync_checkout() {
  if [ -n "$(git -C "$SHIPIT_HOME" status --porcelain --untracked-files=no)" ]; then
    echo "Error: $SHIPIT_HOME has uncommitted changes to tracked files; commit, stash, or discard them first." >&2
    return 1
  fi
  local ref channel
  git -C "$SHIPIT_HOME" fetch origin --tags --prune || return
  ref="$(shipit_channel_ref)" || return 1
  channel="$(cat "$CHANNEL_FILE" 2>/dev/null || echo stable)"
  echo "==> Syncing $SHIPIT_HOME to channel '$channel' (ref $ref)..."
  git -C "$SHIPIT_HOME" reset --hard "$ref" || return
  # A caller that sourced an older lib.sh (a fresh install sources main's, then syncs
  # to stable) must continue with the synced functions (planning#628). Bash finishes
  # this call with the body it started, so redefining it here is safe.
  # shellcheck source=/dev/null
  . "$SHIPIT_HOME/deployment/local/lib.sh"
}

SHIPIT_ENV_FILE="${SHIPIT_ENV_FILE:-$SHIPIT_HOME/.shipit.env}"

TAILNET_COMPOSE_FILE="${TAILNET_COMPOSE_FILE:-$SHIPIT_HOME/.shipit-tailnet.compose.yml}"

# BSD sed requires a suffix for -i.
shipit_persist_env() {
  local key="$1" value="$2"
  mkdir -p "$(dirname "$SHIPIT_ENV_FILE")"
  touch "$SHIPIT_ENV_FILE"
  chmod 600 "$SHIPIT_ENV_FILE"
  if grep -q "^${key}=" "$SHIPIT_ENV_FILE" 2>/dev/null; then
    sed -i.bak "s|^${key}=.*|${key}=${value}|" "$SHIPIT_ENV_FILE" && rm -f "$SHIPIT_ENV_FILE.bak"
  else
    echo "${key}=${value}" >> "$SHIPIT_ENV_FILE"
  fi
}

shipit_load_env_file() {
  if [ -f "$SHIPIT_ENV_FILE" ]; then
    set -a
    # shellcheck source=/dev/null
    . "$SHIPIT_ENV_FILE"
    set +a
  fi
}

# The macOS app keeps its CLI inside the application bundle.
shipit_tailscale_bin() {
  if [ -n "${SHIPIT_TAILSCALE_BIN:-}" ]; then
    [ -x "$SHIPIT_TAILSCALE_BIN" ] || return 1
    printf '%s\n' "$SHIPIT_TAILSCALE_BIN"
    return 0
  fi
  if command -v tailscale >/dev/null 2>&1; then
    printf 'tailscale\n'
    return 0
  fi
  local prefix="${SHIPIT_TAILSCALE_PREFIX:-}" candidate
  for candidate in \
    "$prefix/Applications/Tailscale.app/Contents/MacOS/Tailscale" \
    "$prefix/usr/local/bin/tailscale" \
    "$prefix/opt/homebrew/bin/tailscale"; do
    if [ -x "$candidate" ]; then
      printf '%s\n' "$candidate"
      return 0
    fi
  done
  return 1
}

# Whether this host can keep sessions away from this machine, private networks
# and the tailnet (docs/319-api-reach-through-host req 6). Needs the built sidecar image.
shipit_local_block_probe() {
  docker run --rm --network none --cap-add NET_ADMIN \
    --entrypoint /usr/local/bin/probe-firewall.sh "$EGRESS_SIDECAR_IMAGE" >/dev/null 2>&1
}

shipit_is_loopback_addr() {
  local ipv4_loopback='^127\.[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}$'
  [[ "$1" =~ $ipv4_loopback ]] || [ "$1" = "::1" ] || [ "$1" = "[::1]" ]
}

# Sets SHIPIT_LOCAL_BLOCK to active or unavailable. Unavailable keeps this start
# on loopback, so it never reaches the orchestrator's refusal of other bindings.
shipit_apply_local_block() {
  if shipit_local_block_probe; then
    SHIPIT_LOCAL_BLOCK=active
    return 0
  fi
  SHIPIT_LOCAL_BLOCK=unavailable
  local dropped_bind=""
  if [ -n "${SHIPIT_BIND_ADDR:-}" ] && ! shipit_is_loopback_addr "$SHIPIT_BIND_ADDR"; then
    dropped_bind="$SHIPIT_BIND_ADDR"
    SHIPIT_BIND_ADDR=127.0.0.1
    export SHIPIT_BIND_ADDR
  fi
  echo "==> Starting ShipIt on loopback only." >&2
  echo "    ShipIt's egress sidecar cannot run on this host, so ShipIt cannot keep" >&2
  echo "    sessions away from this machine, private networks and the tailnet, and" >&2
  echo "    it listens on no address other than loopback." >&2
  if [ "${SHIPIT_TAILNET_BIND:-}" = "1" ]; then
    echo "    Left out of this start: the tailnet binding (SHIPIT_TAILNET_BIND=1)." >&2
  fi
  if [ -n "$dropped_bind" ]; then
    echo "    Left out of this start: SHIPIT_BIND_ADDR=$dropped_bind (127.0.0.1 used instead)." >&2
  fi
  echo "    Rootless Docker and locked-down kernels are the usual reason. On a host where" >&2
  echo "    the egress sidecar can run, the next start (update.sh) listens as configured." >&2
}

# Recompute the optional tailnet binding before each start. Failures fall back to loopback.
shipit_refresh_tailnet_bind() {
  if [ "${SHIPIT_TAILNET_BIND:-}" != "1" ] || [ "${SHIPIT_LOCAL_BLOCK:-}" = "unavailable" ]; then
    shipit_drop_tailnet_overlay
    return 0
  fi

  # Disconnected Tailscale must not trip callers' `set -e`.
  local ts_ip="" ts_bin=""
  ts_bin="$(shipit_tailscale_bin || true)"
  # A stopped Tailscale still prints its last address from `ip -4`; only `status` fails.
  if [ -n "$ts_bin" ] && "$ts_bin" status >/dev/null 2>&1; then
    ts_ip="$("$ts_bin" ip -4 2>/dev/null | head -n1 || true)"
  fi

  if [ -z "$ts_ip" ]; then
    shipit_drop_tailnet_overlay
    echo "==> Tailscale not reachable; starting on localhost only." >&2
    echo "    Re-run this start (update.sh) once Tailscale is up to restore tailnet access." >&2
    return 0
  fi

  # Write atomically; the overlay adds a binding without replacing loopback.
  local tmp=""
  tmp="$(mktemp "${TAILNET_COMPOSE_FILE}.XXXXXX" 2>/dev/null || true)"
  if [ -z "$tmp" ]; then
    shipit_drop_tailnet_overlay
    echo "==> Could not write the tailnet overlay; starting on localhost only." >&2
    return 0
  fi
  if ! cat > "$tmp" <<EOF
# GENERATED by deployment/local/lib.sh — do not edit, rewritten on every start.
# Opt-in tailnet binding for the local install (docs/254). Remove
# SHIPIT_TAILNET_BIND from $SHIPIT_ENV_FILE to opt out.
services:
  shipit:
    ports:
      - "${ts_ip}:4123:4123"
EOF
  then
    rm -f "$tmp" 2>/dev/null || true
    shipit_drop_tailnet_overlay
    echo "==> Could not write the tailnet overlay; starting on localhost only." >&2
    return 0
  fi
  if ! mv -f "$tmp" "$TAILNET_COMPOSE_FILE" 2>/dev/null; then
    rm -f "$tmp" 2>/dev/null || true
    shipit_drop_tailnet_overlay
    echo "==> Could not write the tailnet overlay; starting on localhost only." >&2
    return 0
  fi
  SHIPIT_TAILNET_IP="$ts_ip"
}

# A stale overlay remains active, so report removal failures.
shipit_drop_tailnet_overlay() {
  [ -e "$TAILNET_COMPOSE_FILE" ] || return 0
  if ! rm -f "$TAILNET_COMPOSE_FILE" 2>/dev/null; then
    # shipit_compose_files leaves it out while the block is unavailable.
    if [ "${SHIPIT_LOCAL_BLOCK:-}" = "unavailable" ]; then
      return 0
    fi
    echo "==> Warning: could not remove $TAILNET_COMPOSE_FILE." >&2
    echo "    ShipIt will keep using the tailnet binding it contains until it is deleted." >&2
  fi
  return 0
}

shipit_compose_files() {
  printf '%s\n' -f "$COMPOSE_FILE"
  if [ -f "$TAILNET_COMPOSE_FILE" ] && [ "${SHIPIT_LOCAL_BLOCK:-}" != "unavailable" ]; then
    printf '%s\n' -f "$TAILNET_COMPOSE_FILE"
  fi
}

shipit_build_and_up() {
  shipit_load_env_file
  # Stamp the image with the commit it is built from. Without it the running
  # version falls back to whatever the checkout is at now, so a failed update —
  # which leaves the checkout ahead of the image that restarts — reads as a
  # performed one, and nothing can report that it didn't finish (docs/304).
  SHIPIT_BUILD_ID="$(git -C "$SHIPIT_HOME" rev-parse HEAD 2>/dev/null || true)"
  export SHIPIT_BUILD_ID
  echo "==> Building ShipIt images..."
  docker compose -f "$COMPOSE_FILE" build --pull session-worker shipit egress-sidecar compose-helper
  # The Docker-capable image builds on the worker image above, which no registry has.
  docker compose -f "$COMPOSE_FILE" build session-worker-docker
  # The probe runs the sidecar image just built, and decides the bindings below.
  shipit_apply_local_block
  shipit_refresh_tailnet_bind
  local compose_files=()
  while IFS= read -r arg; do compose_files+=("$arg"); done < <(shipit_compose_files)
  echo "==> Starting ShipIt (detached)..."
  # Recreate even an unchanged orchestrator: it pins the other images only at start.
  docker compose "${compose_files[@]}" up -d --no-build --force-recreate shipit
}

# Stack-scoped: every container and session network ShipIt creates carries the stack
# label, so nothing here touches another ShipIt instance on the same daemon (planning#584).
shipit_cleanup_sessions() {
  # shellcheck disable=SC2046  # intentional word-splitting over the id list
  docker rm -f $(docker ps -aq --filter "label=shipit-stack=$COMPOSE_STACK") 2>/dev/null || true
  # shellcheck disable=SC2046
  docker network rm $(docker network ls -q --filter "label=shipit-stack=$COMPOSE_STACK") >/dev/null 2>&1 || true
}
