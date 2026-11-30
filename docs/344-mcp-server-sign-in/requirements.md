---
issue: planning#723
title: Sign in to any HTTP MCP server — requirements
description: A user can sign in (OAuth) to any HTTP MCP server they add in Settings → Integrations, with no code for that provider.
---

# Sign in to any HTTP MCP server

The first real target is Suno (`https://api.suno.com/mcp`). Nothing in ShipIt is
specific to it.

1. A hand-added HTTP server that asks for OAuth can be connected, reconnected and
   disconnected in its settings row.
2. Discovery accepts an authorization server on another origin than the MCP
   server, safely. The design states its threat model (server-side request
   forgery, mix-up, a token that reaches a wrong host). Tokens go only to the
   server they were issued for.
3. The sign-in uses dynamic client registration, PKCE, the `resource` parameter,
   and the resource's scopes when the server advertises them.
4. The issuer, token endpoint, client and tokens are stored per server, encrypted
   as today. A refresh uses the stored endpoint and keeps a rotated refresh
   token. Parallel sessions cannot both use one refresh token.
5. The agent gets the token as the Bearer header. An access token that expires
   while a long-lived agent process runs does not stop the tools.
6. A change of the server's URL does not reuse the old URL's tokens. Deleting the
   server deletes its tokens.
7. Notion keeps working. `shipit settings` reads and the user docs match the
   result.
8. There is no provider-specific code, card or registry entry for a server that
   is connected this way.
9. ShipIt does not claim that a server works before a real sign-in succeeded.

## Open questions

None.

## Resolved questions

None. Every requirement above is from the request that started the feature
(2026-11-30).
