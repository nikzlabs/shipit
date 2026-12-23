#!/bin/bash
# Exports SHIPIT_ALLOWED_ORIGINS for the DNS-rebinding guard, from the names the setup
# scripts recorded. An explicit setting replaces the Cloudflare domain, never the tailnet name.

shipit_export_allowed_origins() {
  local setup_conf="${SHIPIT_SETUP_CONF:-/etc/shipit/setup.conf}"
  local https_conf="${SHIPIT_HTTPS_STATE_DIR:-/etc/shipit/tailnet-https}/config"
  local origins="${SHIPIT_ALLOWED_ORIGINS:-}" domain name port

  if [ -z "$origins" ] && [ -f "$setup_conf" ]; then
    domain="$(sed -n 's/^DOMAIN="\{0,1\}\([^"]*\)"\{0,1\}$/\1/p' "$setup_conf" | tail -n1)"
    if [ -n "$domain" ]; then origins="https://$domain"; fi
  fi

  if [ -f "$https_conf" ]; then
    name="$(sed -n 's/^NAME=//p' "$https_conf")"
    port="$(sed -n 's/^PORT=//p' "$https_conf")"
    if [ -n "$name" ]; then
      if [ "$port" != "443" ]; then name="$name:$port"; fi
      origins="${origins:+$origins,}https://$name"
    fi
  fi

  if [ -n "$origins" ]; then export SHIPIT_ALLOWED_ORIGINS="$origins"; fi
}
