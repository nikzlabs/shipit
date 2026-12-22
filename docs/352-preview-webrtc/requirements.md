---
issue: nikzlabs/shipit#3478
title: Live video and data channels in previews
description: An app that uses WebRTC, for example with a LiveKit server in its Compose file, works in the preview when the browser is on another computer.
---

# Live video and data channels in previews

WebRTC is the browser function for live video, live audio and direct data channels. A page gets its
media over a connection of its own, beside the page's normal web traffic, and that connection
cannot reach a session's services today.

Requirements 1 to 4 come from the feature request nikzlabs/shipit#3478, and 5 to 9 from the user's
answers of 2026-12-22 (see "Resolved questions"). On 2026-12-22 the user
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
5. It works when ShipIt is opened on the machine itself, over the tailnet, and through Cloudflare when
   the user's device is also on the installation's tailnet. Cloudflare alone is not supported, and the
   documentation says so.
6. Media can run over UDP and over TCP.
7. The use case today is LiveKit.
8. ShipIt adds the relay to a project's preview pages by itself, but only when the project indicates that
   it needs WebRTC.
9. The media server is a service in the project's Compose file. A media server that the agent starts in
   its own container is not covered.

The camera, the microphone and similar permissions of the preview pane are not part of this feature
(nikzlabs/shipit#3480). Https previews on a Tailscale install are not part of it either
(nikzlabs/shipit#3479).

## Open questions

- **Is this built?** The design is in [plan.md](plan.md). Nothing is built.
- **One new port with a separate process: is that the shape to build?** The user asked: "Can we add a
  single new port with a separate process?" It can be done, and media over UDP needs a new port in any case.
  - *Yes (recommended):* one process serves all sessions. If an attacker takes it over, they reach the
    media servers of all running sessions that use it, and nothing else.
  - *One port per session instead:* a taken-over process reaches one session. Every installation must then
    open a range of ports.

## Resolved questions

- 2026-12-22 — Build at once, or design first? The user chose: requirements and the security design
  first, then the decision whether to build.
- 2026-12-22 — Which ways to open ShipIt must carry live video: the machine itself, the tailnet and
  Cloudflare with the device on the tailnet; also Cloudflare alone; or no Cloudflare? The user chose the
  first. Requirement 5 was changed.
- 2026-12-22 — Is TCP enough for the first version? The user: "Let's try both. The current use-case is
  LiveKit". Requirements 6 and 7 were added.
- 2026-12-22 — Does ShipIt add the relay to every preview page by itself? The user: "yes. Only when a
  project indicates that they need WebRTC." Requirement 8 was added.
- 2026-12-22 — Is it enough that the media server is a Compose service? The user: yes. Requirement 9 was
  added.
