---
issue: nikzlabs/shipit#3478
title: Live video and data channels in previews — design
description: One relay process with one port of its own passes media to the media servers of the sessions that ask for it; what separates the sessions, what each boundary must stop, and the other shapes compared.
---

# Live video and data channels in previews — design

Implements [requirements.md](requirements.md), cited as (req N). What is built and how it was tested is under
[Key files](#key-files) and [What was checked](#what-was-checked).

## Summary

- A project marks its media server in the Compose file. Without a mark, nothing in this design runs
  (req 8).
- ShipIt then runs **one relay** for the installation, in a container of its own, with **one new port**
  for UDP and TCP (req 6, 10). A relay (a TURN server) is a standard helper that passes WebRTC media on.
- Each session has its own password. It opens only the **marked media servers of that session**, and
  nothing else (req 3, 4).
- The script that ShipIt already puts into preview pages tells the browser about the relay. The app's code
  and the media server's settings do not name it (req 2).
- The relay's container has no access to Docker or to ShipIt's data, and a firewall that lets it send UDP
  to the marked media servers only.

A stock LiveKit server and its web client run through it in Chrome, over UDP and over TCP, in CI.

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

A small Go program on top of **pion**, the TURN library that LiveKit itself uses
(`docker/egress-sidecar/preview-relay`). It is in ShipIt's firewall image, beside the other Go program there,
so an installation builds and updates no further image. Beside the library, it does this:

- **It knows the sessions:** a list of session id, password, the relay's address on the session's network, and
  the addresses of the marked services. ShipIt writes the list to the program's standard input, whole, on each
  change, and the program answers when it is in force. So no password is in a file, in the container's settings
  or in a log. The program listens only after the first list, and ends when ShipIt's end of that connection
  closes.
- **It checks each permission and each packet.** What a session sends goes only to an address on that session's
  list, and only such an address may send back. A browser must ask for a permission first, and one for another
  address is refused before the library stores it.
- **It ties each media socket to the session's network interface.** The kernel then keeps the packet on
  that network even if the list is wrong.
- **It limits callers without a password:** a TCP connection that holds no relay address is closed after 10
  seconds, and at most 256 of them are open. Above that the oldest one goes. So idle connections do not keep a
  session's browser out; a stranger who opens new ones fast enough could. A session can hold 500 relay addresses with 100 channels each; a page with LiveKit uses a few.

ShipIt creates the container (`preview-relay.ts`), from the image that had the sidecar's name when ShipIt
started, so a session with Docker access cannot slip in another one under that name. Without that image, live
video waits for the next start of ShipIt:

- **Networks:** one network of its own, for the published port, and the network of each running session
  that has a marked service. A session network is joined only after ShipIt has inspected it: `internal: true`,
  no address for the host, no IPv6, and ShipIt itself is on it.
- **Firewall, in both directions** (`relay-firewall.sh`). Each rule names the network interface.
  - Published network: only the relay's port comes in, and only answers go out.
  - Session networks: first a rule that drops ShipIt's own address there; then only UDP from and to the
    marked addresses, on the relay's side between ports 49152 and 65535. The relay's own port is below that.

  Everything else is dropped. So the relay can open no TCP connection, ShipIt included. A marked service can
  send UDP to the media sockets, which it must; the relay passes that on to the browser of the same session
  without reading it. No other session container reaches the relay, except for the moment described below. A
  short-lived helper installs the rules, as for session containers (docs/319-api-reach-through-host), and
  replaces all of them in one step. The relay has no right to change them.
- **The order of each change.** Everything is closed before the first session network is joined. The rules come
  before the relay listens. Later, the list comes before the rules, so what is no longer allowed is cut at
  once. And a network is left, its rules included, before another one is joined, because Docker gives the
  next network the same interface name and possibly the same address range.
- **The API guard refuses the relay's addresses** as those of an untrusted container
  (`registerUntrustedContainerNetwork`). ShipIt can read an address only after Docker has given it; until then the
  firewall is closed there in both directions. The refusal ends when Docker confirms that the relay no longer has
  the address. Without that, the guard would take
  an address it does not know for the user's browser, and the firewall would be the only wall in front of ShipIt.
- **The address of a marked service** is that of its network namespace holder, as an isolated session starts each
  service on one (docs/263-compose-service-egress). ShipIt opens it only while the marked service itself runs on
  the holder, because a holder stays, address included, when its service stops. A service without a holder, for
  example one with several replicas, has its own addresses.
- **When a marked service stops or moves,** its address leaves the list and the firewall, and the session's
  connections are closed. One that restarts at once on the same holder keeps its address and can keep its
  connections: it is the same service. Docker can give a lost address to another container before that. For that moment, a page
  of the same session and that other container of the session could exchange UDP through the relay. Neither
  ShipIt nor another session can get into this position. ShipIt joins a session network before the relay does
  and removes the relay when it starts itself, so the rule for its own address is always right.
- **Code that removes a session network** first takes the relay off it (`withoutPreviewRelay` in
  `preview-relay-hooks.ts`); otherwise the network would stay, with a piece of Docker's address pool. A relay
  that has not left after 12 seconds is ended. If Docker does not remove it even then, its process is over all the
  same, and the network can stay until the next start of ShipIt.
- **Hardening:** no capabilities, no new privileges, not root, read-only, no mounts, no Docker socket, no
  `shipit-parent-session` label (so an agent with Docker access cannot manage it), the installation's
  `shipit-stack` label, no packet forwarding between its networks, and memory and process limits. Docker never
  restarts it: a restart would come up without the firewall.
- **Lifetime:** it runs while a session with a marked service runs. The port is closed otherwise. Docker's events
  tell ShipIt about changes; one check every five minutes covers a lost event. After a failure the relay is
  ended and removed, and built again with a growing pause. ShipIt tries the removal until Docker confirms it.

On a host that cannot run ShipIt's firewall there is no relay, and the media service's log says so.

### 3. The port (req 5, 10)

One number, for UDP and TCP: 4125 (4126 in the developer install), or `SHIPIT_PREVIEW_RELAY_PORT` (1024 to
49151). ShipIt publishes it on the
addresses where its own port is published, IPv4 only. It reads those from its own container, and on a VPS it adds the
tailnet address that the Tailscale forwarder records (`/opt/shipit/.tailnet-preview-host`). So no setup
script and no forwarder is needed for it. When an address changes, ShipIt creates the container again.
When the number is taken, the media service's log says so, the preview works without the relay, and ShipIt
tries again.

### 4. The script in the preview page (req 8)

`injectPreviewBootstrap` (`preview-proxy.ts`) already adds scripts to each preview page. In a session with a
marked service, one more wraps `RTCPeerConnection`, the browser function that WebRTC libraries use, and adds
the relay to the helpers that the app passes. It also covers `setConfiguration`.

- **Addresses:** the page's own host name with the relay's port, once for UDP and once for TCP. The browser
  tries both and prefers UDP. When the installation has a Tailscale forwarder, its host name is added too
  (`readTailnetPreviewHost` in `services/misc.ts`); that is what makes a page opened through Cloudflare work.
- **Password:** one per session, derived from a random key of the installation (in ShipIt's credentials
  directory). So a page that is open while ShipIt restarts can connect again without a reload. It is an attribute of the script tag, as in the embed resolver, so
  that the script's hash for a content security policy stays constant.
- **Not for other websites.** Two checks, and both are needed:
  - The name after `<session>--<port>.` must be one that ShipIt answers to (`isTrustedRequestHost` in
    `api-origin-guard.ts`), and it must be `localhost` or have a dot: a registered name like
    `<session>--<port>.com` leaves one word. The preview proxy itself accepts any name, so a website could point a
    name of its own at ShipIt and read the page as its own.
  - A request with an `Origin` header gets the page without the password, and the page is marked
    `Vary: Origin` so that a cache does not mix the two; the one with the password is not cached at all. Some development servers let every website read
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
- **A forged sender address.** Over UDP, someone who knows the address and port of a running connection can send
  a packet into it under that address, as with every TURN relay. WebRTC's own encryption discards it.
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

On a public address, UDP adds one thing: the relay's answer can be sent to a forged address. The answer to a
request without a password was 68 bytes for a request of 20, measured for each request type of the protocol: twice
the traffic with the headers. That is too little to be useful for an attack, so there is no limit for it.

## Where it works (req 5)

The host must be able to run ShipIt's firewall; rootless Docker and some locked-down kernels cannot. "Expected"
means that it was not tested; see [What was checked](#what-was-checked).

| ShipIt opened through | Receives video, data channel | Sends camera and microphone |
|---|---|---|
| `localhost` | yes. The browser chooses: Chrome in CI took UDP, an older Chromium only TCP | yes, once the pane permits it (nikzlabs/shipit#3480) |
| Tailscale over `http`: the `sslip.io` address or the MagicDNS name | video: yes, checked at the MagicDNS name; the preview's own address is the same for both. Data channel: expected | **no**: browsers offer them only on https or localhost |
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
the test needed that permission **and** `allow="local-network-access"` on the preview frame. The frame does not
have it (`ALWAYS_ALLOWED` in `src/client/utils/preview-permissions.ts`): it would let a preview reach the user's
local network, and nothing needs it while the rule is off. If Chromium switches the rule on, the user decides
whether marked previews get it. Pages opened on localhost or the tailnet are not affected.

## What the project changes

- The mark on the media server (part 1).
- Where the media server looks up its **public** address, that must be off in a session. LiveKit with
  `use_external_ip: true` did not start without outside access in the test, and the relay does not send to an
  outside address anyway. One variable does it, without a second settings file:

```yaml
    environment:
      LIVEKIT_RTC_USE_EXTERNAL_IP: "false"
```

Both are in `/shipit-docs/compose.md`. A direct connection between two browsers without a media server gets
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
| TCP | No connection through SSH, where UDP is blocked, or on localhost in some versions of Chromium | yes |
| Stopping the relay when no session needs it | An open port for nothing | yes |
| A relay per session | See option B | no |
| Passwords that expire | A leaked password works for the life of the session | no |
| Address and password as environment variables | Only a client that is not a web page would miss them | no |
| A bandwidth limit | One session can slow down another's video | no, until someone sees it |

## What was checked

**In CI, on real Docker networks** (job "Egress Sidecar Image", on each change to these files):

| Test | What it shows |
|---|---|
| `preview-relay/docker_test.go` | A session's password reaches its own marked server, and not its other services, the other session, ShipIt, the host or the internet. The firewall holds alone (from inside the relay's container), and so does the socket's tie between sessions (with a wrong list and no firewall). The program's own check is tested alone in `relay_test.go`. Session containers cannot reach the relay. An address, a range or ShipIt's own address that changes hands is not reachable. 1000 idle connections do not stop the service |
| `preview-relay.docker.test.ts` | The life cycle: nothing without a mark; two sessions; a server that moves; a server on a namespace holder, which stops and gets a new holder; a network that is replaced; a relay that dies; a ShipIt that restarts; a port that is taken; nothing left at the end |
| `preview-relay.livekit.docker.test.ts` | LiveKit 1.14.0, started by ShipIt's own code on a namespace holder with Compose, and its web client in Chrome, through the real preview proxy: video and data over UDP, on localhost, and over TCP where the browser may not use UDP. Without the mark there is no connection. The test closes the service's outgoing network, because that can also give a direct connection, for example to a browser on the Docker machine itself |

**By hand on 2026-12-22,** with throwaway builds outside Docker:

| Check | Result |
|---|---|
| Firefox 162 over TCP, with and without the relay | With: video and data. Without: no connection |
| Host name `<session>--<port>.localhost` | Chromium 160 and Firefox 162 resolve it |
| Public https page, private relay address | Works in both. With Chromium's stricter rule on: only with permission and the frame's `allow` |
| Tying a socket to an interface without special rights | Works on kernel 6.8; the kernel must be 5.7 or later |
| Memory of the relay | About 12 MB |

**A whole installation,** by hand on 2026-12-22, on a Linux CI machine: the local install built from this branch,
with the namespace holders of docs/263-compose-service-egress, a session with a LiveKit service in its Compose
file, and Chrome on `localhost` with no direct way to the service. Video and data ran through the relay: at first,
after a stop and a start of the service, on a new holder, and after a restart of ShipIt. The relay and its port
were gone while the marked service was stopped, and when the mark was removed. The session worker was built
without its browsers and Android tools.

**On a tailnet,** by the user on 2026-12-23, after the merge: a LiveKit preview, opened from another device, played
video. ShipIt was open at its MagicDNS name; the preview itself has the `sslip.io` address then too
(docs/216-tailnet-magicdns-preview-host). Not recorded: how the connection ran (UDP, TCP, through the relay or not).

**Not checked:**

- Cloudflare, macOS and WSL2.
- UDP in Firefox. Safari at all; there is a bug report about relay addresses with `?transport=tcp` in its
  preview version.
- Behaviour on a connection that loses packets.

## Key files

| File | Holds |
|---|---|
| `docker/egress-sidecar/preview-relay/` | The relay program: `sessions.go` (list, packet check, sockets), `clients.go` (callers without a password) |
| `docker/egress-sidecar/relay-firewall.sh` | The rules |
| `src/server/orchestrator/preview-relay.ts` | The container, its networks, the order of changes |
| `src/server/orchestrator/preview-relay-hooks.ts` | What other code tells the relay: a held network, a changed mark |
| `src/server/orchestrator/preview-relay-credentials.ts` | The passwords |
| `src/server/shared/preview-webrtc/bootstrap.ts` | The script in the page |
| `src/server/orchestrator/preview-proxy.ts` | Which page gets it (`mayCarryRelayPassword`) |
| `src/server/orchestrator/compose-generator.ts` | The mark |
