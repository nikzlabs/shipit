---
issue: nikzlabs/shipit#3479
title: Https previews on a Tailscale install — design
description: A script on the server gets a wildcard certificate through deSEC with a token for its own names only; HAProxy ends TLS on the tailnet address, and one service renews and follows the address.
---

# Https previews on a Tailscale install — design

Implements [requirements.md](requirements.md), cited as (req N).

## Summary

`deployment/vps/tailnet-https.sh` sets a server up. A systemd service then runs the same script and does three
things: it keeps HAProxy listening on the tailnet address, renews the certificate, and moves the DNS name when
that address changes.

```
browser ──https──▶ HAProxy, tailnet address :443 ──http──▶ ShipIt, 127.0.0.1:4123
browser ──http───▶ socat, tailnet address :80 (unchanged) ─▶ the same
```

The client needs no change: it builds a preview's address from the page's own host and protocol
(`resolvePreviewHost` in `src/client/utils/preview-host.ts`), so `https://alice.yourteam.dedyn.io` gives
`https://<session>--<port>.alice.yourteam.dedyn.io`. One certificate covers both names: `alice…` and `*.alice…`.

## The name and the token (req 2, 3, 7, 8, 10)

A free name (`yourteam.dedyn.io`) and an owned one (`ship.example.com`, handed to deSEC by `NS` records) are
the same thing for the script: a deSEC domain. When the account does not have an owned one yet, the script creates
it, prints the `NS` and `DS` records to add, and stops.

**The deSEC domain itself can be a server's name** (req 15). Its records are then the domain's own A record, `*`
and `_acme-challenge`. When the account holds no matching domain, the script creates the one above the name, so
that servers share it: `ship.example.com` for `alice.ship.example.com`. For a name of three parts, such as
`ship.example.com`, it creates that name itself, because the one above it is the whole owned domain. It cannot tell
that for `ship.example.co.uk` (a list of such endings is never complete), so whenever it hands over the name above,
it also prints how to hand over only the name. A domain that the account already holds always wins.

Other servers can still have names below it. The server at the top can then get a certificate for `*.ship.example.com`,
which also covers `alice.ship.example.com`, but it cannot change where that name points.

**deSEC gives out no new `dedyn.io` names** since 2026-09-21, "until further notice", after a wave of abusive
registrations (its website's source, `HomePage.vue`, read on 2026-12-23). Accounts and owned domains are not
affected. So the free name works only for a team that already has one. The script says so when deSEC refuses.

deSEC tokens carry rules per record. Each server keeps a token that can write three records and nothing else:

| Record | Type | For |
|---|---|---|
| `alice` | A | ShipIt's address |
| `*.alice` | A | the previews |
| `_acme-challenge.alice` | TXT | the proof for the certificate, for both names |

A `*` in a rule matches only the record that is literally named `*.alice`. Every token can *read* all records of
the account; that is deSEC's rule, and the same records are public in DNS.

- **Given a full token,** the script makes the limited one and stores only that. deSEC creates it together with
  the rule that forbids every write (`auto_policy`), so it never has more rights than the three records. When the
  new token is in use, the script deletes the earlier ones that it made for the same name, so a replaced server
  can no longer change it.
- **Given a limited token,** it uses it as it is, after a check that the token cannot change other records. A token
  made on deSEC's website without the right to manage tokens can change the whole account, and is refused. A token that someone made by hand for a few names passes the check.
- **For a teammate,** `tailnet-https.sh token bob.ship.example.com` makes a limited one.
- The two are told apart by `GET /auth/tokens/`, which only a full token may call.

The token is in `/etc/shipit/tailnet-https/token`, readable by root only. That directory is mounted into no
container, ShipIt's own included. As everywhere, a container with the Docker socket controls the machine and is
the exception (`SECURITY-MODEL.md`).

## Certificate and renewal (req 4, 11)

[`lego`](https://github.com/go-acme/lego) gets the certificate from Let's Encrypt, with a pinned version and
checksum. The service asks it twice a day, or every hour after a failure; lego renews when Let's Encrypt suggests
it, or with about a third of the lifetime left. HAProxy then loads the new file, and open connections stay. The
service asks HAProxy itself which certificate it serves, and tries again when it is not the new one. This work
runs in the background, so a slow download does not hold up the address or HAProxy. After a ShipIt update,
`deploy.sh` restarts the service, which fetches a new lego if the pin moved.

**The warning.** The service writes the certificate's dates and its last errors to
`/opt/shipit/.tailnet-https-status.json`. ShipIt warns in its top bar when less than 25 % of the lifetime is
left; lego renews at 28 % at the latest. The rule reads the dates and not the errors, so it also covers a service
that no longer runs. ShipIt also warns when HAProxy does not answer, or when the name leads to another server.
Let's Encrypt no longer sends expiry mails.

| Certificate lifetime | From | Warning with |
|---|---|---|
| 90 days | today | 22 days left |
| 64 days | 2027-02-10 | 16 days left |
| 45 days | 2028-02-16 | 11 days left |

## Address (req 12, 13)

When the tailnet address changes, the service moves the name within seconds. Once an hour it also reads where the
name points. When a record names a third address, another server has the name, and the service leaves it alone and
warns. So two servers never take a name from each other in turns.

deSEC's shortest lifetime for a record is 900 seconds, so after a change a device can need 15 minutes to find the
new address.

## When the port is taken (req 16)

The setup checks the port before it changes anything, also in a rerun. The service checks it when its HAProxy stops,
and looks for an entry of Serve with each regular check, every five minutes: Serve can take the port while HAProxy goes
on running. The service then warns, but does not restart, because a restart cannot change that.

- **Tailscale Serve** is read from `tailscale serve status --json`. An entry for the port always counts, also while
  HAProxy listens: tailscaled takes the connections from other devices before the kernel sees them
  (`shouldProcessInbound` in Tailscale's `netstack.go`). The message names the address, the target and the command
  for that kind of entry: `--https`, `--http`, `--tcp` or `--tls-terminated-tcp`. An entry that runs in a
  terminal, without `--bg`, has no such command; it ends with its process. Serve's own services (`svc:`) have other
  addresses and do not count. An answer that cannot be read counts as no entry; an entry without a target does
  count, because tailscaled takes the port for it.
- **Any other program** comes from `ss`, with its name. A listener that is bound to one interface
  (`100.64.0.1%tailscale0:443`) counts too.
- **This service's own HAProxy** is no conflict. Its processes are told apart by their systemd unit, so another
  HAProxy still counts.

The setup does not turn Serve off, because the user may rely on that address.

**Not covered:** after a rename of the machine in Tailscale, Serve can keep an entry for the old name, and its `off`
command does not find that entry (tailscale/tailscale#7086). The printed way with another port still works.

## Who may listen, and what stays (req 9, 14)

- The setup and the service run the same check as the http forwarder: without the egress sidecar's firewall,
  nothing listens. `deploy.sh` and both setup scripts stop both listeners when the check fails.
- A setup that fails before it has a certificate leaves the running name, token and certificate alone.
- **`SHIPIT_ALLOWED_ORIGINS`** needs the new name. `deployment/lib/allowed-origins.sh` now builds it for
  `deploy.sh` and `restart.sh`: the user's own setting or the Cloudflare domain as before, and the tailnet name in
  addition.
- An install that does not run the script has no unit and no state directory, and each new step in `deploy.sh`
  and `restart.sh` depends on one of them.
- The live-video relay (docs/352-preview-webrtc) still reads `.tailnet-preview-host`, which is untouched.

## Options compared

The goal is req 4 and 10: https that goes on working without the user, with the DNS token out of every container.

**What ends TLS and renews**

| Option | Renewal and updates | Where token and key are | Cost |
|---|---|---|---|
| **HAProxy and lego on the server** | one service; Ubuntu patches HAProxy, the pin moves lego | root on the server | about 780 lines of shell |
| Caddy with a deSEC module, in a container | built in | in that container | an own image, built from three projects, on each update; the address record still needs own code |
| ShipIt itself, in Node | own code around `acme-client`, last released in July 2024 | in ShipIt's container | TLS on the one thread that serves every session |
| socat with TLS, and lego | the same service | root on the server | cannot tell ShipIt that the page came over https, so apps would build http links |

**DNS providers.** The user chose deSEC only. Read in the vendors' documentation on 2026-12-23:

| Provider | Narrowest token |
|---|---|
| deSEC | one record |
| Cloudflare | one whole domain: a server could change the other servers' names, the website and the mail |

**Cloudflare Tunnel** is ShipIt's other way to https and also needs a domain. Its free certificate covers one level
below the domain, and a preview needs two (`<session>--<port>.alice.example.com`). So several servers need a paid
add-on or a domain each, and the address is public, behind a sign-in. This design costs nothing per server and
stays inside the tailnet.

**Waiting for better:**

- **Certificates from Tailscale** (tailscale/tailscale#1196) are announced and not available. They would end this
  setup's reason. Nothing here stands in their way: they use the `.ts.net` name, which this design does not touch.
- **DNS-PERSIST-01** would let a server renew without any DNS token. Let's Encrypt has it in its code but not in
  production. lego supports it, so it can replace the token's third record later.

## What each boundary must stop

| Boundary | What it must stop | What stops it |
|---|---|---|
| A session | Reading the DNS token or the certificate's key | Both are root's on the server, and mounted nowhere |
| Another team server | Changing this server's name | deSEC's rules on its token. A server at the shared name itself can get a certificate that covers the names directly below it |
| The internet | Opening ShipIt through the public name | HAProxy listens on the tailnet address only. The name and the address are public; the address leads nowhere outside the tailnet |
| A website in the user's browser | Using the new name to reach ShipIt's API | The same origin checks as for the other addresses |

**What it does not stop:** whoever has root on a team server can get certificates for that server's name. The full
token, while someone enters it, can change everything in the deSEC account.

## Limits

- **A DNS server that hides private addresses** does not answer for this name, as with sslip.io. A device then
  says that it cannot find the server, while another network works. `deployment/README.md` gives the fix in
  Tailscale.
- **The names are public,** in DNS and in the certificate logs. Session and port are not in them.
- **A server that changes its name** leaves the old name in DNS, pointing to itself.
- **deSEC deletes an unused `dedyn.io` name** after about seven months without a change. Each renewal is a change.

## What was checked

With the real script, lego 5.10.3, HAProxy 2.6 and Let's Encrypt's test server Pebble, on 2026-12-23. deSEC was
a stand-in that enforces the token rules from deSEC's source, and Tailscale and systemd were stubs:

- Setup with a full token, and again after a failure in the middle.
- In Chromium: ShipIt and a framed preview over https, hot reload over the WebSocket, and in the frame camera
  API, WebXR, WebCodecs, WebTransport, service worker and clipboard. All of these were missing over http.
- A renewal while a preview was open: new certificate, no closed WebSocket.
- An upload of 40 MB, and HAProxy killed while in use: the service starts it again.
- The warning in ShipIt's top bar.
- deSEC's real API with a wrong token, and an account at Let's Encrypt's staging server.

**Not checked:** a real server with real Tailscale, deSEC and Let's Encrypt; Ubuntu's HAProxy 2.8; ARM; Safari and
Firefox; live video over https.

## Key files

- `deployment/vps/tailnet-https.sh` — setup, `token` and `serve`
- `deployment/vps/shipit-tailnet-https.service` — the unit
- `deployment/lib/allowed-origins.sh` — the names ShipIt answers to
- `src/server/orchestrator/services/tailnet-https-notice.ts` — when to warn
- `src/client/components/HttpsWarningBanner.tsx` — the warning
- `src/server/orchestrator/services/tailnet-https-script.test.ts` and `tailnet-https-fake-desec.ts` — tests
