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
  session's own Docker network**, one per session. That network is the main boundary: it has no way
  out (req 3, 4).
- The browser reaches it through **the port ShipIt already listens on**. ShipIt recognises a relay
  connection by its first byte, checks the session's password, and passes the connection on. There
  is no new port.
- The script that ShipIt already puts into preview pages tells the browser about the relay. The app
  and the media server do not know about it (req 2).
- **One existing gap must be closed first**, because the relay would inherit it: ShipIt does not check
  the caller of a preview *WebSocket*. See [A gap to close first](#a-gap-to-close-first).

A throwaway version ran a stock LiveKit server and the stock LiveKit client with video and data
channel, in Chromium and in Firefox, but outside Docker. See [What was checked](#what-was-checked).

## The three parts

```
browser ──TURN over TCP──▶ ShipIt's web port ──▶ relay ──UDP──▶ media server
        (same port as      checks the password,   └── in the session's network ──┘
         the page)         picks the session
```

### 1. The entry, in the orchestrator

ShipIt's HTTP server stays the listener. The entry stands in front of its `connection` handler, as the
preview proxy already does with `upgrade`, and looks at the first byte of each connection. A relay message
starts with a byte from 0 to 3, which never starts an HTTP request. Every other connection goes unread to
the original handler, so the HTTP deadlines stay. A connection that sends no byte is closed after the same
deadline. At shutdown the entry closes its own connections; otherwise the HTTP server waits for them.

A relay connection then runs like this:

1. The browser's first message has no user name. The entry answers with a random challenge.
2. The second message names the user, which is the session id, repeats the challenge, and is signed with
   the session's password. The entry checks both. On a failure it answers 401 and closes.
3. It makes sure that the session's relay runs, and starts it when it does not.
4. It gets the relay's own challenge, signs the browser's second message for it, and sends it. From
   here it only copies bytes in both directions.

Before the password is checked, a connection gets at most these two messages, 2 KB each, and 10 seconds.

The entry refuses a caller that is a session container or the orchestrator itself, with the same
lookup as the API guard (`api-container-guard.ts`). The guard is an HTTP hook and does not see these
connections, and docs/319-api-reach-through-host req 1 holds for every path.

Step 4 is there because a relay accepts only a challenge that it issued itself, and the session is
not known before the second message. Chromium gives up when a relay rejects the challenge at that
point (seen in the test). After it, both sides follow the standard: the relay reports an outdated
challenge once and the browser continues with the new one.

### 2. The relay, one per session

coturn, the common open-source TURN server, in a container that ShipIt creates:

- **Network:** `shipit-session-<id>` and no other. An isolated session network has `internal: true`, no
  IPv6, and gives the host no address (`generateComposeOverride` in `compose-generator.ts`). Before each
  start ShipIt inspects the real network for these properties, and starts no relay without them.
  `isNetworkIsolated` is not enough: it reads the policy and not the network.
- **Labels, set at creation:**
  - `shipit-parent-session`, so that the API guard knows the relay as a session container. The guard
    trusts an address it does not know as the user's browser.
  - `shipit-stack`, so that the clean-up and the stop scripts of this installation find it.
  - one with the reserved prefix `shipit-egress-`. Without it, the agent of a session with Docker access
    could restart the relay through ShipIt's Docker proxy, which adds a network with internet access
    (`containerBelongsToSession` in `docker-proxy-auth.ts`, `docker-proxy-egress.ts`).
- **The guard knows the relay before it runs.** ShipIt first registers the network's address range with
  the guard and starts no relay when that fails: without the range, the guard lets an unknown address
  through when Docker does not answer in time. The start itself is announced with
  `beginContainerTopologyChange`, as for a Compose service.
- **Hardening:** no capabilities, no new privileges, not root, read-only, no mounts, memory and
  process limits, and a DNS server that does not exist (an internal Docker network still forwards
  DNS).
- **coturn's settings:** TCP towards ShipIt, UDP only towards the peers (`no-tcp-relay`), one user, no
  admin interface, and the orchestrator's address on this network as a denied peer.
- **Lifetime:** started by the first valid connection. ShipIt removes it when the session's stack stops
  (before `releaseSessionNetwork`, which keeps a network that another container uses), when the session's
  network is replaced (`resetSessionNetwork` only detaches containers), and at ShipIt's start. Before
  each use the entry checks that the relay runs on the current network; if not, it starts a new one. Start
  and removal take the session's stack queue.

### 3. The script in the preview page

`injectPreviewBootstrap` (`preview-proxy.ts`) already adds scripts to each preview page. One more
wraps `RTCPeerConnection`, the browser function that WebRTC libraries use, and adds the relay to the
list of helpers that the app passes. It also covers `setConfiguration`.

- **Address:** the page's own host and port: `turn:` on an http page, `turns:` (the same over TLS) on an
  https page. So it is right for localhost, for the tailnet and for a chosen port, without a setting.
  Chromium uses a relay only on ports 53, 80, 443 and 1024 or higher.
- **Second address:** when the installation has a Tailscale forwarder, its host is added
  (`readTailnetPreviewHost` in `services/misc.ts`). This is what makes a page opened through
  Cloudflare work. The browser tries both and ignores the one that fails.
- **Password:** derived from a secret of the installation and the session id, so a page that is open
  while ShipIt restarts can connect again. It is an attribute of the script tag, as in the embed
  resolver, so that the script's hash for a content security policy stays constant.
- **Not for other websites.** Two checks, and both are needed:
  - The name after `<session>--<port>.` must be one that ShipIt answers to (`isTrustedRequestHost` in
    `api-origin-guard.ts`). The preview proxy itself accepts any name, so a website could point a name of
    its own at ShipIt and read the page as its own.
  - A request with an `Origin` header gets the page without the password, and the page is marked
    `Vary: Origin` so that a cache does not mix the two. Some development servers let every website read
    their pages, and a browser sends the header with every such request.

## A gap to close first

ShipIt's API guard refuses an HTTP request from one session's container to another session's preview. A
**WebSocket** to that preview is passed on: `registerPreviewProxy` takes upgrades before the guard's hook.
On 2026-12-22 the two real modules, with a stand-in for the container manager, answered 403 to the HTTP
request and opened the WebSocket. The caller must know the other session's id.

This exists today for every session container. A relay that is taken over would have it too, because the
orchestrator is on every session network. The upgrade path needs the same check as HTTP. It is a defect
of its own and should be fixed whether or not this feature is built.

## What each boundary must stop

| Boundary | What it must stop | What stops it |
|---|---|---|
| Other sessions | Session A's credentials, page or relay reaching B's services | A's relay is only on A's network, and B's relay does not know A's password. For a relay that is taken over: the guard, once the gap above is closed |
| The machine | A viewer reaching the host or its services through the relay | The network gives the host no address and has no way out. Checked for this network type in docs/319-api-reach-through-host ("Verified facts") |
| Tailnet, private networks, the internet | The relay used as a door into them | The same: no way out |
| ShipIt itself | Reaching the orchestrator, which has an address on every session network | The relay sends UDP only, and coturn refuses that address. For a relay that is taken over: the guard, through the label |
| A website in the user's browser | A foreign page using the relay on localhost or the tailnet | The password, which it can read neither from another origin nor under a name of its own. The session id alone is not enough |
| Another session's container | Calling the entry with a stolen password | The entry refuses session containers |
| A stranger before the password | Getting further than the two messages | The limits in part 1 |

**What it does not stop:**

- **More reach than the preview gives.** Today a preview page reaches, over HTTP and WebSocket, the ports
  that services declare and every port of the agent's container. With the password it can also send UDP to
  **every** container and port on its session's network, for example a database's UDP port. coturn can
  limit addresses but not ports, and ShipIt does not know which container is the media server. A page is
  untrusted code, so this is new access for it, but only inside its own session, where the same project's
  containers have it already.
- **A leaked password stays valid** for the life of the session. A password with an expiry would limit
  that, and running video would go on. The price is that a page that has been open for longer than the
  expiry cannot connect again after an interruption until it is loaded anew. The design takes the longer
  life, because the password opens only its own session's network.
- **A fault in the entry.** It runs in the process that has access to Docker and to every session. That
  is the price of having no new port; the next section compares it.

## Options compared

The goal is req 3 and 4. The measure is what is open when nothing fails, and what an attacker gets when
one part fails.

| Option | When nothing fails | A fault in the part a stranger reaches | A fault in the relay |
|---|---|---|---|
| **A. A relay per session, entry on the web port** | Meets req 3 and 4 | The orchestrator: everything. The part reads two short messages | One session's network |
| **B. A relay per session, one orchestrator port each** | Meets req 3 and 4 | The relay software, so one session's network. The orchestrator only copies bytes | One session's network |
| **C. One shared relay with its own rules per session**, attached to every session network | Meets req 3 and 4, by one check in our own code | All sessions' networks | All sessions' networks |
| **D. The whole relay inside the orchestrator** | As C | The orchestrator: everything, and the part is the full media protocol | The same |
| **E. One shared coturn** | **Fails req 3:** any session's password opens all sessions | All sessions' networks | All sessions' networks |
| **F. Publish the media server's port on the host** | Only the media server is reachable. **No password of ShipIt's:** everyone who reaches the port talks to the service | One service of one session. It also has the way out that published ports need | No relay |

**Recommendation: A**, because the large and complex part, the relay software, is locked into one session,
and nothing has to be opened on the installation. C and D also need no new port, but there the relay
software, or our own rules around it, stand between all sessions. **A's weak point is the entry:** a fault
there is worse than a fault in C's relay. What speaks for taking that risk is its size (two short messages,
length checks and one signature), a language without memory faults, and that the same process already reads
HTTP from the same callers. **B avoids that risk**, and costs a range of ports that every installation must
publish and that Tailscale and SSH users must forward one by one. The choice between A and B is an open
question for the user.

- **C** can be built: pion, the Go TURN library, gives the user name to the code that opens the relay
  address (`AllocateListenerConfig.UserID`), but not to its permission check.
- **E, read in coturn's source** (`good_peer_addr` in `src/server/ns_turn_server.c`, 2026-12-21): the
  allow and deny rules take the realm and the address, and no user. A realm per session does not help:
  coturn picks it from an `ORIGIN` field that Chromium's relay code does not send, and the usual shared
  secret (`static-auth-secret`) counts for all realms.
- **F** fits a media server that asks for its own sign-in, and media connections do have a secret of
  their own. But ShipIt would publish whatever the Compose file declares. LiveKit has no setting for an
  outside port that differs from the inside one, so each session needs its own media ports in the
  project's settings (req 2).
- **A hosted relay** (for example Cloudflare Realtime TURN) sits on the internet and has no route to a
  session network.

## Who can reach it, and what a stranger can do

The entry can be reached exactly where ShipIt's web port can, over TCP.

| Installation | Who reaches the entry | What they can do without the password |
|---|---|---|
| Local, default | Programs and web pages on this machine | Get a 401. A web page can tell from it that ShipIt runs here |
| Local with the tailnet binding, or VPS with Tailscale | The devices on the tailnet | The same. They can already open ShipIt itself |
| VPS with Cloudflare only | Nobody outside: the tunnel passes on web requests only | Nothing |
| `SHIPIT_BIND_ADDR` on a LAN or public address | Everyone who can open ShipIt there | The same. They already have the whole ShipIt |

What a flood of such connections costs the orchestrator was not measured.

## Where it works

Two conditions hold for every row. The media server is a Compose service, and the host can isolate
sessions: a host that cannot run ShipIt's firewall (rootless Docker, some locked-down kernels) gets no
relay. "Tested" means tested with stand-ins, see [What was checked](#what-was-checked); no real
installation was tested.

| ShipIt opened through | Receives video, data channel | Sends camera and microphone |
|---|---|---|
| `localhost` | yes (tested) | yes, once the pane permits it (nikzlabs/shipit#3480) |
| SSH tunnel to the web port | expected | expected, once the pane permits it |
| Tailscale, default address (`http`) | expected | **no**: browsers offer them only on https or localhost |
| Tailscale with an own https domain | expected if the TLS server in front passes on plain TCP (tested with such a server); no if it is an HTTP proxy | the same, once the pane permits it |
| Cloudflare, device on the installation's tailnet | expected, over the tailnet (the browser rules were tested) | expected, once the pane permits it |
| Cloudflare, device not on the tailnet | **no** | **no** |

**https (nikzlabs/shipit#3479) is not needed** for receiving video and for data channels. It is needed
to *send* camera or microphone from the default Tailscale address. If #3479 is built, its TLS server
should end TLS and pass on the bytes, and not act as an HTTP proxy. That is a constraint on #3479.

**Cloudflare Tunnel (req 5).** Its documentation says: "Non-HTTP services require installing
`cloudflared` on the client". UDP is not in the list of services for a public host name. TCP or UDP
through Cloudflare's edge needs Spectrum, for a private origin as a paid add-on of the Enterprise plan.

**A page over Cloudflare with the relay on the tailnet.** An https page may use a relay at a private
address in Chromium 160 and Firefox 162 today, without a question to the user. Chromium has a stricter
rule in its code that is still off by default (`LocalNetworkAccessChecksWebRTC`): a page from the
internet then needs the user's permission to reach a private address, and Tailscale's range counts as
one. With the rule switched on, the test needed that permission **and**
`allow="local-network-access"` on the preview frame. So the frame permissions of #3480 should include
it. Pages opened on localhost or the tailnet are not affected.

## What the project changes

Nothing for the relay. One production setting can still be wrong in a session: a media server that
looks up its **public** address. LiveKit with `use_external_ip: true` did not start without outside
access in the test, and the relay cannot reach an address outside the session network anyway. The
project turns that off in the environment of its Compose service, without a second settings file:

```yaml
    environment:
      LIVEKIT_RTC_USE_EXTERNAL_IP: "false"
```

This goes into `/shipit-docs/compose.md`. A client that is not a web page gets no relay.

## Would anyone notice if it were removed?

| Element | Without it | Kept |
|---|---|---|
| Entry on the web port | No connection, or a range of ports on every installation (option B) | yes |
| Relay per session | One fault opens all sessions (option C) | yes |
| Script in the page | Each project wires the relay itself, with an address that depends on how the page was opened | yes |
| Second address (tailnet) | Cloudflare never works | only if the user wants Cloudflare with the tailnet |
| Start on the first connection | Every session pays about 20 MB for a relay, most of them for nothing | yes |
| Refusing session containers | The password still protects; docs/319-api-reach-through-host req 1 would have an exception | yes, it is one lookup |
| Denying the orchestrator's address | Nothing today: it is not known to listen on UDP there | yes, it is one setting |
| The two checks before the password goes into a page | A website that knows the preview's address could use the relay | yes |
| UDP between browser and ShipIt | Short stops on a bad connection | no, see the open question |
| Short-lived credentials | A leaked password works for the life of the session | no, see "What it does not stop" |
| Environment variables with address and credentials | Only a client that is not a web page would miss them | no |
| A switch to turn it on, or a declaration in the Compose file | Nothing: without WebRTC nothing starts | no |
| A bandwidth limit | A large transfer loads the orchestrator, as a large download through the preview does today | no |

## What was checked

A throwaway build on 2026-12-22, in one container without Docker: a small Node server with the entry,
the script and a plain preview proxy, coturn 4.6.1, LiveKit 1.14.0 with an ordinary settings file, and
the LiveKit web client. In the media tests every direct way was closed (in Chromium by turning UDP off,
in Firefox by allowing only relays, and by turning LiveKit's own TCP port off), so only the relay was
left.

| Check | Result |
|---|---|
| Chromium 160, one page sends and one receives, without the relay | No connection |
| The same with the relay | Video and data channel run, over the web port |
| Firefox 162, without and with the relay | The same two results |
| Wrong password, unknown user | 401 |
| Relay address `<session>--<port>.localhost` | Both browsers resolve it |
| The relay takes 4 seconds to start (Chromium) | Connects |
| Chromium, `turns:` through a TLS server that passes on the bytes | Gets a relay address |
| Chromium: public https page, private relay address | Works by default. With the stricter rule on: only with permission and the frame's `allow` |
| Firefox: the same | Works, also with its local-network settings on |
| Sorting connections by the first byte, in front of ShipIt's Fastify version | Normal, split, repeated and broken HTTP requests, upgrades and the header deadline behave as before; shutdown closes a silent connection |
| Load of the entry, two 720p connections | About 2 % of one core; a plain copy of 500 Mbit/s took 8 % |

The media tests took relay connections from the HTTP server's error event, where Node expects the
connection to be closed. The sorting by first byte, which the design uses instead, was tested on its own.
The password checks for other websites, the labels and the removal of the relay were not built.

**Not checked:**

- The relay inside a real session network, and that a session cannot reach another through it. This
  container could not create Docker networks. The request reports a relay on the session network with
  LiveKit as a Compose service, so that half has been seen to work.
- A browser on another computer, and the tailnet itself. Private addresses stood in for it.
- Safari. There is a bug report about relay addresses with `?transport=tcp` in Safari's preview version.
- Behaviour on a connection that loses packets.

The first item must be the first thing that is tested if this is built.

## If it is built

Files: `app-assembly.ts` (the handler), a new `preview-relay.ts` (entry and relay container),
`preview-proxy.ts` (script, and the gap above), `service-manager.ts` (removal with the stack),
`startup-janitor.ts` (removal at start), the relay's image, `SECURITY-MODEL.md`,
`/shipit-docs/compose.md` and the wiki pages on previews and installing (req 5).

Tests that must exist:

- A user of session A never reaches B's relay, and the relay reaches neither the host nor the internet.
- The entry refuses session containers; the API guard refuses the relay's address, for HTTP and WebSocket.
- The Docker proxy refuses to manage the relay.
- The entry with split, malformed, repeated and unsigned messages, and with a challenge it did not issue.
- HTTP requests, broken requests, deadlines and shutdown behave as before.
- Another website gets no password, by a cross-origin request or under a name of its own.
- The relay's very first request to ShipIt is refused, also when Docker does not answer.
- A restarted stack and a replaced network get a working relay again, and no relay is left over after a
  stop, a restart of ShipIt, or its removal.
- A real media connection between Docker networks.
