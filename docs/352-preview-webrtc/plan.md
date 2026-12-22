---
issue: nikzlabs/shipit#3478
title: Live video and data channels in previews — design
description: One relay process with one port of its own passes media to the media servers of the sessions that ask for it; what separates the sessions, what each boundary must stop, and the other shapes compared.
---

# Live video and data channels in previews — design

Implements [requirements.md](requirements.md), cited as (req N). **Nothing here is built.**

## Summary

- A project marks its media server in the Compose file. Without a mark, nothing in this design runs
  (req 8).
- ShipIt then runs **one relay** for the installation, in a container of its own, with **one new port**
  for UDP and TCP (req 6). This is the shape that the user asked about; it is still an open question in the
  requirements. A relay (a TURN server) is a standard helper that passes WebRTC media on.
- Each session has its own password. It opens only the **marked media servers of that session**, and
  nothing else (req 3, 4).
- The script that ShipIt already puts into preview pages tells the browser about the relay. The app's code
  and the media server's settings do not name it (req 2).
- The relay's container has no access to Docker or to ShipIt's data, and a firewall that lets it send UDP
  to the marked media servers only.

A throwaway version ran a stock LiveKit server and its web client over UDP and over TCP, outside Docker.
See [What was checked](#what-was-checked).

## The parts

```
browser ──UDP or TCP──▶ relay, one new port ──UDP──▶ media server of session A
                        checks A's password    └─✕─▶ anything else
```

### 1. The mark in the Compose file (req 8, 9)

```yaml
services:
  livekit:
    image: livekit/livekit-server
    x-shipit-webrtc: true
```

It sits on the media server, beside `x-shipit-preview` and `x-shipit-secrets`. So it says two things:
the project needs WebRTC, and which container the browser may reach.

A repository can set this mark, and so open the port on the user's installation. No question to the user
is planned: the port is reachable only where ShipIt itself already is, and it does nothing without a
password.

### 2. The relay

A small Go program on top of **pion**, the TURN library that LiveKit itself uses. ShipIt already builds a
Go program into its firewall image (`docker/egress-sidecar/sni-proxy`). Beside the library, it does this:

- **It knows the sessions:** a list of session id, password, session network, and the addresses of the
  marked services. ShipIt writes the list to a file that the relay can only read.
- **It checks each packet.** What a session sends goes only to an address on that session's list, and only
  such an address may send back.
- **It ties each media socket to the session's network interface.** The kernel then keeps the packet on
  that network even if the list is wrong.
- **It limits callers without a password:** a connection that has not signed in is closed after 10 seconds,
  and only a fixed number of them may be open.

ShipIt creates the container:

- **Networks:** one network of its own, for the published port, and the network of each running session
  that has a marked service. ShipIt attaches and detaches it as it does with its own container
  (`joinSessionNetworkEndpoints`, `releaseSessionNetwork`; `resetSessionNetwork` detaches everybody). A
  network is attached only after ShipIt has inspected it: `internal: true`, no address for the host, no IPv6.
- **Firewall, in both directions,** in place before the relay starts and before each new network is
  attached. Each rule names the network interface.
  - Published network: only the relay's port comes in, and only answers go out.
  - Session networks: first a rule that drops ShipIt's own address there; then only UDP from and to the
    marked addresses, between the media ports and never the relay's own port.

  Everything else is dropped. So the relay can open no TCP connection, ShipIt included. A marked service can
  send UDP to the media sockets, which it must; the relay passes that on to the browser of the same session
  without reading it. No other session container reaches the relay, except for the moment described below. A short-lived helper installs it, as for session containers
  (docs/319-api-reach-through-host). The incoming rules are new: today's script has only outgoing ones. The
  relay has no right to change them.
- **The API guard refuses the relay's addresses** as those of an untrusted container
  (`registerUntrustedContainerNetwork`). Without that, the guard would take an address it does not know for the
  user's browser, and the firewall would be the only wall in front of ShipIt.
- **When a marked service stops or moves,** its address leaves the list and the firewall, and connections to
  it are closed. Docker can give the address to another container before that. For that moment, a page of the
  same session and that other container of the session could exchange UDP through the relay. Neither ShipIt nor another session
  can get into this position. ShipIt joins a session network before the relay does and removes the relay when
  it starts itself, so the rule for its own address is always right. And it detaches the relay before a
  session network is removed, and the rules name the interface.
- **Hardening:** no capabilities, no new privileges, not root, read-only, no Docker socket, no
  `shipit-parent-session` label (so an agent with Docker access cannot manage it), the installation's
  `shipit-stack` label, no packet forwarding between its networks, and memory and process limits.
- **Lifetime:** it runs while a session with a marked service runs. The port is closed otherwise.

On a host that cannot run ShipIt's firewall there is no relay.

### 3. The port (req 5, 10)

One number, for UDP and TCP, with a default that an installation can change. ShipIt publishes it on the
addresses where ShipIt itself listens. It reads those from its own container, and on a VPS it adds the
tailnet address that the Tailscale forwarder records (`/opt/shipit/.tailnet-preview-host`). So no setup
script and no forwarder is needed for it. When an address changes, ShipIt creates the container again.
When the number is taken, the media service's log says so and the preview works without the relay.

### 4. The script in the preview page (req 8)

`injectPreviewBootstrap` (`preview-proxy.ts`) already adds scripts to each preview page. In a session with a
marked service, one more wraps `RTCPeerConnection`, the browser function that WebRTC libraries use, and adds
the relay to the helpers that the app passes. It also covers `setConfiguration`.

- **Addresses:** the page's own host name with the relay's port, once for UDP and once for TCP. The browser
  tries both and prefers UDP. When the installation has a Tailscale forwarder, its host name is added too
  (`readTailnetPreviewHost` in `services/misc.ts`); that is what makes a page opened through Cloudflare work.
- **Password:** random, one per session. It is an attribute of the script tag, as in the embed resolver, so
  that the script's hash for a content security policy stays constant.
- **Not for other websites.** Two checks, and both are needed:
  - The name after `<session>--<port>.` must be one that ShipIt answers to (`isTrustedRequestHost` in
    `api-origin-guard.ts`). The preview proxy itself accepts any name, so a website could point a name of
    its own at ShipIt and read the page as its own.
  - A request with an `Origin` header gets the page without the password, and the page is marked
    `Vary: Origin` so that a cache does not mix the two. Some development servers let every website read
    their pages, and a browser sends the header with every such request.

## What each boundary must stop

| Boundary | What it must stop | What stops it |
|---|---|---|
| Other sessions | Session A's password or page reaching B's services | The check on each packet; behind it, the socket tied to A's network |
| A's own other services | A page reaching A's database or agent by UDP | The list and the firewall have only the marked services, except for the moment described above |
| The machine, tailnet, private networks, the internet | The relay used as a door into them, or as an open relay | The check; behind it, the relay's firewall |
| ShipIt itself | Reaching the orchestrator, which is on every session network | The same two; behind them, the API guard |
| A website in the user's browser | A foreign page using the relay on localhost or the tailnet | The password, which it can read neither from another origin nor under a name of its own |
| Another session's container | Using a stolen password | ShipIt keeps session containers away from the machine's addresses (docs/319-api-reach-through-host), and the relay's own port is closed on session networks |
| A stranger without the password | Reaching a session, or using up the relay | pion refuses every relay request. It does answer a plain address question (STUN), and each connection takes some memory; the limits in part 2 bound that |

**What it does not stop:**

- **A taken-over relay reaches several sessions.** One process serves all of them. An attacker who controls
  it can send UDP to the marked media servers of all sessions that run at that time, and can watch or cut
  their encrypted media. The firewall leaves nothing beyond that: no other service, no TCP, no ShipIt, no
  host. With one port for all, no shape avoids a shared part.
- **A leaked password stays valid** for the life of the session. An expiry would limit that, and running
  video would go on; but a page that is open for longer than the expiry could not connect again after an
  interruption until it is loaded anew. The password opens only the media server, which has its own
  sign-in (LiveKit: a token).

## Options compared

The goal is req 3 and 4. The measure is what is open when nothing fails, and what an attacker gets when
one part fails. "Marked servers" means UDP to the marked media servers of the running sessions.

| Option | When nothing fails | The part a stranger reaches is taken over | The relay software is taken over by someone with a password |
|---|---|---|---|
| **A. One relay process, one new port, own rules and firewall** | Meets req 3 and 4 | Marked servers of all sessions | The same |
| **B. A small entry process on one new port, and a relay per session behind it** | Meets req 3 and 4 | The same as A: the entry leads to every relay and knows the passwords | One session |
| **C. A relay per session behind ShipIt's web port** | Meets req 3 and 4 | ShipIt's main process: **everything** | One session |
| **D. A relay per session, one port each** | Meets req 3 and 4 | One session | One session |
| **E. One shared coturn** | **Fails req 3:** any session's password opens all sessions | All attached networks | The same |
| **F. Publish the media server's own port** | Only the media server is reachable, with no password of ShipIt's | One service of one session | No relay |

**Recommendation: A.**

- **B isolates better in one respect.** Strangers reach only a small entry there, and the larger relay
  software is locked into one session. In A they reach the library's message handling, and that process is
  shared. A is still preferred for three reasons. The firewall leaves a taken-over relay only the marked media
  servers. pion is written in Go, a language without the usual memory faults. And B's entry is protocol code
  of our own in front of strangers: a relay connection names its session only in the second message, so the
  entry must take part in the sign-in, for UDP and TCP. B stays the next step if a shared relay is not
  acceptable.
- **Against C:** it needs no new port, but it carries no UDP (req 6) and puts the check into the process
  with Docker access.
- **D is the safest on isolation.** Its price is a range of ports on every installation.
- **E, read in coturn's source** (`good_peer_addr` in `src/server/ns_turn_server.c`, 2026-12-21): the allow
  and deny rules take a *realm* and the address, and no user. Browsers do not choose a realm.
- **F** does not meet req 2: LiveKit has no setting for an outside port that differs from the inside one, so
  each session needs its own media ports in the project's settings. It also opens a service on the machine's
  address without ShipIt's password.
- **A hosted relay** (for example Cloudflare Realtime TURN) sits on the internet and has no route to a
  session network.

## Who can reach the port, and what a stranger can do

| Installation | Who reaches the port | Without a password |
|---|---|---|
| Local, default | Programs and web pages on this machine | A refusal, or their own address. A web page can tell from it that a relay runs here |
| Local with the tailnet binding, or VPS with Tailscale | The devices on the tailnet | The same. They can already open ShipIt, which has no sign-in of its own |
| VPS with Cloudflare only | Nobody outside: the port is on 127.0.0.1 | Nothing |
| `SHIPIT_BIND_ADDR` on a LAN or public address | Everyone who can open ShipIt there | The same. They already have the whole ShipIt |

On a public address, UDP adds one thing: the relay's answer can be sent to a forged address. The answers are
small packets; their size against the request must be measured, and limited if it is larger.

## Where it works (req 5)

The host must be able to run ShipIt's firewall; rootless Docker and some locked-down kernels cannot. No real
installation was tested; see [What was checked](#what-was-checked).

| ShipIt opened through | Receives video, data channel | Sends camera and microphone |
|---|---|---|
| `localhost` | yes, over TCP: Chromium did not use a UDP relay on localhost | yes, once the pane permits it (nikzlabs/shipit#3480) |
| Tailscale, default address (`http`) | expected, UDP or TCP | **no**: browsers offer them only on https or localhost |
| Tailscale with an own https domain | expected, if the domain leads to the machine itself | expected, once the pane permits it |
| Cloudflare, device on the installation's tailnet | expected, over the tailnet | expected, once the pane permits it |
| SSH tunnel | expected over TCP, if the tunnel also forwards the relay's port under the same number | expected, once the pane permits it |
| Cloudflare, device not on the tailnet | **no** | **no** |

A tailnet whose access rules name single ports must also allow this one.

**https (nikzlabs/shipit#3479) is not needed** for receiving video and for data channels. It is needed to
*send* camera or microphone from the default Tailscale address.

**Cloudflare Tunnel** carries only web traffic for a normal browser. Its documentation says: "Non-HTTP
services require installing `cloudflared` on the client", and UDP is not in the list of services for a public
host name.

**A page over Cloudflare with the relay on the tailnet.** An https page may use a relay at a private address
in Chromium 160 and Firefox 162 today, without a question to the user. Chromium has a stricter rule in its
code that is still off by default (`LocalNetworkAccessChecksWebRTC`): a page from the internet then needs the
user's permission to reach a private address, and Tailscale's range counts as one. With the rule switched on,
the test needed that permission **and** `allow="local-network-access"` on the preview frame. So the frame
permissions of #3480 should include it. Pages opened on localhost or the tailnet are not affected.

## What the project changes

- The mark on the media server (part 1).
- Where the media server looks up its **public** address, that must be off in a session. LiveKit with
  `use_external_ip: true` did not start without outside access in the test, and the relay does not send to an
  outside address anyway. One variable does it, without a second settings file:

```yaml
    environment:
      LIVEKIT_RTC_USE_EXTERNAL_IP: "false"
```

Both go into `/shipit-docs/compose.md`. A direct connection between two browsers without a media server gets
no help from the relay, and neither does a client that is not a web page.

## Would anyone notice if it were removed?

| Element | Without it | Kept |
|---|---|---|
| The mark in the Compose file | The port would be open on every installation, and the relay could not tell the media server from a database | yes |
| The script in the page | Each project wires the relay itself, with an address that depends on how the page was opened | yes |
| The tailnet's name as a second address | Cloudflare never works (req 5) | yes |
| The check on each packet | The firewall allows all marked servers, so sessions could reach each other's | yes |
| The socket tied to the session's network | Nothing, until the list is wrong | yes, it is one socket option |
| The firewall | A taken-over relay reaches the host, the internet and ShipIt | yes |
| The API guard knowing the relay | Nothing, until the firewall has a fault | yes, it is one call |
| The two checks before the password goes into a page | A website that knows the preview's address could use the relay | yes |
| TCP | No connection on localhost in Chromium, through SSH, or where UDP is blocked | yes |
| Stopping the relay when no session needs it | An open port for nothing | yes |
| A relay per session | See option B | no |
| Passwords that expire | A leaked password works for the life of the session | no |
| Address and password as environment variables | Only a client that is not a web page would miss them | no |
| A bandwidth limit | One session can slow down another's video | no, until someone sees it |

## What was checked

Two throwaway builds on 2026-12-22, in one container without Docker, with LiveKit 1.14.0, its ordinary
settings file, and its web client. One page sent video and data, one received. In each run every direct way
was closed, so only the relay was left.

**The relay of this design** (Go with pion, UDP and TCP on one port, a list of sessions, the check on each
packet), in Chromium 160, at a private address:

| Check | Result |
|---|---|
| UDP only; TCP only; both | Video and data channel run each time; with both, the browser takes UDP |
| The page and the relay on localhost | TCP runs. Chromium gets no address over UDP |
| Wrong password | No connection |
| Session B's valid password, towards A's media server | No connection; the relay logged the refused packet |
| Tying a socket to a network interface without special rights | Possible on kernel 6.8. That it keeps sessions apart could not be shown on one machine |
| Memory of the relay | About 12 MB |

**An earlier build** with coturn behind the web port, for the parts that stay the same:

| Check | Result |
|---|---|
| Chromium 160 and Firefox 162, with and without the script and relay, over TCP | With: video and data. Without: no connection |
| Host name `<session>--<port>.localhost` | Both browsers resolve it |
| Public https page, private relay address | Works in both. With Chromium's stricter rule on: only with permission and the frame's `allow` |

**Not checked:**

- The relay on real session networks, its firewall, and that one session cannot reach another through it.
  This container could not create Docker networks.
- The port on a tailnet address, on macOS and WSL2, and a browser on another computer.
- UDP in Firefox. Safari at all; there is a bug report about relay addresses with `?transport=tcp` in its
  preview version.
- Behaviour on a connection that loses packets.

The first item must be the first thing that is tested if this is built.

## If it is built

Files: `compose-generator.ts` (the mark), a new `preview-relay.ts` (container, networks, list), the Go program
and its image under `docker/`, the firewall helper in `docker/egress-sidecar`, `session-network-release.ts` and
`session-container.ts` (attach and detach), `preview-proxy.ts` (script), `startup-janitor.ts` and the stop
scripts (removal), `SECURITY-MODEL.md`, `/shipit-docs/compose.md`, and the wiki pages on previews and installing.

Tests that must exist:

- A's password reaches A's marked server, and not A's other services, B's marked server, the host, the
  internet or ShipIt.
- From inside the relay's container, past the relay's own check: the marked servers are reachable, and
  nothing else. The API guard refuses the relay's addresses with the firewall off.
- A marked service's address that Docker gives to another container, and a session network's range that it
  gives to another session, are not reachable after the change.
- An unmarked session container cannot reach the relay on any port or address, except in the moment
  described in part 2. A marked one reaches only the
  media sockets of its own session.
- ShipIt's own address on a session network is refused, also when Docker gave it to a marked service before.
- Many connections without a password do not stop the relay from serving a session.
- Another website gets no password, by a cross-origin request or under a name of its own.
- A restarted service, a restarted stack, a replaced network and a restarted ShipIt get a working relay
  again; nothing is left over after a stop.
- Without a mark: no container, no port, no script.
- LiveKit over UDP and over TCP between Docker networks.
