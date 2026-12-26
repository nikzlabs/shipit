---
issue: planning#723
title: Sign in to any HTTP MCP server — design
description: Generic OAuth for hand-added HTTP MCP servers — cross-origin discovery with a threat model, one stored sign-in per server, one refresh at a time, and an in-session bridge that puts a current token on each request.
---

# Sign in to any HTTP MCP server

Implements [requirements.md](requirements.md). It builds on
`docs/088-mcp-integration` (MCP servers, the Notion connection) and
`docs/139-mcp-dynamic-client-registration` (discovery and registration).

## The flow

1. **Connect** on a server's row calls `POST /api/mcp-servers/:id/sign-in`
   (`startServerOAuthFlow`). It discovers, registers a client and returns the
   authorize URL with a prompt: the server's host, the login host, the token host
   and the scopes.
2. The row shows the prompt. **Continue** opens the login page (req 2).
3. The callback (`handleOAuthCallback`, the same route Notion uses) exchanges the
   code and stores one record under `server_<name>` in `CredentialStore.mcpOAuth`.
   It tells the waiting page over a `BroadcastChannel`.
4. The next turn retires a resident agent that started with other sign-ins
   (`releaseResidentOnMcpSignInChange`) and the new process gets the server.

The row offers Connect for every HTTP server without an `Authorization` header.
Whether the server asks for OAuth is read at the click, not before: a probe per
row on every open of Settings would send traffic to every configured server.

## Threat model (req 2)

The MCP server is **untrusted**: it chooses every URL of the flow, and the
orchestrator fetches them from a network position the server does not have. What
each boundary stops:

| Threat | What stops it |
|---|---|
| **SSRF**: metadata that names an internal URL | `mcp-oauth-net.ts`: https only, no user info, no redirects, a body limit, and a public address checked on the address the socket connects to, so a second DNS answer does not help. A host with one private answer is refused whole. |
| **Another resource**: metadata for server B on server A | `resource_metadata` must be on the server's origin, and `resource` must cover the URL the user added (RFC 9728). |
| **A false issuer** | The metadata's `issuer` must equal the URL the MCP server named (RFC 8414). |
| **Mix-up**: an issuer that sends the user to an honest server's login page, with a client it registered there for ShipIt's callback, and receives that server's code at its own token endpoint | The login page must be on the issuer's origin. If it is not, the issuer must declare RFC 9207, and the callback must carry its `iss`. An `iss` that is present is always checked. |
| **A login page the user does not expect** | The prompt names the host before anything opens. The authorize URL must be https, so it cannot be a script. |
| **The login page navigates ShipIt's tab** | The popup has no `opener`. The callback reports over a `BroadcastChannel`, which also works for a login page that isolates itself. |
| **The provider's text runs in the callback page** | The message is escaped for HTML and for the script. |
| **A token reaches a wrong host** | The refresh token never leaves the orchestrator, and goes only to the stored token endpoint. The access token is given for one server name **and** URL that the caller will send to, checked against the configured URL and the URL the user signed in for. The caller must hold the session container's worker token, which the worker adds; an address that is not a known container is not proof. A long-lived bridge that still holds an old URL gets nothing. Redirects keep it within the origin. |
| **A server that borrows another connection's `$platform:` reference** | Hand-added tokens are not in the session's environment at all. A provider's token is bridged only for the provider's own URL. |
| **A stale flow** | State is single-use with a 10-minute life. The server's URL is checked before the code exchange and again after it. A new Connect or a Disconnect ends every sign-in that has not stored its tokens. |

What it does not stop: code in a session can ask the worker for the token of a server the
session has, and then holds an access token. MCP credentials are reachable inside
the session today, and guard against accident there; other sessions and other
hosts are kept out by the container guard and the egress allowlist. A server on a
private network cannot be signed in to, because the address rule refuses it.

Registered providers (Notion) keep the stricter rule of docs/139: every host is
the registry's origin.

## Scopes, client and tokens (req 3, req 4)

- Scopes: the challenge's `scope`, else the resource's `scopes_supported`, else
  none.
- The client is public with PKCE where the server allows it. A server that takes
  only a secret gets `client_secret_post` or `client_secret_basic`.
- The callback URL is built from the request's `Origin`, which the origin guard
  has matched to ShipIt's own address, so a TLS proxy that sends no
  `X-Forwarded-Proto` still gets an https callback; `Host` is the fallback. A
  provider that refuses a plain-HTTP callback on a non-loopback host gets a
  message naming the fix (HTTPS, or the sign-in once on `localhost`) in place of
  its raw `invalid_redirect_uri` (#3439). A registered provider's cached client
  records its callback too, and is registered again when the callback changes.
- A client is reused only when a sign-in with it succeeded, for the same issuer
  and callback URL. One that the server forgot (`invalid_client`) is dropped, so
  the next Connect registers again. So does the Connect after a sign-in
  that reused a client and did not complete: a server can refuse the client on
  its own page, which ShipIt does not see. Both rules hold for a registered
  provider's cached client too.
- The record holds the tokens, client, token endpoint and method, and the
  binding: server URL, issuer, `resource`, callback. It is in the credential
  store, encrypted as the rest of it.
- `refreshOAuthTokens` runs **one refresh per stored refresh token**, whoever
  asks. The result is written where that refresh token is now, so a rename in
  between keeps it and a disconnect in between stays one.
- Transient errors keep the sign-in. `invalid_grant` marks it
  `reconnectRequired`, which the row shows, and stops further tries.

## Pasting the address back (req 10, req 11)

- `startServerOAuthFlow` registers ShipIt's own callback first. Only when that
  is plain HTTP on a non-loopback host and the server refuses it
  (`RedirectRefusedError`, from `registerOAuthClient`) does it register
  `http://127.0.0.1:<the same port>/api/mcp-servers/oauth/callback` and answer
  `pasteBack: true`. A server that accepts ShipIt's address never sees the
  loopback one (req 11). ShipIt's own address is tried again on every Connect,
  so a server that starts accepting it drops the paste step; only after a
  refusal is a stored loopback client reused rather than registered again.
- The loopback callback keeps ShipIt's port. If that reaches ShipIt (an SSH
  forward), the ordinary callback route finishes the sign-in, but its page is on
  another origin, so its `BroadcastChannel` message cannot reach the waiting
  page. The paste step therefore also ends when the server list, refetched on
  the sign-in announcement, shows the server newly signed in. A Reconnect of a
  sign-in that was still healthy has no such change to see; the user cancels.
- `POST /api/mcp-servers/:id/sign-in/finish` takes the pasted address and runs
  `finishServerSignInFromAddress`: the `state` must be a pending sign-in of
  that server, an `error` in the address ends the sign-in, and the rest is
  `handleOAuthCallback` as for the redirect, `iss` check included. A pasted
  code is worth nothing without the PKCE verifier, which never leaves the
  orchestrator, so the page that does not load leaks nothing usable.
- The client opens the login in a tab rather than a popup, so its address bar
  can be copied. The paste box is part of `SignInStepPanel`, so the row and
  the settings card both have it. A successful paste is announced on the
  sign-in `BroadcastChannel` for other tabs; in its own tab the paste's answer
  ends the step directly, so a paste that lands after the 10-minute wait gave
  up still reads as signed in. Cancel is disabled while a paste is being
  finished, since the server would finish it anyway.
- One-click providers (`startOAuthFlow`) keep the explained error of #3439:
  the user asked for the paste step on the server's row and card.

## A token that expires under a running agent (req 5)

Checked: a resident Claude process, and any turn longer than the token's life,
keeps the headers of its start. Each adapter resolves `$platform:` once, when it
writes the CLI's MCP configuration. So an expired token stopped the tools until
the process ended, for Notion too.

`mcp-oauth-bridge.ts` replaces that header. The worker gives the agent a stdio
entry that runs the bridge (`withSignedInMcpServers`), for every harness. The
bridge passes MCP messages through unchanged, so instructions, resources and
notifications survive, and adds `Authorization: Bearer` to each HTTP request. It
asks for the token over `/agent-ops/mcp/access-token` →
`POST /api/sessions/:id/mcp/access-token` (`accessTokenForServer`), which
refreshes ahead of expiry. On a 401 it asks again with the rejected token's
digest; the store answers with the token another session already refreshed, or
refreshes once. A lost MCP session (404) is reopened. A new sign-in reaches the
running bridge.

The header a user configured besides `Authorization` travels in the entry's env,
never in its arguments. Notion's server goes through the bridge too. Its
`$platform:` header stays in the configuration, for local mode.

Local mode has no worker, so a local agent holds the token of its start.

## Configuration changes (req 6)

`reconcileSignIn` (`services/mcp.ts`): a new URL, another transport or an
`Authorization` header ends the sign-in; a rename moves it. Deleting the server
deletes the record. `shipit settings` reads `mcp.servers[].connection` as
configured or not (req 7), and a card that deletes a server shows it going.

## Considered

- **A header per spawn, with the resident retired after each refresh.** Less code.
  It does not cover a turn that outlives the token, and it ends background work.
- **The orchestrator proxies the MCP traffic**, so no token enters the session.
  Better isolation, and it would carry every session's MCP stream through the one
  orchestrator process and around the session's egress rules.
- **Claude Code's `headersHelper`.** One harness of six.

## Key files

- `services/mcp-oauth-net.ts` — the guarded fetch.
- `services/mcp-oauth-discovery.ts` — `trust: "any-server"`.
- `services/mcp-oauth.ts` — flow, refresh, `accessTokenForServer`, `boundOAuthSource`.
- `services/mcp.ts` — `reconcileSignIn`.
- `api-routes-mcp.ts` — sign-in, token and callback routes.
- `mcp-sign-in-spawn-record.ts`, `resident-spawn-guard.ts` — a new process after a sign-in changed.
- `session/mcp-oauth-bridge.ts`, `session/mcp-config-controller.ts` — the bridge and its entry.
- `client/components/McpServerSettings/McpServerSignIn.tsx`, `hooks/useMcpServerSignIn.ts`, `stores/mcp-store.ts`.
- `integration_tests/fake-mcp-oauth.ts` — the fake server pair the tests use.
