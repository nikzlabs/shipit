---
issue: nikzlabs/shipit#3479
title: Https previews on a Tailscale install
description: ShipIt and its previews open over https on installs that are reached through Tailscale only, with one free or owned name shared by all installs.
---

# Https previews on a Tailscale install

Browsers offer many functions only on `https` or `localhost`: camera, microphone, WebXR, WebCodecs,
WebTransport, service workers, the clipboard. On the default Tailscale address, which is plain `http`, an
app in the preview does not have them.

Requirements 1 to 3 come from the user's decision of 2026-12-23, 4 and 5 from the feature request
nikzlabs/shipit#3479.

1. On an install that is reached through Tailscale only, ShipIt and its previews open over `https`, without a
   domain bought for each install.
2. Several installs share one free name, for example `yourteam.dedyn.io`. Each install has its own part of it,
   for example `alice.yourteam.dedyn.io`.
3. The same works with one domain that the user owns.
4. A script sets it up: the user gives a name and a DNS token. The script gets the certificate and prints the
   `https` address, and the certificate is renewed without the user.
5. Everything that works in a preview over `http` also works over `https`, hot reload included.

## Open questions

- Which installs: only the VPS install, or also the local install (Linux and macOS)?
- Which DNS providers: deSEC only, deSEC and Cloudflare, or many?
- How does each install get a DNS token that can change only its own names?
- Are these proposals right? None of them is the user's own statement.
  - The existing `http` addresses stay. An install that does not run the new setup does not change, also not
    in an update. An install with Cloudflare and Tailscale keeps both ways in.
  - The DNS token stays on the machine that runs ShipIt. No session gets it.
  - ShipIt shows a failing renewal in its own window, while the certificate is still valid for weeks.
  - When the machine's Tailscale address changes, the name follows without the user (on a local install at the
    next start).
  - When the chosen part already points to another machine, the setup changes nothing and says so. The user picks
    another part, or confirms that this machine replaces the old one.
  - A machine that cannot keep sessions away from itself gets no `https` access, as it gets no Tailscale access
    today (docs/319-api-reach-through-host req 6).
  - Certificates from Tailscale itself can replace the shared name later, when Tailscale offers them.
