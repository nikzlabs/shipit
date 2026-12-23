#!/bin/bash
# Recreate the orchestrator without pulling or rebuilding.
set -euo pipefail

SHIPIT_DIR="/opt/shipit"
COMPOSE_FILE="$SHIPIT_DIR/deployment/vps/docker-compose.yml"
TRIGGER_FILE="$SHIPIT_DIR/.restart-requested"

# Load persisted settings before Compose substitutes its environment.
SHIPIT_ENV_FILE="${SHIPIT_ENV_FILE:-/etc/shipit/shipit.env}"
if [ -f "$SHIPIT_ENV_FILE" ]; then
  set -a
  # shellcheck source=/dev/null
  . "$SHIPIT_ENV_FILE"
  set +a
fi

# shellcheck source=../lib/allowed-origins.sh
. "$SHIPIT_DIR/deployment/lib/allowed-origins.sh"
shipit_export_allowed_origins

rm -f "$TRIGGER_FILE"

echo "$(date -Iseconds) ShipIt restart starting (no rebuild)..."

cd "$SHIPIT_DIR"

# Leave session containers running so the new orchestrator can adopt them.
docker compose -f "$COMPOSE_FILE" up -d --no-build --force-recreate shipit

echo "$(date -Iseconds) ShipIt restart complete."
