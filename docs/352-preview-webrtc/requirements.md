---
issue: nikzlabs/shipit#3478
title: Live video and data channels in previews
description: An app that uses WebRTC, for example with a LiveKit server in its Compose file, works in the preview when the browser is on another computer.
---

# Live video and data channels in previews

WebRTC is the browser function for live video, live audio and direct data channels. A page gets its
media over a connection of its own, beside the page's normal web traffic, and that connection
cannot reach a session's services today.

Requirements 1 to 5 come from the feature request nikzlabs/shipit#3478. On 2026-12-22 the user
decided to have the requirements and the security design written first, and to decide after that
whether it is built. The request's proposed mechanism (one relay for the installation, with
short-lived credentials passed as environment variables) is a suggestion and not a requirement. A
relay is a helper server that passes media on; its *peers* are the addresses it sends to.

1. A project's app that uses WebRTC gets its live video and its data channels in the preview, also
   when the browser runs on another computer than ShipIt.
2. The same app and the same media server as in production work in the preview. The project does not
   need a second implementation for development.
3. A session's credentials allow only peers in that session's own service network.
4. They never allow the machine that runs ShipIt, private networks, the tailnet, other sessions, or
   ShipIt itself.
5. Access through Cloudflare Tunnel may stay unsupported. The documentation then says so.

The camera, the microphone and similar permissions of the preview pane are not part of this feature
(nikzlabs/shipit#3480). Https previews on a Tailscale install are not part of it either
(nikzlabs/shipit#3479).

## Open questions

- **Is this built?** The design is in [plan.md](plan.md). Nothing is built.
- **Which ways to open ShipIt must carry live video?**
  - *A (recommended):* the machine itself, the tailnet, and Cloudflare when the user's device is also
    on the installation's tailnet.
  - *B:* A, and also Cloudflare alone. This needs a media port that the whole internet can reach, or a
    paid Cloudflare product.
  - *C:* only the machine itself and the tailnet.
- **Is TCP enough for the first version, or must media also run over UDP?**
  - *TCP only (recommended):* no new port, and nothing to set up. On a connection that loses packets
    the picture stops for a moment where production would skip ahead.
  - *TCP and UDP:* closer to production on a bad connection. Every kind of installation must then also
    open and forward UDP, which none does today.
- **Does ShipIt add the relay to every preview page by itself?**
  - *Yes (recommended):* the app's code and the media server's settings do not name the relay.
    ShipIt's script changes one browser function in the preview page.
  - *No, the project does it:* ShipIt passes the relay's address and credentials as environment
    variables, and each project wires them into its media server or its page.
- **May ShipIt's main process check the relay's password itself?** It is the process with access to
  Docker and to every session.
  - *Yes (recommended):* no new port. A small part there reads two short messages from callers who have
    not shown a password. A security fault in it would open everything ShipIt can reach.
  - *No, one port per session:* the main process only copies bytes. A range of ports must be opened and
    forwarded on every installation, and a stranger who reaches one talks to the relay software directly.
- **Is it enough that the media server is a Compose service?**
  - *Yes (recommended):* the request's own case.
  - *No:* a media server that the agent starts in its own container works too. That container can be on a
    network without the isolation that the design relies on.

## Resolved questions

- 2026-12-22 — Build at once, or design first? The user chose: requirements and the security design
  first, then the decision whether to build.
