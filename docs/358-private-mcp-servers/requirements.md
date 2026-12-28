---
issue: planning#732
title: MCP servers on the user's private network
description: An agent can use an MCP server that only the user's private network can reach, because ShipIt passes the calls on.
---

# MCP servers on the user's private network

A session cannot reach private networks or the tailnet (`docs/319-api-reach-through-host req 4`), so an MCP server
there is out of its agent's reach today.

1. An agent in a session can use the tools of an MCP server that runs on the user's private network.
2. The server stays private. It needs no address on the public internet.
3. Only the user decides which address ShipIt calls. A repository or an agent cannot set or change it; an agent may propose it, and the user applies it.
4. This opens the servers that the user registered this way, and nothing else on the private network. ShipIt's own API is never reachable through it. Granted SSH destinations stay as they are.
5. The server can tell reliably which session and which repository a call comes from. A session cannot pose as another one.
6. The key for the server never enters a session.
7. Every session gets the tools of such a server, as with the account's other MCP servers.

## Open questions

None.

## Resolved questions

- 2026-12-28 — **Is an API of ShipIt plus an MCP server in the app enough, or is more needed?** ShipIt passes the calls on, because a session cannot reach the private network. The alternatives were that the app connects to ShipIt and waits for calls, or that the app's MCP address is on the public internet. The user agreed to design the first way, with the limits in reqs 3–6.
- 2026-12-28 — **Which sessions get the server's tools?** "All sessions", as recommended, over only the repositories that the user picks. The accepted cost: an agent that was led astray in any project can call the tools, unless the server refuses it. (req 7)
