# Deploying ShipIt

Two install paths, deliberately aligned:

- **Local** (`deployment/local/`) — run ShipIt on your own macOS or Linux machine, bound to
  localhost. One-line install, manual updates, no access layer. Optional Tailscale access for
  reaching it from another device (`deployment/local/tailscale.sh`).
- **VPS** (`deployment/vps/`) — an always-on Linux server with optional Cloudflare Tunnel and/or
  Tailscale access and UI-driven self-updates.

Either path can be run **by an agent** instead of by hand — see
[Installing with an agent](#installing-with-an-agent).

---

## Installing with an agent

Tell an agent (Claude Code, Codex, or any other) "install ShipIt", and it can do the whole thing
for you: ask you the questions in chat, then run the install. Nothing here is a separate mode —
an agent-run install is the ordinary install with the answers already supplied.

**0. How the agent finds this.** `--help` on either installer lists the flags and every answer
variable, and an installer that is about to skip its questions — no terminal, no answers — says
so and names `--describe` before it changes anything. So an agent that never read this page still
has two ways to arrive at the right command. It is not forced, though: an agent that reads
nothing installs the approved defaults and asks you nothing.

**1. The installer describes its own questions.** `--describe` prints them as JSON and exits. It
needs no root, installs nothing, writes no file, and clones nothing, so it is safe to run before
you have decided to install at all:

```bash
# Local
bash <(curl -fsSL https://raw.githubusercontent.com/nikzlabs/shipit/stable/deployment/local/setup.sh) --describe

# VPS (the one-liner shape cannot pass an argument, so use the variable)
SHIPIT_DESCRIBE=1 bash -c "$(curl -fsSL https://raw.githubusercontent.com/nikzlabs/shipit/stable/deployment/vps/setup.sh)"
```

Each question carries its options, its default, the variable that answers it, and `askedWhen` —
which says whether it is always asked or only in one case (the Cloudflare questions, and the
containment question on a host that cannot contain the agent network). An agent should collect
the conditional answers up front, because an install that has started cannot stop to ask.

**2. You decide, not the agent.** The document tells the agent to show every question and to use
your answer. Two of them matter more than the rest:

- **The agent CLIs** are built into the images, so this is an install-time choice. Changing it
  later means editing the answer and running the deploy or update again.
- **Agent network containment** is only asked on a host that cannot run the containment sidecar.
  Answering `off` there means a prompt-injected agent could send your credentials out, and ShipIt
  stays reachable on loopback only (see *Sessions cannot reach this machine* below). With **no**
  answer the install keeps containment **on** — an agent cannot disable it by leaving the question
  out. A later run keeps an opt-out that was saved, and says so; `SHIPIT_EGRESS=on` ends it.

**3. The install runs with the answers as variables.** Same command everyone else uses:

```bash
SHIPIT_HARNESSES=claude,codex \
  bash <(curl -fsSL https://raw.githubusercontent.com/nikzlabs/shipit/stable/deployment/local/setup.sh)
```

An answered question is never asked. A mistyped option id fails in a second, before anything on
the machine changes.

### Every answer, in one place

| Variable | Installer | Answers |
|---|---|---|
| `SHIPIT_HARNESSES` | both | which agent CLIs to install (`claude`, `codex`, `opencode`, `opencode2`, `grok`, `antigravity`) |
| `SHIPIT_EGRESS` | both | `on` or `off` — the containment question, asked only on a host that cannot contain the agent network. On a host that can, `on` also ends an opt-out that an earlier install saved |
| `SHIPIT_ACCESS` | VPS | `cloudflare`, `tailscale`, both, or `none` |
| `SHIPIT_CF_DOMAIN` | VPS | the domain Cloudflare publishes ShipIt at |
| `SHIPIT_CF_API_TOKEN` | VPS | **secret** — the Cloudflare token that creates the Zero Trust application |
| `SHIPIT_CF_ACCOUNT_ID` | VPS | the Cloudflare account ID |
| `SHIPIT_CF_ALLOWED_EMAIL` | VPS | who may sign in — an email address or an email domain |
| `SHIPIT_TAILSCALE_AUTHKEY` | VPS | joins the tailnet without a browser sign-in |
| `SHIPIT_HOME` | local | where to install (default `~/.shipit`) |
| `SHIPIT_REPO_URL` | both | install a fork |

The Cloudflare token is a secret. Export it for the one command; do not write it into a file, a
log, or a commit. The installer never stores it and never echoes it.

---

## Local install (macOS + Linux)

One command clones ShipIt to `~/.shipit`, builds the images, and starts it detached at
`http://localhost:4123`:

```bash
bash <(curl -fsSL https://raw.githubusercontent.com/nikzlabs/shipit/stable/deployment/local/setup.sh)
```

It checks for `git` + Docker (with the Compose v2 plugin) and tells you how to install them if
missing — it never installs Docker for you. On Linux it raises inotify watcher limits if it can get
root/sudo; on macOS the Docker Desktop VM manages its own. No Cloudflare, Tailscale, or systemd is
involved — local binds to localhost only.

Overrides (set before the command):

- `SHIPIT_REPO_URL=https://github.com/you/shipit.git` — install a fork.
- `SHIPIT_HOME=/path/to/dir` — install somewhere other than `~/.shipit`.

### Giving sessions the GPU (WSL2 and Linux, NVIDIA)

Sessions can use the machine's NVIDIA GPU — the agent's container, Compose services that declare a
GPU, and containers the agent starts — once Docker on the host can run `--gpus` containers:

- **WSL2:** install the NVIDIA driver on Windows (not inside the distro). Then use Docker Desktop
  with the WSL 2 backend, or Docker Engine inside the distro with the
  [NVIDIA Container Toolkit](https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/latest/install-guide.html).
- **Linux:** the NVIDIA driver and the NVIDIA Container Toolkit.

Check it on the host with `docker run --rm --gpus all ubuntu nvidia-smi`, then turn on
**Settings → Advanced → GPU access** (off by default). A session gets the GPU when its container next
starts; if Docker cannot give it, the session starts without it and its transcript says why
(docs/325-session-gpu-access).

On WSL2 the agent's container also gets the host's DirectX libraries and GPU driver files, read-only
(`/usr/lib/wsl/lib`, `/usr/lib/wsl/drivers`). With them, the agent's built-in browser draws WebGL on
the GPU, and a Chrome that the agent starts can do the same. The built-in browser's screenshots of
WebGL content are then not pixel-identical to software-drawn ones; a page with no WebGL keeps its
picture. If Docker cannot start a container with those two mounts, the session keeps the GPU and
starts without them.

### Reaching a local install from another device (Tailscale)

The local install binds `127.0.0.1` only — ShipIt has no built-in authentication, so it must not be
published to a network without an access layer. To reach it from a phone or another machine over
Tailscale, with **working previews**:

```bash
~/.shipit/deployment/local/tailscale.sh
```

Unlike the VPS script this needs no `socat` forwarder and no systemd unit — the local install
publishes its own port. The script records the opt-in in `~/.shipit/.shipit.env`, restarts ShipIt, and
prints an access URL:

```
http://100-83-12-47.sslip.io:4123
```

- **Loopback is never removed.** `http://localhost:4123` keeps working on the machine itself.
- **Tailscale being down never blocks ShipIt from starting.** `setup.sh` and `update.sh` re-derive the
  tailnet address at every start; if Tailscale isn't connected they start ShipIt on loopback and say
  so, and the binding returns at the next start once Tailscale is back. A changed tailnet address is
  picked up the same way, with no edit. (Restoring it does require that next start — a published
  Docker port binding can't be added to an already-running container.) `tailscale.sh` itself is the
  exception, and deliberately so: it is the opt-in command, so it reports the problem and stops rather
  than claiming to have configured something it couldn't.
- **A host that cannot run the egress sidecar gets no tailnet binding.** Each start leaves it out and
  says why, and `tailscale.sh` stops with the same reason (see *Sessions cannot reach this machine*
  below).
- **Use the sslip.io URL, not the raw IP.** Previews are served at `{sessionId}--{port}.<host>`; a raw
  IP can't carry a wildcard subdomain, so `http://100.83.12.47:4123` gives a working app and blank
  previews. Same trade-offs as the VPS sslip.io path below: HTTP only (no wildcard cert for these
  names, so PWA install is unavailable; copy buttons use a fallback), and a device whose resolver blocks public
  names pointing into CGNAT `100.64/10` won't resolve it.

**Real HTTPS means terminating TLS yourself** — a wildcard DNS record you own pointed at the tailnet
address, a wildcard certificate for it, and a reverse proxy in front of ShipIt. The DNS record alone
is not enough.

**MCP sign-ins that follow OAuth 2.1 take one paste over plain HTTP.** Pressing **Connect** on an MCP
server sends the provider ShipIt's callback at the address in your browser's address bar. Providers
that follow OAuth 2.1 (Linear, for one) refuse a plain-HTTP callback on any host but loopback. On the
sslip.io or MagicDNS URL, ShipIt then gives the provider a `127.0.0.1` callback instead: the login
opens in a new tab, ends on a page that does not load, and you paste that page's address into the box
on the server's row. Over HTTPS, or with ShipIt open at `http://localhost:4123`, there is no paste
step. A one-click provider card has no paste step either; for it, use HTTPS or `localhost` (through
`ssh -L 4123:localhost:4123 <host>` if needed). A stored sign-in keeps working from every address.

To opt out, remove `SHIPIT_TAILNET_BIND` from `~/.shipit/.shipit.env` and re-run `update.sh`.

**macOS: the CLI lives inside the app bundle.** The standalone Tailscale app from
`tailscale.com/download/mac` puts its CLI at `/Applications/Tailscale.app/Contents/MacOS/Tailscale` and
never adds `tailscale` to your `PATH`. ShipIt probes that location automatically, so this normally just
works. If your install is somewhere else, point at it explicitly in `~/.shipit/.shipit.env`:

```
SHIPIT_TAILSCALE_BIN=/path/to/tailscale
```

Do **not** symlink the bundle binary onto your `PATH` — it resolves its bundle identifier from its own
executable path and aborts with `The current bundleIdentifier is unknown to the registry`. Use the
absolute bundle path (which is what ShipIt does).

To publish on your LAN instead, set `SHIPIT_BIND_ADDR=0.0.0.0` in `~/.shipit/.shipit.env`. That exposes
an unauthenticated agent with a shell and your repositories to that network — only do it on a network
you control, and don't count on a host firewall to contain it (Docker's published-port rules bypass
`ufw` on Linux; the macOS application firewall is off by default). A bind address the internet can
reach makes ShipIt public with no sign-in: anyone on the internet has your access, and a session is
no different from any internet client, so ShipIt cannot keep a session away from its own API.

**Live video in previews uses a second port.** While a session runs whose project marks a WebRTC media
server (`x-shipit-webrtc: true`), ShipIt also opens port 4125, UDP and TCP, on the addresses it is itself
published on; on a VPS with the Tailscale forwarder, also on the tailnet address. It is a relay that
passes media between a preview page and that media server. Reaching the server takes the session's
password. `SHIPIT_PREVIEW_RELAY_PORT` in the install's environment file (`~/.shipit/.shipit.env`, or
`/etc/shipit/shipit.env` on a VPS) changes the number. A Cloudflare Tunnel does not carry it, so over
Cloudflare live video works only on a device that is also on the tailnet. See
[`docs/352-preview-webrtc`](../docs/352-preview-webrtc/plan.md).

**Sessions cannot reach this machine.** In both egress modes, a session's containers cannot reach
this machine, private networks or the tailnet; open mode keeps internet access. A granted SSH
destination is the one exception, on its own port only. This needs the egress sidecar. On a host that
cannot run it (rootless Docker and locked-down kernels are the usual reason), ShipIt is reachable on
loopback only: each start leaves out a tailnet binding and a non-loopback `SHIPIT_BIND_ADDR` and says
so, and the orchestrator refuses to start with any other binding. Access from the same machine and
through an SSH tunnel keeps working. See
[`docs/319-api-reach-through-host`](../docs/319-api-reach-through-host/requirements.md).

See [`docs/254-local-bind-and-tailnet-access`](../docs/254-local-bind-and-tailnet-access/plan.md).

However you reach it, `/api/*` and `/ws/*` accept browser requests only from ShipIt's own
origin — the one in the address bar, whatever hostname that is (loopback, a tailnet IP, a
MagicDNS name, your domain). Nothing to configure: it is derived per request. Browser requests
are also checked against the hostname they arrived at, so a name an attacker owns cannot be
re-pointed at your instance to borrow your browser (DNS rebinding). That check needs no
configuration either for any hostname this page describes — an IP literal, `localhost`,
`*.ts.net`, `*.internal`, `*.home.arpa` and `<dashed-ip>.sslip.io` all prove themselves. (An mDNS
`*.local` name does not: any host on your link can claim one and re-point it, so declare it if
you use one.)

Set `SHIPIT_ALLOWED_ORIGINS` (comma-separated) in two cases:

- **You point your own domain at ShipIt.** A registrable name proves nothing about who owns it,
  so it has to be declared. The VPS scripts do this for you from the domain you gave `setup.sh`,
  `cloudflare.sh` or `tailnet-https.sh` — including on installs that already exist, since `deploy.sh` re-derives it
  on every update. A hand-rolled reverse proxy (Caddy, nginx, Traefik) or a domain pointed at a
  local/tailnet install needs the line. If you miss it, ShipIt logs
  `[origin-guard] refused an API request whose Host is "…"` and every API call answers 403 with
  the same hint — it does not fail silently.
- **Your reverse proxy rewrites the `Host` header** to a name other than the browser's, which
  would otherwise make the browser's own requests look cross-origin. Cloudflare and the
  Tailscale forwarder both preserve `Host`, so this is rare.

Write the scheme (`https://shipit.example.com`) and it is matched exactly for the cross-origin
rule; write a bare `host:port` and either scheme is accepted. Either form declares the hostname.

To see the question, and what a real run would do, without installing anything — it needs no
Docker and writes nothing:

```bash
bash <(curl -fsSL https://raw.githubusercontent.com/nikzlabs/shipit/stable/deployment/local/setup.sh) --dry-run
```

Day-to-day, from your checkout (default `~/.shipit`):

```bash
# Update to the latest code on your release channel, then rebuild + restart
~/.shipit/deployment/local/update.sh

# Stop ShipIt and clean up session containers (keeps your data volumes)
~/.shipit/deployment/local/stop.sh
# ...or also delete the workspace/credentials volumes (destructive):
~/.shipit/deployment/local/stop.sh --purge
```

> **If `update.sh` refuses with "has uncommitted changes" and you haven't edited anything:** you're on
> a copy from before this was fixed. `update.sh` used to reject *untracked* files too, and operator
> state (`.shipit.env`, written by the egress opt-out) lives in the checkout — so writing it wedged
> updates permanently. `git reset --hard` never touched untracked files in the first place, so the
> check now ignores them. To get the fix, clear the blocker once and update:
>
> ```bash
> mv ~/.shipit/.shipit.env /tmp/shipit.env.bak   # if you have one
> ~/.shipit/deployment/local/update.sh
> mv /tmp/shipit.env.bak ~/.shipit/.shipit.env   # restore; now ignored, won't block again
> ```

The local install runs in **manual update mode**: the channel selector in
**Settings → Advanced → Software Updates** works, but "Update Now" defers to `update.sh` rather than
updating in place (no host-side systemd watcher locally).

> **Ops sessions on an older local install:** an Ops session, and any session with
> Docker access, runs a second worker image that adds the Docker CLI and `journalctl`. The local
> install did not build it, so those sessions started without either tool. `update.sh` now builds it
> after the worker image; run it once. A session that was already open keeps its old container until
> that container is replaced.

> Contributing to ShipIt? `docker/local/prod.sh` builds the prod images from your *current checkout*
> and runs them in the foreground — the prod counterpart of `docker/local/dev.sh` — for testing in a
> prod-like environment without installing into `~/.shipit`.

---

## Choosing which agent harnesses to install

A **harness** is an agent CLI plus the adapter that normalizes its event stream. ShipIt installs
**Claude Code, Codex, and OpenCode** by default. A harness added to ShipIt later is offered in the
installer's list straight away but is not preselected — the default set changes only deliberately, so
an update never adds an agent CLI to your images behind your back. `SHIPIT_HARNESSES` narrows the
set, or names one that is not in it:

```bash
SHIPIT_HARNESSES=codex        # this install runs Codex only
SHIPIT_HARNESSES=claude,codex # Claude Code and Codex, no OpenCode
```

Narrowing is worth doing if image size or build time matters to you: each harness is a CLI baked
into both images.

It is a **build input, not a setting** — the CLIs are baked into the images — so changing it means
editing the env file and re-running the deploy, and there is nothing in Settings that adds or
removes a harness:

**Both installers ask the question once** — a checklist you move through with the arrow keys,
toggle with the space bar, and confirm with Enter — and keep your answer, so an update does not
change the set you selected. Presetting the variable (`SHIPIT_HARNESSES=codex bash setup.sh`)
skips the prompt, and so does having an agent run the install for you.

- **VPS**: the answer is persisted as `SHIPIT_HARNESSES` in `/etc/shipit/shipit.env`. To change it
  later, edit that line and run `bash /opt/shipit/deployment/vps/deploy.sh`.
- **Local**: the answer is persisted in `~/.shipit/.shipit.env`. To change it later, edit that
  line and run `deployment/local/update.sh`.

A harness that is not installed offers no models and does not appear in the model picker; a
deployment must install at least one, and an unrecognized name fails the build rather than quietly
producing an image without it. Credentials are a separate question — an installed harness still
needs an account or key connected in Settings before it can run a turn.

> **After changing the set, let existing sessions rotate.** A deploy deliberately does not kill
> running session containers, and they keep their old image until they go idle — so a session that
> was already open when you *added* a harness is running a container that does not have it yet, and
> a turn on the new harness there fails until that container is replaced. New sessions get the new
> image immediately. Nothing is lost either way; close (or wait out) the open sessions if a
> just-added harness reports a missing CLI.

---

## Deploying ShipIt to a VPS

Self-host ShipIt on any Linux VPS with Cloudflare Tunnel plus required Zero Trust access control, Tailscale access, or both.

## What you get

- ShipIt at `https://shipit.example.com` with SSL via Cloudflare, tailnet-only HTTPS via Tailscale, or both
- Required access control for Cloudflare Tunnel via Cloudflare Zero Trust (SSO, email allowlist, etc.)
- Preview subdomains through your chosen access hostname
- One-click updates from the ShipIt UI
- No open HTTP/HTTPS ports by default — ShipIt listens on localhost and access scripts proxy to it

## Prerequisites

- A Linux VPS — Ubuntu 24.04 is what the setup script targets. Recommended sizing: 8 GB RAM minimum, 16 GB recommended (each active session runs its own container).
- For Cloudflare: a domain on Cloudflare with **Advanced Certificate Manager** ($10/mo) if you need wildcard certs on nested subdomains (`*.shipit.example.com`). Alternatively, use a dedicated domain (e.g. `ship-it.ai`) where the free plan's `*.ship-it.ai` wildcard is sufficient.
- For Tailscale: access to a tailnet where you can authenticate this VPS.

## Step 1: Create server

1. Provision an Ubuntu 24.04 VPS with at least 8 GB of RAM
2. Note the server IP
3. SSH in as `root` (or as a user with sudo)

## Step 2: Provision the server

The script must run as root (it installs packages, configures Docker, and writes systemd units). The
command runs it via `sudo` — a harmless no-op if you SSH in as `root`.

```bash
ssh root@<server-ip>   # or: ssh <user>@<server-ip> for a sudo-capable user
sudo bash -c "$(curl -fsSL https://raw.githubusercontent.com/nikzlabs/shipit/stable/deployment/vps/setup.sh)"
```

The script first asks how you want to reach ShipIt. Cloudflare and Tailscale are independent
checkboxes — arrow keys move, the space bar toggles, Enter confirms:

```
  > [ ] Cloudflare Tunnel  public HTTPS domain, Zero Trust protected
    [*] Tailscale          private, reachable from your tailnet only
```

Tailscale is the default: it reaches your own devices and nothing else, with no domain to own and no
public URL to protect. Tick Cloudflare as well to get both, or tick neither to install ShipIt without
exposing it and add access later.

To try the questions without provisioning anything, add `--dry-run` (or set `SHIPIT_DRY_RUN=1`, which
is easier to pass through the one-liner above). The installer asks both questions, prints what a real
run would do, and exits. It needs no root and writes nothing:

```bash
SHIPIT_DRY_RUN=1 bash -c "$(curl -fsSL https://raw.githubusercontent.com/nikzlabs/shipit/stable/deployment/vps/setup.sh)"
```
A scripted install can pre-answer with `SHIPIT_ACCESS=tailscale` (or `cloudflare,tailscale`, or
`none`), which skips the question; so does running with no terminal, which keeps the default shown
above. It then automatically:
- Install git and clone ShipIt to `/opt/shipit` (installing a fork? prefix the command with `sudo env SHIPIT_REPO_URL=https://github.com/you/shipit.git` — plain `sudo` drops the variable from the environment)
- Install Docker
- Configure host limits needed for session containers and file watching
- Install the selected access path:
  - Cloudflare: install `cloudflared` from Cloudflare's apt repository, authenticate, create a Zero Trust Access application + policy via the Cloudflare API, create a tunnel, configure DNS routes, and lock down the firewall
  - Tailscale: install Tailscale, authenticate the VPS, run a Host-preserving forwarder on the node's tailnet IP, and print an sslip.io access URL (app + subdomain previews) that works with no further setup
- Build and start ShipIt

You can also run either access setup later:

```bash
bash /opt/shipit/deployment/vps/cloudflare.sh
bash /opt/shipit/deployment/vps/tailscale.sh
```

### Cloudflare Zero Trust access control

The Cloudflare setup script requires Zero Trust by default before it routes `shipit.example.com` and `*.shipit.example.com` to ShipIt. To create the required Cloudflare API token:

1. Go to [Cloudflare API Tokens](https://dash.cloudflare.com/profile/api-tokens)
2. Create a token with **Account > Access: Apps and Policies > Edit** permission
3. Note your **Account ID** from the Cloudflare dashboard overview page

The script will ask for these values and create a self-hosted Access application covering `shipit.example.com` and `*.shipit.example.com`, with an allow policy for your email or email domain.

To change the domain, run the script again and enter the new one. The Access application covers only the domain it was made for, so the script asks for the API token again and sets up Zero Trust for the new domain before it routes it. If that or the DNS setup fails, the old domain keeps working.

If Zero Trust setup fails or you leave the API token blank, the script exits before configuring public Cloudflare Tunnel ingress. For deliberate testing or when another access layer already protects the hostname, you can opt out explicitly:

```bash
SHIPIT_ALLOW_PUBLIC_UNAUTHENTICATED=1 bash /opt/shipit/deployment/vps/cloudflare.sh
```

That override publishes ShipIt publicly at `shipit.example.com` and `*.shipit.example.com`; do not use it for normal installs. Anyone on the internet then has your access, and a session is no different from any internet client, so ShipIt cannot keep a session away from its own API.

Users authenticate through Cloudflare before reaching ShipIt. You can use any identity provider Cloudflare supports (Google, GitHub, one-time PIN, etc.).

Once Cloudflare setup is complete, visit `https://shipit.example.com` — authenticate through Zero Trust, then complete Claude CLI OAuth.

## Updating

ShipIt updates itself from the UI. Go to **Settings → Advanced → Software Updates** and click **Check for Updates**. If an update is available, click **Update Now** — ShipIt will pull the latest code for your release channel, rebuild, and restart automatically.

### Release channels

ShipIt instances track one of two channels, selectable in the same Software
Updates panel:

- **Stable** (default for new installs) — advances only to vetted, tagged
  releases (`vX.Y.Z`). Fewer updates, lower risk. Follows the latest release tag on `stable`.
- **Edge** — tracks `main`, updated on every merge. For early adopters and
  contributors who want the latest changes.

The choice is stored in `/opt/shipit/.release-channel` (untracked, so it
survives updates and rebuilds). Existing installs that upgrade into this feature
default to **edge** so their behavior doesn't change; the selector lets them opt
into stable.

Switching from edge to a stable release that is *behind* your current code is a
**downgrade** — the UI warns before applying, because older code may not read
newer on-disk data cleanly.

See [`../RELEASING.md`](../RELEASING.md) for how maintainers cut a stable release.

To update manually via SSH, run the script that the UI runs. It follows your release channel:

```bash
ssh root@<server-ip>
bash /opt/shipit/deployment/vps/update.sh
```

To rebuild and restart the version you have, run `bash /opt/shipit/deployment/vps/deploy.sh`.

## Stopping ShipIt

To fully shut ShipIt down and clean up its session containers and networks:

```bash
ssh root@<server-ip>
bash /opt/shipit/deployment/vps/stop.sh
```

This stops the orchestrator and removes leftover session containers, but **preserves** the
`workspace` and `credentials` volumes so your sessions and provider sign-ins survive. Add `--purge`
to also delete those volumes (destructive). To bring it back up afterwards, run
`bash /opt/shipit/deployment/vps/deploy.sh`.

## Tailscale private access

You can add tailnet-only access during `setup.sh`, or later:

```bash
ssh root@<server-ip>
bash /opt/shipit/deployment/vps/tailscale.sh
```

The script installs Tailscale if needed, authenticates the VPS, and forwards the node's tailnet IP to ShipIt's localhost listener. It then prints an **sslip.io** access URL (see below) you can use immediately. It leaves the node's Tailscale hostname entirely to Tailscale, so rerunning it never renames your node. Any Cloudflare tunnel you configured separately continues to serve `https://shipit.example.com` and `*.shipit.example.com`.

On a host that cannot run the egress sidecar, sessions cannot be kept away from this machine and the tailnet, so the script says why and installs nothing, and the forwarder does not forward while that is so (it checks when it starts). ShipIt stays on `127.0.0.1:4123`, where Cloudflare Tunnel with Access and an SSH tunnel still reach it. See *Sessions cannot reach this machine* under the local install.

### Subdomain previews over Tailscale

ShipIt previews are served on subdomains (`{sessionId}--{port}.<host>`). Tailscale Serve can't carry those (it binds only the node's own name), so the script runs a Host-preserving TCP forwarder bound to the node's tailnet IP and needs a host whose wildcard resolves back to that IP.

**Default — sslip.io (zero setup, works today).** The script prints an access URL built from the node's tailnet IP in dash notation, e.g. `http://100-70-78-74.sslip.io`. [sslip.io](https://sslip.io/) is a public wildcard DNS resolver that maps any `<dashed-ip>.sslip.io` name straight back to that IP, so previews resolve at `{sessionId}--{port}.100-70-78-74.sslip.io` with **no tailnet policy edit and no owned domain**. As long as it answers honestly, the connection then rides the WireGuard-encrypted tailnet. HTTP only (there is no wildcard TLS cert for these names). The forwarder listens on port 80 by default so the URL needs no port suffix.

**If port 80 is already taken**, the script says so and moves the forwarder to port 4123 itself; the URL it prints then carries `:4123`, and whatever holds port 80 is left alone. Set `SHIPIT_TAILSCALE_PORT` (e.g. `8080`) to choose the port yourself — a port you chose is never moved: if it is taken, the script names what holds it and stops. Either way it proves the forwarder is really listening before printing a URL, because `systemctl status shipit-tailscale-preview` reports `active` even when every bind attempt fails (systemd supervises the retry loop, which stays alive).

Two caveats with this default:

- **DNS trust.** sslip.io sits in the resolution path. It serves a fixed IP-to-name mapping, but because the connection is HTTP (no cert pinning the server's identity), a resolver outage, a bad/cached answer, or DNS tampering could point your browser at a non-tailnet endpoint under the same host. If that dependency isn't acceptable, use the native MagicDNS hostname or owned-domain options below — or self-host the open-source sslip.io resolver on the node.
- **DNS-rebinding protection.** A device whose resolver refuses public names that point into CGNAT `100.64/10` space (some routers, Pi-hole, NextDNS) won't resolve sslip.io — sslip.io serves these, but a hardened local resolver may block it; use one of the alternatives below on such a device.

#### Optional — a cleaner hostname via native MagicDNS

If you'd rather use the node's native MagicDNS name (`http://<node>.<tailnet>.ts.net` — the script prints the actual name) and drop the third-party resolver, grant the node Tailscale's MagicDNS wildcard capability once. After running the script, add this `nodeAttrs` block to your [tailnet policy file](https://login.tailscale.com/admin/acls), using the node's tailnet IP:

1. Open the [Access controls page](https://login.tailscale.com/admin/acls).
2. Click the **JSON editor** toggle at the top (Tailscale defaults to the Visual editor, which has
   no place to paste a raw block).
3. Add `nodeAttrs` as a **top-level key** in the policy object — a sibling of `"acls"`, `"groups"`,
   etc., **not** nested inside them. Watch the JSON commas: top-level keys are comma-separated.
4. Click **Save**.

```json
{
  "acls": [
    // ...your existing rules...
  ],
  "nodeAttrs": [
    { "target": ["<node-tailscale-ip>"], "attr": ["dns-subdomain-resolve"] }
  ]
}
```

Replace `<node-tailscale-ip>` with the VPS's `100.x.y.z` tailnet IP — `tailscale ip -4` on the node
prints it (a `tag:` target works too, and survives the node's IP changing). The same grant is also reachable in
the Visual editor under **Definitions → Node attributes**, but the JSON editor is the direct
paste-it-in path.

Requirements and caveats:

- **Tailscale v1.96+** on the VPS *and* on the devices you browse from (the capability landed in v1.96; it is not in older clients).
- **The capability is gated per-tailnet at Tailscale's control plane** and is still rolling out. If saving the policy is rejected with `tailnet is not permitted to use the "dns-subdomain-resolve" node attribute`, your tailnet doesn't have it enabled yet — request access from Tailscale (support / feature preview). The sslip.io URL keeps working in the meantime.
- **HTTP only** — there is no wildcard TLS cert for `*.ts.net` ([tailscale/tailscale#7081](https://github.com/tailscale/tailscale/issues/7081)). This is safe because tailnet traffic is already WireGuard-encrypted end to end.

For unattended setup, provide an auth key:

```bash
SHIPIT_TAILSCALE_AUTHKEY=tskey-auth-... bash /opt/shipit/deployment/vps/tailscale.sh
```

### Https over Tailscale

Browsers offer the camera, the microphone, WebXR, WebCodecs, service workers and the clipboard only on
`https` or `localhost`. `tailnet-https.sh` gives a server an `https` address that covers ShipIt and its
previews. The `http` address stays. It works for servers; a local install is opened on `localhost`, where
browsers already offer these functions.

You need one name, a part of a domain you own, for example `ship.example.com`. A single server can use it as its
address. Several servers share it, and each gets a part of it, for example `alice.ship.example.com`. The rest of
the domain stays where it is, but `ship.example.com` must not be in use for something else, such as a Cloudflare
Tunnel. [deSEC](https://desec.io), a free DNS service, takes over that part, so that each server can change its
own name only. A new deSEC account holds one such name, which is enough for all servers.

deSEC also has free names, such as `yourteam.dedyn.io`. It gives out no new ones since 2026-09-21, until further
notice. A name that you already have works in the same way.

**By hand, once:** create the account at desec.io. There, under Token Management, create a token with *Can create
domains* and, in the advanced settings, *Can manage tokens*. The script prints these steps too. This
is the *full token*: it can change everything in the account, so keep it in a password manager.

**On each server,** after `tailscale.sh`:

```bash
bash /opt/shipit/deployment/vps/tailnet-https.sh
```

The very first run, for the first server, only prints the `NS` records that hand `ship.example.com` to deSEC. Add
them where the domain's DNS is now, then run the script again. For `ship.example.com` the script hands over
that name itself, and for `alice.ship.example.com` the name without its first part. Under an ending such as
`co.uk`, `ship.example.co.uk` gives all of `example.co.uk`: do not add those records, and follow the printed steps
to hand over only your name.

It asks for the server's name and for a token, gets a certificate from Let's Encrypt, restarts ShipIt, and
prints the address. The certificate renews by itself, and ShipIt warns in its top bar if that fails.

- **With the full token,** the script makes a token that can change only this server's name, stores that one and
  forgets the full one.
- **For a teammate's server,** make them a limited token on any server of yours, and send it to them over a
  private channel. They enter it instead of the full one:
  ```bash
  bash /opt/shipit/deployment/vps/tailnet-https.sh token bob.ship.example.com
  ```
- **When the name already points to another server,** the script says so and changes nothing, unless you confirm
  that this server replaces it.
- **When port 443 is taken,** the script changes nothing and says what uses it. If that is Tailscale Serve, it prints
  the command that turns off only that entry, for example `sudo tailscale serve --https=443 off`. The
  `https://….ts.net` address of that entry then stops working. Run the script again afterwards. Or pick another port,
  which becomes part of the address: `SHIPIT_HTTPS_PORT=8443 bash /opt/shipit/deployment/vps/tailnet-https.sh`
- **Without a terminal,** set `SHIPIT_HTTPS_NAME` and `SHIPIT_DESEC_TOKEN`; `SHIPIT_HTTPS_REPLACE=1` confirms a
  replacement.

The name and the server's Tailscale address are public in DNS, and the name is in the public certificate logs. Only
devices on your tailnet can open it.

**A device says that it cannot find the server.** Its DNS server probably hides names that point to private
addresses, as some routers and company networks do; the sslip.io address fails there too. In Tailscale's admin
console under DNS, add a public nameserver, for example 1.1.1.1, and restrict it to your shared name. Devices
that use Tailscale's DNS then find it everywhere. After a server's Tailscale address changed, a device can also
need 15 minutes to find the new one.

**To see what the service does:** `journalctl -u shipit-tailnet-https -f`

**To remove it:**

```bash
systemctl disable --now shipit-tailnet-https
rm -rf /etc/systemd/system/shipit-tailnet-https.service /etc/shipit/tailnet-https /opt/shipit/.tailnet-https-status.json
bash /opt/shipit/deployment/vps/restart.sh
```

Then delete the server's token and records at desec.io. A web server of your own in front of ShipIt works as
well; declare its name in `SHIPIT_ALLOWED_ORIGINS` (see *Network exposure* above).

Design: [`docs/353-tailnet-https-previews`](../docs/353-tailnet-https-previews/plan.md).

## Troubleshooting

**Check orchestrator logs:**
```bash
docker compose -f deployment/vps/docker-compose.yml logs -f shipit
```

**Check Cloudflare tunnel logs:**
```bash
journalctl -u cloudflared -f
```

**Check updater logs:**
```bash
journalctl -u shipit-updater -f
```

**Rebuild and restart Cloudflare access:**
```bash
bash /opt/shipit/deployment/vps/deploy.sh
systemctl restart cloudflared
```

**Upgrade cloudflared:** ShipIt's updater does not touch it, and it does not update itself. Upgrade it with apt, then restart it; the tunnel drops for a few seconds and the UI reconnects.
```bash
apt-get update && apt-get install -y cloudflared
systemctl restart cloudflared
cloudflared --version
```
A host set up before `cloudflare.sh` used Cloudflare's apt repository has cloudflared from a one-off `.deb` and no repository to upgrade from. Add the repository once, then run the commands above:
```bash
curl -fsSL https://pkg.cloudflare.com/cloudflare-main.gpg -o /usr/share/keyrings/cloudflare-main.gpg
chmod a+r /usr/share/keyrings/cloudflare-main.gpg
echo "deb [signed-by=/usr/share/keyrings/cloudflare-main.gpg] https://pkg.cloudflare.com/cloudflared any main" > /etc/apt/sources.list.d/cloudflared.list
```

**Check session containers:**
```bash
docker ps --filter "label=shipit-stack=shipit"
```
