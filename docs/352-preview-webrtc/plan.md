---
issue: nikzlabs/shipit#3478
title: Live video and data channels in previews — design
description: Media reaches a session through ShipIt's existing web port and a relay that runs inside that session's own network; compared with a shared relay and published ports on the isolation gaps they leave.
---

# Live video and data channels in previews — design

Implements [requirements.md](requirements.md), cited as (req N). **Nothing here is built.** The
design assumes the recommended answer to each open question there.

## Summary

- A **relay** (a TURN server: a standard helper that passes WebRTC media on) runs **inside the
  session's own Docker network**, one per session. That network is the boundary: the relay has no
  route to anything else (req 3, 4).
- The browser reaches it through **the port ShipIt already listens on**. ShipIt recognises a relay
  connection by its first bytes, checks the session's password, and passes the connection on. There
  is no new port.
- The script that ShipIt already puts into preview pages tells the browser about the relay. The app
  and the media server do not know about it (req 2).

A throwaway version of this ran a stock LiveKit server and the stock LiveKit client with video and
data channel, in Chromium and in Firefox. See [What was checked](#what-was-checked).

## The three parts

```
browser ──TURN over TCP──▶ ShipIt's web port ──▶ relay ──UDP──▶ media server
        (same port as      checks the password,   └── in the session's network ──┘
         the page)         picks the session
```

### 1. The entry, in the orchestrator

A relay connection starts with a zero byte and can never be valid HTTP. Node's HTTP server already
reports such a connection through its `clientError` event, with the bytes it read and a socket that
is still open; today ShipIt answers it with `400 Bad Request`. The entry is a `clientErrorHandler` on
the main server (`app-assembly.ts`), so normal requests take no extra step.

1. The browser's first message has no user name. The entry answers with a challenge.
2. The second message names the user, which is the session id, and is signed with the session's
   password. The entry checks the signature. On a failure it answers 401 and closes.
3. It makes sure that the session's relay runs, and starts it when it does not.
4. It gets the relay's own challenge, signs the browser's second message for it, and sends it. From
   here it only copies bytes in both directions.

The entry refuses a caller that is a session container or the orchestrator itself, with the same
lookup as the API guard (`api-container-guard.ts`). The guard is an HTTP hook and does not see these
connections, and docs/319-api-reach-through-host req 1 holds for every path. A connection that has
not passed step 2 within 10 seconds is closed.

Step 4 is there because a relay accepts only a challenge that it issued itself, and the session is
not known before the second message. Chromium gives up when a relay rejects the challenge at that
point (seen in the test). After it, both sides follow the standard: the relay reports an outdated
challenge once and the browser continues with the new one.

### 2. The relay, one per session

coturn, the common open-source TURN server, in a container that ShipIt creates:

- **Network:** `shipit-session-<id>` and no other. When ShipIt can isolate sessions, this network has
  `internal: true` and gives the host no address (`compose-generator.ts`, `NO_HOST_ADDRESS_OPTION`).
  On a host where it cannot (`isNetworkIsolated` is false), ShipIt starts no relay.
- **Label `shipit-parent-session`**, set at creation. The API guard trusts an address it does not
  know as the user's browser, so without this label a relay that is taken over could call ShipIt's
  API as the user.
- **Hardening:** no capabilities, no new privileges, not root, read-only, no mounts, memory and
  process limits, and a DNS server that does not exist (an internal Docker network still forwards
  DNS).
- **coturn's settings:** TCP listener only, UDP towards the media server only (`no-tcp-relay`), one
  user, no admin interface, and the orchestrator's address on this network as a denied peer.
- **Lifetime:** started by the first valid connection. Removed before the session's network is
  released, because `releaseSessionNetwork` keeps a network that another container uses, and at
  ShipIt's start. Start and removal take the session's stack queue.

### 3. The script in the preview page

`injectPreviewBootstrap` (`preview-proxy.ts`) already adds scripts to each preview page. One more
wraps `RTCPeerConnection`, the browser function that every WebRTC library uses, and adds the relay to
the list of helpers that the app passes. It also covers `setConfiguration`.

- **Address:** the page's own host and port: `turn:` on an http page, `turns:` (the same over TLS) on an
  https page. So it is right for localhost, for the tailnet and for a chosen port, without a setting.
  Chromium uses a relay only on ports 53, 80, 443 and 1024 or higher.
- **Second address:** when the installation has a Tailscale forwarder, its host is added
  (`readTailnetPreviewHost` in `services/misc.ts`). This is what makes a page opened through
  Cloudflare work. The browser tries both and ignores the one that fails.
- **Password:** derived from a secret of the installation and the session id, so a page that is open
  while ShipIt restarts can connect again. It is an attribute of the script tag, as in the embed
  resolver, so that the script's hash for a content security policy stays constant.

## What each boundary must stop

| Boundary | What it must stop | What stops it |
|---|---|---|
| Other sessions | Session A's credentials, page or relay reaching B's services | A's relay has a leg only in A's network. Independently, B's relay does not know A's password |
| The machine | A viewer reaching the host or its services through the relay | The relay's network has no host address and no way out. Checked for this network type in docs/319-api-reach-through-host ("Verified facts") |
| Tailnet and private networks | The relay used as a door into them | The same: no route |
| The internet | The relay used as an open relay | The same: no route |
| ShipIt itself | Reaching the orchestrator, which has an address on every session network | The relay sends UDP only, and coturn refuses the orchestrator's address. For a relay that is taken over: the API guard, through the label |
| A website in the user's browser | A foreign page using the relay on localhost or the tailnet | The password. The session id is not enough |
| Another session's container | Calling the entry with a stolen password | The entry refuses session containers |

**What it does not stop.** Whoever can open the preview can read the password in the page and send UDP
to the session's containers, not only to the media server. Over HTTP and WebSocket that person already
reaches every port of these services today (`resolveTarget` in `preview-proxy.ts`), with no password. The
password stays valid for the life of the session.

**What is new for an attacker.** Before the password check there are about 100 lines in the
orchestrator that read one message of at most 2 KB. After it, coturn. A fault in coturn ends in a
container that has less access than the session's own services.

## Who can reach it, and what a stranger can do

The entry has no address of its own. It can be reached exactly where ShipIt's web port can.

| Installation | Who reaches the entry | A stranger |
|---|---|---|
| Local, default | Programs and web pages on this machine | A web page gets a 401. It could tell from the answer that ShipIt runs here |
| Local with the tailnet binding, or VPS with Tailscale | The devices on the tailnet | They can already open ShipIt, which has no sign-in of its own |
| VPS with Cloudflare only | Nobody: the tunnel passes on web requests only | Nothing |
| `SHIPIT_BIND_ADDR` on a LAN or public address | Everyone who can open ShipIt there | Already has the whole ShipIt; the relay adds nothing |

A flood of connections costs the orchestrator what a flood of HTTP connections costs it today.

## Options compared

The goal is req 3 and 4. The measure is what is left open when one part fails.

| Option | Between sessions | Host, tailnet, private networks | A stranger who reaches the port | Verdict |
|---|---|---|---|---|
| **A. A relay per session behind the web port** | Docker's network | No route | Needs the session's password | **Recommended** |
| **B. One shared coturn** | **Open.** Peer rules are for the whole server or a *realm*, never for a user | Rules in coturn | Any session's password opens all sessions | Does not meet req 3 |
| **C. One shared relay with its own rules per session** | One check in one process that is attached to every session | No route, if it is attached only to internal networks | Needs a password | Meets req 3 until that one process has a fault; then all sessions are open |
| **D. Relay inside the orchestrator** | As C | As C | As C | The process with the Docker socket would also run the media protocol |
| **E. Publish declared ports** | Kept: the port leads to one service | The service itself listens on the host's address | **No password.** Everyone who reaches the port talks to the service directly, whatever it is | Opens services to the tailnet; not the same media server settings |
| **F. A relay per session, each with a host port** | As A | As A | As A | As safe as A, but a port per session must be bound and forwarded everywhere |

- **B, verified in coturn's source** (`good_peer_addr` in `src/server/ns_turn_server.c`, 2026-12-21): the
  allow and deny rules take the realm and the address, and no user. A realm per session does not help:
  coturn picks it from an `ORIGIN` field that Chromium's WebRTC code does not send for a relay, and the
  usual shared secret (`static-auth-secret`) counts for all realms.
- **C** can be built: pion, the Go TURN library, gives the user name to the code that opens the relay
  address (`AllocateListenerConfig.UserID`), but not to its permission check. ShipIt's own code would be
  the only wall between sessions.
- **E:** LiveKit has no setting for an outside port that differs from the inside one, so each session
  would need its own media ports in the project's settings.
- **A hosted relay** (for example Cloudflare Realtime TURN) sits on the internet and has no route to a
  session network.

## Where it works

| ShipIt opened through | Receives video, data channel | Sends camera and microphone |
|---|---|---|
| `localhost` | yes | yes, once the pane permits it (nikzlabs/shipit#3480) |
| Tailscale, default address (`http`) | yes | **no**: browsers offer them only on https or localhost |
| Tailscale with an own https domain | only if the TLS server in front passes on plain TCP | as left |
| Cloudflare, device on the installation's tailnet | yes, over the tailnet | yes, once the pane permits it |
| Cloudflare, device not on the tailnet | **no** | **no** |
| SSH tunnel to the web port | yes | yes, once the pane permits it |
| A reverse proxy of the user's own | only if it passes on plain TCP | as left |

**https (nikzlabs/shipit#3479) is not needed** for receiving video and for data channels. It is needed
to *send* camera or microphone from the default Tailscale address. If #3479 is built, its TLS server
should end TLS and pass on the bytes, and not act as an HTTP proxy, so that `turns:` works through the
same port. That is a constraint on #3479.

**Cloudflare Tunnel.** Its documentation says: "Non-HTTP services require installing `cloudflared` on
the client". UDP is not in the list of services for a public host name. TCP or UDP through Cloudflare's
edge needs Spectrum, for a private origin as an Enterprise add-on.

**A page over Cloudflare with the relay on the tailnet.** This works in Chromium 160 and Firefox 162
today, without a question to the user, and an https page may use the relay without TLS. Chromium has a
stricter rule in its code that is still off by default (`LocalNetworkAccessChecksWebRTC`): a page from
the internet then needs the user's permission to reach a private address, and Tailscale's range counts
as one. With the rule switched on, the test needed that permission **and**
`allow="local-network-access"` on the preview frame. So the frame permissions of #3480 should include
it. Pages opened on localhost or the tailnet are not affected.

## What the project changes

Nothing for the relay. One production setting can still be wrong in a session: a media server that
looks up its **public** address. LiveKit with `use_external_ip: true` did not start without outside
access in the test, and an address outside the session network would be refused by the relay anyway. The
project turns that off in the environment of its Compose service, without a second settings file:

```yaml
    environment:
      LIVEKIT_RTC_USE_EXTERNAL_IP: "false"
```

Other media servers have a similar setting (mediasoup: `announcedAddress`). This goes into
`/shipit-docs/compose.md`.

It does not cover a media server that runs in the agent's container instead of a Compose service, or a
client that is not a web page.

## Would anyone notice if it were removed?

| Element | Without it | Kept |
|---|---|---|
| Entry on the web port | No connection, or a second port on every installation | yes |
| Relay per session | Option C: one fault opens all sessions | yes |
| Script in the page | Each project wires the relay itself, with an address that depends on how the page was opened | yes |
| Second address (tailnet) | Cloudflare never works | yes |
| Start on the first connection | Every session pays about 20 MB for a relay, most of them for nothing | yes |
| Refusing session containers | The password still protects; docs/319 req 1 would have an exception | yes, it is one lookup |
| Denying the orchestrator's address | Nothing today: it listens on no UDP port there | yes, it is one setting |
| UDP between browser and ShipIt | Short stops on a bad connection | no, see the open question |
| Short-lived credentials | Nothing: the password opens only what the preview opens without one | no |
| Environment variables with address and credentials | Only a client that is not a web page would miss them | no |
| A switch to turn it on, or a declaration in the Compose file | Nothing: without WebRTC nothing starts | no |
| A bandwidth limit | A large transfer loads the orchestrator, as a large download through the preview does today | no |

## What was checked

A throwaway build on 2026-12-22, in one container without Docker: a small Node server with the entry,
the script and a plain preview proxy, coturn 4.6.1, LiveKit 1.14.0 with an ordinary settings file, and
the LiveKit web client. UDP was off in the browser and LiveKit's own TCP port was off, so only the relay
was left.

| Check | Result |
|---|---|
| Chromium 160, one page sends and one receives, without the relay | No connection |
| The same with the relay | Video and data channel run, over the web port |
| Firefox 162, without and with the relay | The same two results |
| Wrong password, unknown user | 401 |
| Relay address `<session>--<port>.localhost` | Both browsers resolve it |
| The relay takes 4 seconds to start | Connects |
| Chromium: public https page, private relay address | Works by default. With the stricter rule on: only with permission and the frame's `allow` |
| Firefox: the same | Works, also with its local-network settings on |
| ShipIt's Fastify version hands over the connection | Yes, first bytes complete, socket open |
| Load on the entry, two 720p connections | About 2 % of one core; a plain copy of 500 Mbit/s took 8 % |

**Not checked:**

- The relay inside a real session network, and that a session cannot reach another through it. The
  boundary comes from Docker's network, which this container could not create. The request reports a
  relay in the session network with LiveKit as a Compose service, so that half has been seen to work.
- A browser on another computer, and the tailnet itself. Private addresses stood in for it.
- `turns:` through a TLS server that passes on the bytes.
- Safari. There are bug reports about relay addresses with `?transport=tcp` in Safari's preview version.
- Behaviour on a connection that loses packets.

The first item must be the first thing that is tested if this is built.

## If it is built

Files: `app-assembly.ts` (handler), a new `preview-relay.ts` (entry and relay container),
`preview-proxy.ts` (script), `session-network-release.ts` and `startup-janitor.ts` (removal), the relay's
image, `SECURITY-MODEL.md`, `/shipit-docs/compose.md` and the wiki pages on previews and installing (req 5).

Tests that must exist: a user of session A never reaches B's relay; the entry refuses session containers;
the API guard refuses the relay's address; a normal HTTP request and a broken one behave as before; a
real media connection between two Docker networks.

A session on a secondary host (docs/336-secondary-session-hosts, a design) would get its relay on that
host, and the entry would reach it through the tunnel, as previews do there.
