#!/bin/bash
# Idempotent VPS provisioner. Use --dry-run or --describe before setup.
set -euo pipefail

CONFIG_FILE="/etc/shipit/setup.conf"

# Keep this self-contained block byte-identical in both installers.
# --- BEGIN shipit-installer-common (docs/276) ------------------------------

# --- BEGIN shipit-picker (docs/271) ----------------------------------------
# Usage:
#   shipit_pick "<preselected,csv>" "key|Label|one-line hint" ...
#   -> SHIPIT_PICK_RESULT holds the chosen keys, comma-separated ("" when none).

shipit_pick_selected() {
  local i out=""
  for ((i = 0; i < SHIPIT_PICK_COUNT; i++)); do
    if [ "${SHIPIT_PICK_MARKS[i]}" = "1" ]; then
      if [ -n "$out" ]; then out="$out,"; fi
      out="$out${SHIPIT_PICK_KEYS[i]}"
    fi
  done
  printf '%s' "$out"
}

shipit_pick_key() {
  case "$1" in
    # $'\eOA'/$'\eOB' are the same arrows in application-cursor mode, which some
    # terminals switch into; accepting both costs one alternative each.
    $'\e[A' | $'\eOA' | k | K)
      SHIPIT_PICK_CURSOR=$(((SHIPIT_PICK_CURSOR + SHIPIT_PICK_COUNT - 1) % SHIPIT_PICK_COUNT))
      ;;
    $'\e[B' | $'\eOB' | j | J)
      SHIPIT_PICK_CURSOR=$(((SHIPIT_PICK_CURSOR + 1) % SHIPIT_PICK_COUNT))
      ;;
    ' ')
      SHIPIT_PICK_MARKS[SHIPIT_PICK_CURSOR]=$((1 - SHIPIT_PICK_MARKS[SHIPIT_PICK_CURSOR]))
      ;;
    '')
      # `read -n1` strips the newline, so Enter arrives as the empty string.
      SHIPIT_PICK_DONE=1
      ;;
  esac
}

shipit_pick_render() {
  local i box
  for ((i = 0; i < SHIPIT_PICK_COUNT; i++)); do
    if [ "${SHIPIT_PICK_MARKS[i]}" = "1" ]; then box="[*]"; else box="[ ]"; fi
    printf '\r\033[K'
    if [ "$i" -eq "$SHIPIT_PICK_CURSOR" ]; then
      printf '  %s>%s %s' "$SHIPIT_PICK_C_ON" "$SHIPIT_PICK_C_OFF" "$SHIPIT_PICK_C_ON"
    else
      printf '    '
    fi
    printf '%s %-*s' "$box" "$SHIPIT_PICK_WIDTH" "${SHIPIT_PICK_LABELS[i]}"
    if [ "$i" -eq "$SHIPIT_PICK_CURSOR" ]; then printf '%s' "$SHIPIT_PICK_C_OFF"; fi
    if [ -n "${SHIPIT_PICK_HINTS[i]}" ]; then
      printf '  %s%s%s' "$SHIPIT_PICK_C_DIM" "${SHIPIT_PICK_HINTS[i]}" "$SHIPIT_PICK_C_OFF"
    fi
    printf '\n'
  done
}

# Restore the cursor on exit. read -s avoids stty races on interruption.
shipit_pick_restore() {
  printf '\033[?25h' > "${SHIPIT_PICK_DRAW:-/dev/stdout}"
}

shipit_pick() {
  local preselected="$1"
  shift
  SHIPIT_PICK_KEYS=()
  SHIPIT_PICK_LABELS=()
  SHIPIT_PICK_HINTS=()
  SHIPIT_PICK_MARKS=()
  SHIPIT_PICK_WIDTH=0
  SHIPIT_PICK_RESULT=""

  local spec rest label
  for spec in "$@"; do
    SHIPIT_PICK_KEYS+=("${spec%%|*}")
    rest="${spec#*|}"
    label="${rest%%|*}"
    SHIPIT_PICK_LABELS+=("$label")
    if [ "$rest" = "${rest#*|}" ]; then
      SHIPIT_PICK_HINTS+=("")
    else
      SHIPIT_PICK_HINTS+=("${rest#*|}")
    fi
    SHIPIT_PICK_MARKS+=(0)
    if [ "${#label}" -gt "$SHIPIT_PICK_WIDTH" ]; then SHIPIT_PICK_WIDTH="${#label}"; fi
  done
  SHIPIT_PICK_COUNT="${#SHIPIT_PICK_KEYS[@]}"
  if [ "$SHIPIT_PICK_COUNT" -eq 0 ]; then return 1; fi

  local i pre
  for pre in $(printf '%s' "$preselected" | tr ',' ' '); do
    for ((i = 0; i < SHIPIT_PICK_COUNT; i++)); do
      if [ "${SHIPIT_PICK_KEYS[i]}" = "$pre" ]; then SHIPIT_PICK_MARKS[i]=1; fi
    done
  done
  # Preserve defaults when no terminal is available.
  SHIPIT_PICK_RESULT="$(shipit_pick_selected)"
  if [ ! -t 0 ]; then return 1; fi

  # Draw on the controlling terminal when stdout is redirected.
  SHIPIT_PICK_DRAW="/dev/stdout"
  if [ ! -t 1 ]; then
    if { : > /dev/tty; } 2>/dev/null; then
      SHIPIT_PICK_DRAW="/dev/tty"
    else
      return 1
    fi
  fi

  # Bash 3.2 rejects fractional read timeouts.
  SHIPIT_PICK_ESC_T="0.05"
  if [ "${BASH_VERSINFO[0]:-0}" -lt 4 ]; then SHIPIT_PICK_ESC_T="1"; fi

  SHIPIT_PICK_C_ON=$'\033[1;36m'
  SHIPIT_PICK_C_OFF=$'\033[0m'
  SHIPIT_PICK_C_DIM=$'\033[2m'

  local key rest_seq
  SHIPIT_PICK_CURSOR=0
  SHIPIT_PICK_DONE=0
  trap 'shipit_pick_restore; exit 130' INT
  trap 'shipit_pick_restore; exit 143' TERM HUP

  {
    printf '\033[?25l'
    shipit_pick_render
    while [ "$SHIPIT_PICK_DONE" -eq 0 ]; do
      key=""
      if ! IFS= read -rsn1 key; then break; fi
      if [ "$key" = $'\e' ]; then
        rest_seq=""
        IFS= read -rsn2 -t "$SHIPIT_PICK_ESC_T" rest_seq || true
        key="$key$rest_seq"
      fi
      shipit_pick_key "$key"
      printf '\033[%dA' "$SHIPIT_PICK_COUNT"
      shipit_pick_render
    done
  } > "$SHIPIT_PICK_DRAW"

  trap - INT TERM HUP
  shipit_pick_restore
  SHIPIT_PICK_RESULT="$(shipit_pick_selected)"
  return 0
}
# --- END shipit-picker -----------------------------------------------------

# --- Machine-readable questions (docs/276) ---------------------------------
shipit_json_str() {
  printf '"%s"' "$(printf '%s' "$1" | sed 's/\\/\\\\/g; s/"/\\"/g')"
}

shipit_json_options() {
  local row first=1 key label hint
  printf '['
  for row in "$@"; do
    key="${row%%|*}"
    label="${row#*|}"
    label="${label%%|*}"
    hint="${row##*|}"
    if [ "$first" = "1" ]; then first=0; else printf ', '; fi
    printf '{"id": %s, "label": %s, "summary": %s}' \
      "$(shipit_json_str "$key")" \
      "$(shipit_json_str "$label")" \
      "$(shipit_json_str "$hint")"
  done
  printf ']'
}

HARNESS_ROWS=(
  "claude|Claude Code|Anthropic's CLI"
  "codex|Codex|OpenAI's CLI"
  "opencode2|OpenCode 2|open-source, bring your own provider (2.x)"
  "opencode|OpenCode|open-source, bring your own provider"
  "grok|Grok Build|xAI's CLI"
  "antigravity|Antigravity|Google's CLI"
)
SUPPORTED_HARNESSES=""
for _row in "${HARNESS_ROWS[@]}"; do
  SUPPORTED_HARNESSES="${SUPPORTED_HARNESSES:+$SUPPORTED_HARNESSES }${_row%%|*}"
done
unset _row

# Keep synchronized with DEFAULT_HARNESSES in install-agent-clis.sh.
HARNESS_DEFAULT="claude,codex,opencode"

HARNESS_CHOICE=""
HARNESS_PERSIST=0
HARNESS_SOURCE=""

harnesses_valid() {
  local candidate count=0
  for candidate in $(printf '%s' "$1" | tr ',' ' '); do
    case " $SUPPORTED_HARNESSES " in
      *" $candidate "*) count=$((count + 1)) ;;
      *) return 1 ;;
    esac
  done
  [ "$count" -gt 0 ]
}

# Do not persist unanswered defaults; future approved defaults must still apply.
resolve_harnesses() {
  HARNESS_PERSIST=0
  if [ -n "${SHIPIT_HARNESSES:-}" ]; then
    HARNESS_CHOICE="$(printf '%s' "$SHIPIT_HARNESSES" | tr -d '[:space:]' | tr '[:upper:]' '[:lower:]')"
    if ! harnesses_valid "$HARNESS_CHOICE"; then
      echo "Error: SHIPIT_HARNESSES must be a comma-separated list of: $(echo "$SUPPORTED_HARNESSES" | tr ' ' ',') (got '$SHIPIT_HARNESSES')" >&2
      exit 1
    fi
    HARNESS_PERSIST=1
    HARNESS_SOURCE="from the environment"
    return 0
  fi
  if [ ! -t 0 ]; then
    HARNESS_CHOICE="$HARNESS_DEFAULT"
    HARNESS_SOURCE="default"
    return 0
  fi
  echo ""
  echo "==> Agent harnesses"
  echo "    Which agent CLIs should this install run? They are built into the"
  echo "    ShipIt images, so adding one later means running this installer again."
  echo ""
  echo "    [up/down] move    [space] select    [enter] confirm"
  echo ""
  # A failed picker returns defaults that must remain unpersisted.
  if ! shipit_pick "$HARNESS_DEFAULT" "${HARNESS_ROWS[@]}"; then
    HARNESS_CHOICE="$HARNESS_DEFAULT"
    HARNESS_SOURCE="default — no terminal to ask on"
    return 0
  fi
  HARNESS_CHOICE="$SHIPIT_PICK_RESULT"
  echo ""
  if [ -z "$HARNESS_CHOICE" ]; then
    HARNESS_CHOICE="$HARNESS_DEFAULT"
    HARNESS_SOURCE="default — nothing selected, and an install needs at least one"
  else
    HARNESS_PERSIST=1
    HARNESS_SOURCE="selected"
  fi
}

# An omitted egress answer keeps containment enabled, or the opt-out that an earlier install saved.
EGRESS_ANSWER=""
egress_answer_valid() {
  case "$1" in
    on | off) return 0 ;;
    *) return 1 ;;
  esac
}

resolve_egress_answer() {
  EGRESS_ANSWER="$(printf '%s' "${SHIPIT_EGRESS:-}" | tr -d '[:space:]' | tr '[:upper:]' '[:lower:]')"
  if [ -n "$EGRESS_ANSWER" ] && ! egress_answer_valid "$EGRESS_ANSWER"; then
    echo "Error: SHIPIT_EGRESS must be 'on' or 'off' (got '${SHIPIT_EGRESS:-}')" >&2
    exit 1
  fi
}

# --- END shipit-installer-common -------------------------------------------

SHIPIT_ENV_FILE="/etc/shipit/shipit.env"

ACCESS_DEFAULT="tailscale"
ACCESS_ROWS=(
  "cloudflare|Cloudflare Tunnel|public HTTPS domain, Zero Trust protected"
  "tailscale|Tailscale|private, reachable from your tailnet only"
)

ACCESS=""
INSTALL_CLOUDFLARE=false
INSTALL_TAILSCALE=false

access_valid() {
  local candidate count=0
  for candidate in $(printf '%s' "$1" | tr ',' ' '); do
    case "$candidate" in
      cloudflare | tailscale) count=$((count + 1)) ;;
      *) return 1 ;;
    esac
  done
  [ "$count" -gt 0 ]
}

resolve_access() {
  if [ -n "${SHIPIT_ACCESS:-}" ]; then
    ACCESS="$(printf '%s' "$SHIPIT_ACCESS" | tr -d '[:space:]' | tr '[:upper:]' '[:lower:]')"
    if [ "$ACCESS" = "none" ]; then
      ACCESS=""
    elif ! access_valid "$ACCESS"; then
      echo "Error: SHIPIT_ACCESS must be a comma-separated list of 'cloudflare' and/or 'tailscale', or 'none' (got '$SHIPIT_ACCESS')" >&2
      exit 1
    fi
    echo "Access setup: ${ACCESS:-none} (from the environment)"
  elif [ -t 0 ]; then
    echo "Access setup — how do you want to reach ShipIt from your browser?"
    echo ""
    echo "  Cloudflare Tunnel exposes ShipIt at https://your-domain.com (a domain you"
    echo "  own and have added to Cloudflare). Cloudflare proxies traffic into this VPS"
    echo "  over an outbound tunnel — no inbound ports to open, no public IP exposed."
    echo "  Cloudflare Zero Trust is required by default so only authorized users can"
    echo "  reach ShipIt; the script can create the Access app and policy."
    echo ""
    echo "  Tailscale exposes ShipIt only to devices on your Tailscale network"
    echo "  (tailnet). No public URL; no one outside your tailnet can reach it."
    echo ""
    echo "  Select both to get both. Select neither to install ShipIt without exposing"
    echo "  it yet — you can run cloudflare.sh or tailscale.sh later to add access."
    echo ""
    echo "  [up/down] move    [space] select    [enter] confirm"
    echo ""
    shipit_pick "$ACCESS_DEFAULT" "${ACCESS_ROWS[@]}" || true
    ACCESS="$SHIPIT_PICK_RESULT"
    echo ""
  else
    ACCESS="$ACCESS_DEFAULT"
  fi

  INSTALL_CLOUDFLARE=false
  INSTALL_TAILSCALE=false
  case ",$ACCESS," in *,cloudflare,*) INSTALL_CLOUDFLARE=true ;; esac
  case ",$ACCESS," in *,tailscale,*) INSTALL_TAILSCALE=true ;; esac
}

shipit_describe() {
  cat <<JSON
{
  "schema": "shipit.installer/1",
  "installer": "vps",
  "summary": "Always-on ShipIt on a Linux VPS, with an access layer and updates from the UI.",
  "command": "sudo bash -c \"\$(curl -fsSL https://raw.githubusercontent.com/nikzlabs/shipit/stable/deployment/vps/setup.sh)\"",
  "needsRoot": true,
  "platforms": ["ubuntu-24.04"],
  "instructions": [
    "Show every question below to the person, with its options and its default.",
    "Do not choose for the person. Ask, then use the answer.",
    "A question whose askedWhen is not 'always' is asked only in that case; collect its answer first anyway, because the install cannot stop to ask later.",
    "Run the command with each answer exported as its variable. An answered question is never asked.",
    "Never print, log, or write to a file any value of a question marked secret."
  ],
  "questions": [
    {
      "id": "access",
      "title": "How to reach ShipIt from a browser",
      "summary": "ShipIt has no built-in sign-in, so it listens on localhost inside the VPS and an access layer puts it in front of you. Both options can be selected, or neither.",
      "type": "multi_select",
      "variable": "SHIPIT_ACCESS",
      "valueFormat": "comma-separated option ids, or the word none",
      "default": "$ACCESS_DEFAULT",
      "askedWhen": "always",
      "secret": false,
      "options": $(shipit_json_options "${ACCESS_ROWS[@]}")
    },
    {
      "id": "harnesses",
      "title": "Which agent CLIs to install",
      "summary": "The agent CLIs are built into the images, so this is an install-time choice, not a setting. Changing it later means editing the answer and running deploy.sh again. At least one is required. A harness still needs an account or key connected in Settings before it can run.",
      "type": "multi_select",
      "variable": "SHIPIT_HARNESSES",
      "valueFormat": "comma-separated option ids",
      "default": "$HARNESS_DEFAULT",
      "askedWhen": "always",
      "secret": false,
      "options": $(shipit_json_options "${HARNESS_ROWS[@]}")
    },
    {
      "id": "cloudflare_domain",
      "title": "Your domain",
      "summary": "A domain on Cloudflare. ShipIt is published at it, and previews at its subdomains, so a wildcard certificate for *.<domain> is needed.",
      "type": "text",
      "variable": "SHIPIT_CF_DOMAIN",
      "valueFormat": "a hostname, for example shipit.example.com",
      "default": "",
      "askedWhen": "the access answer includes cloudflare",
      "secret": false,
      "options": []
    },
    {
      "id": "cloudflare_api_token",
      "title": "Cloudflare API token",
      "summary": "Create it at https://dash.cloudflare.com/profile/api-tokens with the permission Account > Access: Apps and Policies > Edit. It creates the Zero Trust application that keeps the public URL private.",
      "type": "text",
      "variable": "SHIPIT_CF_API_TOKEN",
      "valueFormat": "the token string",
      "default": "",
      "askedWhen": "the access answer includes cloudflare",
      "secret": true,
      "options": []
    },
    {
      "id": "cloudflare_account_id",
      "title": "Cloudflare account ID",
      "summary": "On https://dash.cloudflare.com, select the domain; the ID is in the right sidebar under API.",
      "type": "text",
      "variable": "SHIPIT_CF_ACCOUNT_ID",
      "valueFormat": "the account id string",
      "default": "",
      "askedWhen": "the access answer includes cloudflare",
      "secret": false,
      "options": []
    },
    {
      "id": "cloudflare_allowed_email",
      "title": "Who may sign in",
      "summary": "An email address, or an email domain to allow everyone who has one.",
      "type": "text",
      "variable": "SHIPIT_CF_ALLOWED_EMAIL",
      "valueFormat": "an email address or an email domain",
      "default": "",
      "askedWhen": "the access answer includes cloudflare",
      "secret": false,
      "options": []
    },
    {
      "id": "egress",
      "title": "Agent network containment",
      "summary": "ShipIt limits what each agent container can reach on the network. Some hosts (rootless Docker, a locked-down kernel) refuse the capability this needs. With containment on, sessions on such a host refuse to start; with it off, a prompt-injected agent could send your credentials out. Ask the person before you answer this, and say what it costs.",
      "type": "select",
      "variable": "SHIPIT_EGRESS",
      "valueFormat": "one option id",
      "default": "on",
      "askedWhen": "this host cannot run the containment sidecar",
      "secret": false,
      "options": [
        {"id": "on", "label": "Keep containment on", "summary": "the secure default; sessions will not start on such a host"},
        {"id": "off", "label": "Install without containment", "summary": "sessions get unrestricted outbound network"}
      ]
    }
  ],
  "parameters": [
    {
      "id": "repo",
      "title": "Install a fork instead of ShipIt itself",
      "variable": "SHIPIT_REPO_URL",
      "default": "https://github.com/nikzlabs/shipit.git"
    },
    {
      "id": "tailscale_authkey",
      "title": "Join the tailnet without a browser sign-in",
      "variable": "SHIPIT_TAILSCALE_AUTHKEY",
      "default": ""
    }
  ],
  "followUps": [
    {
      "id": "cloudflare_later",
      "title": "Add a public Cloudflare URL later",
      "command": "bash /opt/shipit/deployment/vps/cloudflare.sh",
      "askWhen": "the access answer did not include cloudflare and the person later wants a public URL"
    },
    {
      "id": "tailscale_later",
      "title": "Add tailnet access later",
      "command": "bash /opt/shipit/deployment/vps/tailscale.sh",
      "askWhen": "the access answer did not include tailscale and the person later wants it"
    }
  ]
}
JSON
}

shipit_help() {
  cat <<'HELP'
ShipIt — VPS provisioning (Ubuntu 24.04, run as root)

  Installs Docker, clones ShipIt to /opt/shipit, sets up the access layer you
  choose, and starts ShipIt. Safe to re-run.

Options
  --dry-run    Ask the questions, print what a real run would do, change nothing.
  --describe   Print the questions as JSON and exit. Use this when you are
               running the install for someone else: ask them the questions it
               lists, then re-run with their answers in the variables it names.
  --help       This text.

  None of the three needs root, and none writes anything.

Answers (set before the command; an answered question is not asked)
  SHIPIT_ACCESS       cloudflare, tailscale, both, or none
  SHIPIT_HARNESSES    which agent CLIs to install, comma-separated
  SHIPIT_EGRESS       on|off — asked only if this host cannot contain the agent
                      network. Unset keeps containment ON, or an opt-out
                      saved by an earlier install; "on" ends that.
  SHIPIT_CF_DOMAIN, SHIPIT_CF_API_TOKEN, SHIPIT_CF_ACCOUNT_ID,
  SHIPIT_CF_ALLOWED_EMAIL   the Cloudflare answers, when access includes it.
                            The token is a secret: never log or store it.

Other settings
  SHIPIT_REPO_URL             install a fork
  SHIPIT_TAILSCALE_AUTHKEY    join the tailnet without a browser sign-in
HELP
}

DRY_RUN=0
DESCRIBE=0
for arg in "$@"; do
  case "$arg" in
    --dry-run) DRY_RUN=1 ;;
    --describe) DESCRIBE=1 ;;
    --help | -h)
      shipit_help
      exit 0
      ;;
    *)
      echo "Error: unknown argument '$arg' (the options are --dry-run, --describe and --help)" >&2
      exit 1
      ;;
  esac
done
if [ "${SHIPIT_DRY_RUN:-}" = "1" ]; then DRY_RUN=1; fi
# The curl-through-bash form cannot pass an argument.
if [ "${SHIPIT_DESCRIBE:-}" = "1" ]; then DESCRIBE=1; fi

if [ "$DESCRIBE" = "1" ]; then
  shipit_describe
  exit 0
fi

resolve_egress_answer
if [ -n "${SHIPIT_HARNESSES:-}" ] &&
  ! harnesses_valid "$(printf '%s' "$SHIPIT_HARNESSES" | tr -d '[:space:]' | tr '[:upper:]' '[:lower:]')"; then
  echo "Error: SHIPIT_HARNESSES must be a comma-separated list of: $(echo "$SUPPORTED_HARNESSES" | tr ' ' ',') (got '$SHIPIT_HARNESSES')" >&2
  exit 1
fi
if [ -n "${SHIPIT_ACCESS:-}" ]; then
  _access_check="$(printf '%s' "$SHIPIT_ACCESS" | tr -d '[:space:]' | tr '[:upper:]' '[:lower:]')"
  if [ "$_access_check" != "none" ] && ! access_valid "$_access_check"; then
    echo "Error: SHIPIT_ACCESS must be a comma-separated list of 'cloudflare' and/or 'tailscale', or 'none' (got '$SHIPIT_ACCESS')" >&2
    exit 1
  fi
  unset _access_check
fi

if [ "$DRY_RUN" = "1" ]; then
  echo "==========================================="
  echo "  ShipIt - Server Provisioning  (DRY RUN)"
  echo "==========================================="
  echo ""
  echo "  Nothing will be installed, started, or written."
  echo ""
  resolve_access
  resolve_harnesses
  echo "==========================================="
  echo "  Dry run complete — nothing was changed."
  echo "==========================================="
  echo ""
  echo "  A real run would:"
  if [ "$INSTALL_CLOUDFLARE" = "true" ]; then
    echo "    - run cloudflare.sh: ask for your domain, create the Zero Trust app and"
    echo "      policy, create the tunnel and DNS routes, and lock down the firewall"
  fi
  if [ "$INSTALL_TAILSCALE" = "true" ]; then
    echo "    - run tailscale.sh: join the tailnet and start the preview forwarder"
  fi
  if [ "$INSTALL_CLOUDFLARE" != "true" ] && [ "$INSTALL_TAILSCALE" != "true" ]; then
    echo "    - expose nothing; ShipIt would listen on 127.0.0.1:4123 inside the VPS"
  fi
  echo "    - build the images with harnesses: $HARNESS_CHOICE ($HARNESS_SOURCE)"
  echo ""
  echo "  It would also install Docker, clone ShipIt to /opt/shipit, raise the host"
  echo "  limits, install the systemd units, and — only if this host cannot run the"
  echo "  NET_ADMIN egress sidecar — ask one more y/N question about containment."
  echo "  Those steps need root. This one did not."
  echo ""
  echo "  To run the real install with these answers and no questions, set:"
  echo "    SHIPIT_ACCESS=${ACCESS:-none}"
  echo "    SHIPIT_HARNESSES=$HARNESS_CHOICE"
  echo ""
  echo "  For the same questions as JSON — every variable, including the ones the"
  echo "  Cloudflare step asks for — run this with --describe instead."
  echo ""
  exit 0
fi

if [ ! -t 0 ] && [ -z "${SHIPIT_ACCESS:-}" ] && [ -z "${SHIPIT_HARNESSES:-}" ]; then
  echo "==> No terminal to ask on, so every question will use its default."
  echo "    Installing this for someone else? Nothing has changed yet — stop,"
  echo "    run this again with --describe to get the questions and their"
  echo "    options, ask them, then run it with their answers."
  echo ""
fi

DOMAIN=""
REPO_URL=""
ZERO_TRUST_DONE=""
if [ -f "$CONFIG_FILE" ]; then
  # shellcheck source=/dev/null
  source "$CONFIG_FILE"
fi

# Precedence: environment, saved config, existing origin, public default.
DEFAULT_REPO_URL="https://github.com/nikzlabs/shipit.git"
REPO_URL="${SHIPIT_REPO_URL:-$REPO_URL}"
if [ -z "$REPO_URL" ] && [ -d /opt/shipit/.git ]; then
  REPO_URL=$(git -C /opt/shipit remote get-url origin 2>/dev/null || true)
fi
if [ -z "$REPO_URL" ]; then
  REPO_URL="$DEFAULT_REPO_URL"
fi

echo "==========================================="
echo "  ShipIt - Server Provisioning"
echo "==========================================="
echo ""
resolve_access

mkdir -p "$(dirname "$CONFIG_FILE")"
cat > "$CONFIG_FILE" <<EOC
DOMAIN="$DOMAIN"
REPO_URL="$REPO_URL"
ZERO_TRUST_DONE="${ZERO_TRUST_DONE:-}"
EOC
chmod 600 "$CONFIG_FILE"

CHANNEL_FILE="/opt/shipit/.release-channel"

# Stable is the latest final release, as in update.sh: the branch tip can be a release
# that was merged but not published.
channel_ref() {
  local ch="$1" tag rc=0
  if [ "$ch" = "stable" ]; then
    git -C /opt/shipit ls-remote --exit-code --heads origin refs/heads/stable >/dev/null || rc=$?
  fi
  # Status 2 is "no such branch"; any other failure says nothing about the branch.
  if [ "$ch" != "stable" ] || [ "$rc" -eq 2 ]; then
    echo "origin/main"
    return 0
  fi
  if [ "$rc" -ne 0 ]; then
    echo "Error: Could not ask origin for its stable branch. Run this again." >&2
    return 1
  fi
  tag="$(git -C /opt/shipit tag --no-column --merged refs/remotes/origin/stable \
    | { grep -E '^v[0-9]+\.[0-9]+\.[0-9]+$' || true; } \
    | sort -V \
    | tail -n1)"
  if [ -z "$tag" ]; then
    echo "Error: No final release tag (vX.Y.Z) is reachable from origin/stable, so the stable channel has nothing to install." >&2
    echo "  To follow main instead, write 'edge' to $CHANNEL_FILE and run this again." >&2
    return 1
  fi
  echo "refs/tags/$tag"
}

if [ -d /opt/shipit/.git ]; then
  echo "==> Repo already cloned, syncing to its release channel..."
  CHANNEL="$(cat "$CHANNEL_FILE" 2>/dev/null || echo edge)"
  git -C /opt/shipit fetch origin --tags --prune
  REF="$(channel_ref "$CHANNEL")"
  echo "    channel=$CHANNEL ref=$REF"
  git -C /opt/shipit reset --hard "$REF"
else
  echo "==> Cloning repo..."
  apt-get update -qq
  apt-get install -y -qq git
  git clone "$REPO_URL" /opt/shipit
  echo "stable" > "$CHANNEL_FILE"
  git -C /opt/shipit fetch origin --tags --prune
  REF="$(channel_ref stable)"
  echo "==> Pinning new install to stable channel (ref $REF)"
  git -C /opt/shipit reset --hard "$REF"
fi

if command -v docker &>/dev/null; then
  echo "==> Docker already installed, skipping."
else
  echo "==> Installing Docker..."
  apt-get update -qq
  apt-get install -y -qq ca-certificates curl gnupg
  install -m 0755 -d /etc/apt/keyrings
  curl -fsSL https://download.docker.com/linux/ubuntu/gpg | gpg --dearmor -o /etc/apt/keyrings/docker.gpg
  chmod a+r /etc/apt/keyrings/docker.gpg
  echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.gpg] https://download.docker.com/linux/ubuntu $(. /etc/os-release && echo "$VERSION_CODENAME") stable" > /etc/apt/sources.list.d/docker.list
  apt-get update -qq
  apt-get install -y -qq docker-ce docker-ce-cli containerd.io docker-compose-plugin
fi

if ! command -v jq &>/dev/null; then
  apt-get update -qq
  apt-get install -y -qq jq
fi

compose_version="$(docker compose version --short 2>/dev/null)" || compose_version=""
compose_version="${compose_version#v}"
minimum_compose="2.24.4"
if [ "$(printf '%s\n%s\n' "$minimum_compose" "$compose_version" | sort -V | head -n1)" != "$minimum_compose" ]; then
  echo "Error: Docker Compose $minimum_compose or newer is required (found ${compose_version:-none})." >&2
  exit 1
fi
docker_api_version="$(docker version --format '{{.Server.APIVersion}}' 2>/dev/null || true)"
minimum_docker_api="1.48"
if [ -z "$docker_api_version" ] || [ "$(printf '%s\n%s\n' "$minimum_docker_api" "$docker_api_version" | sort -V | head -n1)" != "$minimum_docker_api" ]; then
  echo "Error: Docker Engine API $minimum_docker_api or newer is required (found ${docker_api_version:-unknown})." >&2
  exit 1
fi

# Expand Docker's pool for two networks per contained session.
DAEMON_JSON="/etc/docker/daemon.json"
DESIRED_POOL='172.16.0.0/12'
if [ -f "$DAEMON_JSON" ] && grep -q "$DESIRED_POOL" "$DAEMON_JSON" 2>/dev/null; then
  echo "==> Docker address pools already configured, skipping."
else
  echo "==> Expanding Docker network address pools..."
  if [ -f "$DAEMON_JSON" ]; then
    jq '. + {"default-address-pools": [{"base": "172.16.0.0/12", "size": 24}]}' "$DAEMON_JSON" > "${DAEMON_JSON}.tmp"
    mv "${DAEMON_JSON}.tmp" "$DAEMON_JSON"
  else
    cat > "$DAEMON_JSON" <<'EODJ'
{
  "default-address-pools": [
    { "base": "172.16.0.0/12", "size": 24 }
  ]
}
EODJ
  fi
  systemctl restart docker
fi

# Increase host-wide inotify limits for concurrent sessions.
INOTIFY_CONF="/etc/sysctl.d/99-shipit-inotify.conf"
if [ -f "$INOTIFY_CONF" ]; then
  echo "==> inotify limits already configured, skipping."
else
  echo "==> Raising inotify watcher limits..."
  cat > "$INOTIFY_CONF" <<'EOI'
fs.inotify.max_user_watches=524288
fs.inotify.max_user_instances=512
EOI
  sysctl --system >/dev/null
fi

echo "==> Installing self-updater and restarter services..."
cp /opt/shipit/deployment/vps/shipit-updater.service /etc/systemd/system/
cp /opt/shipit/deployment/vps/shipit-updater.path /etc/systemd/system/
cp /opt/shipit/deployment/vps/shipit-restarter.service /etc/systemd/system/
cp /opt/shipit/deployment/vps/shipit-restarter.path /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now shipit-updater.path
systemctl enable --now shipit-restarter.path

# Probe NET_ADMIN inside a disposable network namespace.
egress_host_capable() {
  docker run --rm --cap-add NET_ADMIN alpine sh -c 'ip link set lo down' >/dev/null 2>&1
}

persist_egress_enforce() {
  local value="$1"
  mkdir -p "$(dirname "$SHIPIT_ENV_FILE")"
  touch "$SHIPIT_ENV_FILE"
  chmod 600 "$SHIPIT_ENV_FILE"
  if grep -q '^SESSION_EGRESS_ENFORCE=' "$SHIPIT_ENV_FILE" 2>/dev/null; then
    sed -i "s/^SESSION_EGRESS_ENFORCE=.*/SESSION_EGRESS_ENFORCE=$value/" "$SHIPIT_ENV_FILE"
  else
    echo "SESSION_EGRESS_ENFORCE=$value" >> "$SHIPIT_ENV_FILE"
  fi
}

# What the next deploy would read: an earlier install can have saved the opt-out.
egress_opted_out() {
  [ "$( { [ ! -f "$SHIPIT_ENV_FILE" ] || . "$SHIPIT_ENV_FILE"; } >/dev/null 2>&1; printf '%s' "${SESSION_EGRESS_ENFORCE:-}")" = "0" ]
}

echo ""
echo "==> Checking agent egress containment support..."
if egress_host_capable; then
  if [ "$EGRESS_ANSWER" = "on" ] && egress_opted_out; then
    persist_egress_enforce 1
  fi
  if egress_opted_out; then
    echo "    Agent egress containment: DISABLED by SESSION_EGRESS_ENFORCE=0 (in $SHIPIT_ENV_FILE or this shell)."
    echo "    This host can run it. To turn it on, re-run with SHIPIT_EGRESS=on."
  else
    echo "    Agent egress containment: enabled (default-deny allowlist)."
  fi
else
  echo ""
  echo "  WARNING: this host can't run the egress containment sidecar."
  echo "  ShipIt isolates each agent container's outbound network with a privileged"
  echo "  NET_ADMIN sidecar (default-deny + allowlist). This host denied that"
  echo "  capability — common with rootless Docker or a locked-down kernel."
  echo ""
  echo "  Egress containment is ON by default and FAILS CLOSED: with it on, ShipIt"
  echo "  will refuse to start agent sessions on this host. You can disable"
  echo "  containment to let sessions run with UNRESTRICTED outbound network"
  echo "  (a prompt-injected agent could then exfiltrate credentials)."
  echo ""
  # An unanswered prompt keeps containment enabled.
  EGRESS_DISABLE="N"
  if [ -n "$EGRESS_ANSWER" ]; then
    if [ "$EGRESS_ANSWER" = "off" ]; then EGRESS_DISABLE="y"; fi
    echo "  Answer: containment $EGRESS_ANSWER (from SHIPIT_EGRESS)."
  elif [ -t 0 ]; then
    read -rp "  Proceed with egress containment DISABLED? [y/N]: " EGRESS_DISABLE
    EGRESS_DISABLE="${EGRESS_DISABLE:-N}"
  elif (unset SESSION_EGRESS_ENFORCE; egress_opted_out); then
    EGRESS_DISABLE="y"
    echo "  No terminal to ask on — using the answer saved in $SHIPIT_ENV_FILE."
  else
    echo "  No terminal to ask on and no SHIPIT_EGRESS answer — keeping containment ON."
  fi
  case "$EGRESS_DISABLE" in
    y|Y|yes|Yes|YES)
      persist_egress_enforce 0
      echo "    Egress containment DISABLED (SESSION_EGRESS_ENFORCE=0 persisted in $SHIPIT_ENV_FILE)."
      echo "    Re-enable later by removing that line and re-running deploy.sh."
      ;;
    *)
      if egress_opted_out; then persist_egress_enforce 1; fi
      echo "    Keeping egress containment ON (secure default). Sessions will fail to"
      echo "    start until this host can run the NET_ADMIN sidecar. To override later,"
      echo "    set SESSION_EGRESS_ENFORCE=0 in $SHIPIT_ENV_FILE and re-run deploy.sh."
      ;;
  esac
fi

persist_shipit_env() {
  local key="$1" value="$2"
  mkdir -p "$(dirname "$SHIPIT_ENV_FILE")"
  touch "$SHIPIT_ENV_FILE"
  chmod 600 "$SHIPIT_ENV_FILE"
  if grep -q "^${key}=" "$SHIPIT_ENV_FILE" 2>/dev/null; then
    sed -i "s|^${key}=.*|${key}=${value}|" "$SHIPIT_ENV_FILE"
  else
    echo "${key}=${value}" >> "$SHIPIT_ENV_FILE"
  fi
}

resolve_harnesses
if [ "$HARNESS_PERSIST" = "1" ]; then
  persist_shipit_env SHIPIT_HARNESSES "$HARNESS_CHOICE"
  echo "==> Agent harnesses: $HARNESS_CHOICE ($HARNESS_SOURCE; persisted in $SHIPIT_ENV_FILE)."
else
  echo "==> Agent harnesses: $HARNESS_CHOICE ($HARNESS_SOURCE)."
fi

echo "==> Building and starting ShipIt..."
bash /opt/shipit/deployment/vps/deploy.sh

if [ "$INSTALL_CLOUDFLARE" = "true" ]; then
  bash /opt/shipit/deployment/vps/cloudflare.sh
fi

TAILSCALE_FAILED=false
TAILSCALE_URL=""
if [ "$INSTALL_TAILSCALE" = "true" ]; then
  # Preserve setup success when the optional access step fails.
  TAILSCALE_URL_FILE="$(mktemp)"
  if SHIPIT_ACCESS_URL_FILE="$TAILSCALE_URL_FILE" bash /opt/shipit/deployment/vps/tailscale.sh; then
    TAILSCALE_URL="$(cat "$TAILSCALE_URL_FILE" 2>/dev/null || true)"
  else
    TAILSCALE_FAILED=true
  fi
  rm -f "$TAILSCALE_URL_FILE"
fi

if [ -f "$CONFIG_FILE" ]; then
  # shellcheck source=/dev/null
  source "$CONFIG_FILE"
fi

echo ""
echo "==========================================="
echo "  Setup complete"
echo "==========================================="
echo ""
if [ "$TAILSCALE_FAILED" = "true" ]; then
  echo "  WARNING: Tailscale access FAILED — see the error above."
  echo "  Fix the cause and re-run: bash /opt/shipit/deployment/vps/tailscale.sh"
  echo ""
fi
if [ "${ZERO_TRUST_DONE:-}" != "true" ] && [ "$INSTALL_CLOUDFLARE" = "true" ]; then
  echo "  WARNING: Cloudflare Zero Trust was disabled by explicit override, so this"
  echo "  instance is public unless another access layer protects it. A session is"
  echo "  then no different from any internet client, so ShipIt cannot keep it away"
  echo "  from its own API. To enable Zero Trust, re-run cloudflare.sh without"
  echo "  SHIPIT_ALLOW_PUBLIC_UNAUTHENTICATED=1."
  echo ""
fi
echo "  Sign in with your Claude account when ShipIt opens."
echo "  Logs:    docker compose -f /opt/shipit/deployment/vps/docker-compose.yml logs -f shipit"
echo "  Updates: Settings -> Advanced -> Software Updates (in the ShipIt UI)"
echo "  More:    /opt/shipit/deployment/README.md"
echo ""

if [ -n "${DOMAIN:-}" ] && [ "$INSTALL_CLOUDFLARE" = "true" ]; then
  ACCESS_URL="https://$DOMAIN"
elif [ -n "$TAILSCALE_URL" ]; then
  ACCESS_URL="$TAILSCALE_URL"
else
  ACCESS_URL=""
fi

if [ -n "$ACCESS_URL" ]; then
  echo "======================================================================="
  echo "  Open ShipIt at   $ACCESS_URL"
  echo "======================================================================="
else
  echo "======================================================================="
  echo "  ShipIt runs on 127.0.0.1:4123 inside this server — not reachable yet."
  echo "  Add access: bash /opt/shipit/deployment/vps/cloudflare.sh   (public, HTTPS)"
  echo "           or bash /opt/shipit/deployment/vps/tailscale.sh    (private tailnet)"
  echo "======================================================================="
fi
echo ""
