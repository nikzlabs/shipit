#!/bin/bash
# Build and restart ShipIt in production.
set -euo pipefail

SHIPIT_DIR="/opt/shipit"
COMPOSE_FILE="$SHIPIT_DIR/deployment/vps/docker-compose.yml"

cd "$SHIPIT_DIR"

# shellcheck source=../lib/docker-build-retry.sh
. "$SHIPIT_DIR/deployment/lib/docker-build-retry.sh"

# Load operator settings that survive checkout resets.
SHIPIT_ENV_FILE="${SHIPIT_ENV_FILE:-/etc/shipit/shipit.env}"
if [ -f "$SHIPIT_ENV_FILE" ]; then
  set -a
  # shellcheck source=/dev/null
  . "$SHIPIT_ENV_FILE"
  set +a
fi

# shellcheck source=../lib/sync-systemd-units.sh
. "$SHIPIT_DIR/deployment/lib/sync-systemd-units.sh"

# shellcheck source=../lib/allowed-origins.sh
. "$SHIPIT_DIR/deployment/lib/allowed-origins.sh"
shipit_export_allowed_origins

# Do not kill session containers or prune networks here. Startup reconciliation
# preserves active work and removes only resources that no live session owns.

# The EXIT trap must reclaim artifacts after successful and failed builds.
prune_build_artifacts() {
  # Never use image prune -a; session-worker images can be idle but required.
  docker image prune -f || true
  # Use version-compatible flags to cap all BuildKit cache at 4 GB.
  docker builder prune -af --max-used-space 4GB \
    || docker builder prune -af --keep-storage 4GB \
    || docker builder prune -af \
    || true
}
trap prune_build_artifacts EXIT

# Fail before package tools report misleading errors on a full disk.
MIN_FREE_GB="${SHIPIT_MIN_FREE_GB:-5}"
DOCKER_ROOT="$(docker info --format '{{.DockerRootDir}}' 2>/dev/null || true)"
[ -d "$DOCKER_ROOT" ] || DOCKER_ROOT="/"
# Skip the check if Docker's filesystem cannot be measured.
AVAIL_GB="$(df -BG --output=avail "$DOCKER_ROOT" 2>/dev/null | tail -1 | tr -dc '0-9' || true)"
if [ -n "$AVAIL_GB" ] && [ "$AVAIL_GB" -lt "$MIN_FREE_GB" ]; then
  echo "ERROR: only ${AVAIL_GB} GB free on the Docker filesystem (${DOCKER_ROOT}); need at least ${MIN_FREE_GB} GB to rebuild." >&2
  echo "Free up disk space (e.g. 'docker builder prune -af', 'docker image prune -f') and retry the update." >&2
  exit 1
fi

# Build all runtime images; FORCE_REBUILD bypasses the cache.
SHIPIT_BUILD_ID="$(git rev-parse HEAD 2>/dev/null || true)"
BUILD_ARGS=("--pull")
if [ -n "$SHIPIT_BUILD_ID" ]; then
  BUILD_ARGS+=("--build-arg" "SHIPIT_BUILD_ID=$SHIPIT_BUILD_ID")
fi
case "${FORCE_REBUILD:-0}" in
  1|true|TRUE|True|yes|YES|Yes|on|ON|On)
    BUILD_ARGS+=("--no-cache")
    ;;
esac
shipit_docker_build_with_retry docker compose -f "$COMPOSE_FILE" build "${BUILD_ARGS[@]}" session-worker shipit egress-sidecar compose-helper

# Build the Docker-capable image after its local base, without --pull.
DOCKER_IMG_BUILD_ARGS=()
case "${FORCE_REBUILD:-0}" in
  1|true|TRUE|True|yes|YES|Yes|on|ON|On)
    DOCKER_IMG_BUILD_ARGS+=("--no-cache")
    ;;
esac
shipit_docker_build_with_retry docker compose -f "$COMPOSE_FILE" build "${DOCKER_IMG_BUILD_ARGS[@]}" session-worker-docker

# Recreate even an unchanged orchestrator: it pins the other images only at start.
docker compose -f "$COMPOSE_FILE" up -d --no-build --force-recreate shipit

# docs/319 req 6: a forwarder installed before this host lost the egress sidecar
# would keep a non-loopback entrance open, so stop it.
HTTPS_UNIT_FILE=/etc/systemd/system/shipit-tailnet-https.service
if [ -f /etc/systemd/system/shipit-tailscale-preview.service ] || [ -f "$HTTPS_UNIT_FILE" ]; then
  if ! docker run --rm --network none --cap-add NET_ADMIN \
    --entrypoint /usr/local/bin/probe-firewall.sh shipit-egress-sidecar:prod >/dev/null 2>&1; then
    echo "WARNING: this host cannot run the egress sidecar, so ShipIt stays on loopback only." >&2
    echo "         Stopping Tailscale access; tailscale.sh and tailnet-https.sh add it on a host that can." >&2
    systemctl disable --now shipit-tailscale-preview.service 2>/dev/null || true
    systemctl disable --now shipit-tailnet-https.service 2>/dev/null || true
  elif [ -f "$HTTPS_UNIT_FILE" ]; then
    # The service runs a script of this checkout; only a restart loads the updated one.
    if ! { cp "$SHIPIT_DIR/deployment/vps/shipit-tailnet-https.service" "$HTTPS_UNIT_FILE.new" \
      && mv -f "$HTTPS_UNIT_FILE.new" "$HTTPS_UNIT_FILE" \
      && systemctl daemon-reload && systemctl try-restart shipit-tailnet-https.service; }; then
      echo "WARNING: could not update https over Tailscale. See: systemctl status shipit-tailnet-https" >&2
    fi
  fi
fi

# Mark the new image live before slow cleanup can be interrupted.
if [ -n "${SHIPIT_RESTART_MARKER:-}" ]; then
  echo "$SHIPIT_BUILD_ID" > "$SHIPIT_RESTART_MARKER" 2>/dev/null || true
fi

# Install units only after their matching image is live.
shipit_sync_systemd_units \
  "$SHIPIT_DIR/deployment/vps" "${SHIPIT_SYSTEMD_UNIT_DIR:-/etc/systemd/system}"
