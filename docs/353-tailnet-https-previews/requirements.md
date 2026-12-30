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
nikzlabs/shipit#3479, and 6 to 14 from the user's answers of 2026-12-23 (see "Resolved questions").

1. On an install that is reached through Tailscale only, ShipIt and its previews open over `https`, without a
   domain bought for each install.
2. Several installs share one free name, for example `yourteam.dedyn.io`, when the team already has one. Each
   install has its own part of it, for example `alice.yourteam.dedyn.io`.
3. The same works with one domain that the user owns, for example `alice.ship.example.com`. This is the way for a
   team without a free name.
4. A script sets it up: the user gives a name and a DNS token. The script gets the certificate and prints the
   `https` address, and the certificate is renewed without the user.
5. Everything that works in a preview over `http` also works over `https`, hot reload included.
6. It covers the VPS install. The local install is not covered: its user opens ShipIt on `localhost`, where
   browsers already offer these functions.
7. The DNS provider is deSEC. For a domain that the user owns, one part of it is handed to deSEC.
8. The setup accepts a deSEC token with full rights over the account, and a limited token that can change only
   the names of one install. A user with the full token can make a limited token for a teammate's install. An
   install never keeps the full token.
9. The `http` addresses stay. An install that does not run the new setup does not change, also not in an
   update. An install with Cloudflare and Tailscale keeps both ways in.
10. The DNS token stays on the machine that runs ShipIt. No session gets it.
11. ShipIt's own window warns about a failing renewal weeks before the certificate ends.
12. When the machine's Tailscale address changes, the name follows without the user.
13. When the chosen name already points to another machine, the setup stops until the user picks another name or
    confirms that this machine replaces the old one.
14. A machine that gets no Tailscale access today, because it cannot keep sessions away from itself, gets no
    `https` access either (docs/319-api-reach-through-host req 6).
15. A server can have the name that is handed to deSEC as its own address, without a part in front, for example
    `https://ship.example.com`. The rest of the owned domain stays where it is.
16. When something else uses the https port, such as Tailscale Serve, the setup stops before it changes anything. It
    says what uses the port, and for Tailscale Serve the command that turns off only that entry. It never turns it off
    itself. When this happens after the setup, ShipIt's window says the same.

## Open questions

_None._

## Resolved questions

- 2026-12-23 — Buy a domain for each install, share one free name, or use one owned domain? The user: avoid a
  domain for each install; both a shared free name and one owned domain must work. Requirements 1 to 3.
- 2026-12-23 — Which installs? The user: "Servers only", because on a laptop the person typically runs ShipIt for
  themselves and opens it through localhost, where the problem does not appear. Requirement 6 was added.
- 2026-12-23 — Which DNS providers? The user: deSEC only. The question said that an owned domain works by handing
  one part of it to deSEC, and that a new deSEC account holds one name. Requirement 7 was added.
- 2026-12-23 — How does each install get its token? The user: "Let's support both the full token and a limited
  token." The full one for the installs they set up, a limited one to give to a teammate who sets up their own
  server. Requirement 8 was added. That the setup turns a full token into a limited one and forgets it was part of
  the option the user kept.
- 2026-12-23 — Six assumptions of the agent (the `http` addresses stay, the token stays on the machine, the
  warning, a changed address, a taken name, a machine without session isolation). The user: all six are right.
  Requirements 9 to 14 were added.
- 2026-12-23 — deSEC has given out no new free names since 2026-09-21. Is an owned domain enough, does it need
  another free provider, or is ShipIt's Cloudflare setup enough once there is a domain? Offered: Tailscale with
  deSEC, Tailscale with Cloudflare's DNS (its token covers the whole domain), or Cloudflare Tunnel (a paid
  certificate add-on for several servers under one domain). The user chose Tailscale with deSEC on an owned
  domain. Requirements 2 and 3 were changed.
- 2026-12-30 — The user wants a part of their domain as the exact address, with nothing in front. Offered: change
  the script, move the whole domain to deSEC, or Cloudflare Tunnel. The user: "Change the script". Requirement 15
  was added.
- 2026-12-30 — On a real server, an earlier `tailscale serve` had port 443: the setup changed DNS, waited two minutes
  and failed with HAProxy's log. The user asked for requirement 16.
