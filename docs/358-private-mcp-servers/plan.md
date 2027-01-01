---
issue: planning#732
title: MCP servers on the user's private network — design
description: An option on an account MCP server that makes ShipIt pass the agent's calls on, with the session's identity added and the key kept out of the session.
---

# MCP servers on the user's private network — design

Implements [requirements.md](./requirements.md). Built, except where a line says otherwise. **Not tested:** whether the orchestrator's
container reaches a tailnet address ("To test first").

## The setting

An HTTP server under **Settings → Integrations → MCP servers** gets one more option: **Reach it through ShipIt**. It is off
by default and marks a server that a session cannot reach itself.

It is there because name, URL, headers, the on/off switch, the test button and proposals by an agent exist there already. A
declaration in `shipit.yaml` is not possible: a repository would choose the address (req 3).

**It is chosen when the server is added and cannot be changed later.** To change it, the user deletes the server and adds it again.

**ShipIt makes the key.** When the user adds the server, ShipIt generates a random key and shows it once, for the user to enter on
the server. ShipIt sends it as `Authorization: Bearer …`. So no key that a session once had can be used again (req 6). Other
secret headers and sign-in with OAuth are not available for such a server at first. The form can make a new key at any time.

The server must check the key before it trusts the identity headers. Otherwise anything on the private network could
claim to be ShipIt (req 5). ShipIt cannot see whether the server checks it; the form says so.

**Its name wins.** Today a server of a project or a plugin replaces an account server with the same name
(`mcp-config-controller.ts`). For such a server it is the other way round: the project's server is not given (`resolveServiceMcp`). A
repository can then neither hide the server (req 7) nor put its own tools in its place.

**The way to the server should be encrypted,** because the key and the identity travel on it: https, or a tailnet address, which is encrypted
by itself. The form warns about plain http to any other address.

An agent can propose the option with `shipit settings propose`. The card must say in words that ShipIt itself will call this
address, because that is a new right.

## The way of a call

```
agent → stand-in (in the session) → session worker → orchestrator → the user's server
```

1. **The stand-in** is `mcp-service-proxy.ts`, which ShipIt already starts for servers on a project's own services
   (docs/327). It answers the agent at once, connects when the server answers, and reads the tool list again after a
   restart. It gets the worker's own address instead of the server's. When a call is cancelled or ends, it closes the
   request, so the server and the session's limit are free again.
2. **The worker** passes the request to the orchestrator over a new streaming relay. The relay it has for the `shipit`
   command collects whole JSON answers, drops response headers and ends after five minutes, so it does not fit. The new one keeps its
   two rules: try the other known addresses of the orchestrator, and never repeat a `POST` that was connected
   (`orchestrator-client.ts`).
3. **The orchestrator** has one new route under `/api/sessions/:id/`, open to that session's agent container. On every call it
   checks the worker's token, as the MCP sign-in route does (`api-routes-mcp.ts`), and that the server is on and has the option.
   Then it forwards the request.

**A connection that does not come about is tried again** every 2.5 seconds, within the 10 seconds that all attempts have together,
because a single attempt now and then gets lost. `connectToServer` (`mcp-relay.ts`) only connects; the request is written afterwards, to
the one connection that won. So no call can run twice. Every call, the list of tools and the test button take this way.

The servers are stateless Streamable HTTP, as in docs/327. The route forwards `POST` only and keeps no state. ShipIt does not
interpret the calls.

## What the orchestrator adds and removes

- **It sends the server's key** (req 6). Today every MCP secret goes into the environment of every session, whatever
  the server's configuration says (`secret-resolver.ts`). So the key of such a server needs a store of its own that this path
  never reads.
- **It sets `X-ShipIt-Session` and `X-ShipIt-Repository`** from its own records (req 5). Whatever the session sent under
  these names is dropped. A session without a repository has no second header.
- **It forwards from the session only** the body, the content type, `Accept` and the MCP protocol version.
- **It returns only** the status, the body and the content type.
- **It marks each request as its own,** in a header and in the address. See the next section.

## Boundaries

| Must be stopped | How |
|---|---|
| A session reaches something else on the private network | The session names a registered server, never an address. The path is the stored one. ShipIt follows no redirect |
| A repository or an agent sets the address | An agent can propose, and only the user's click applies it. The routes that write settings refuse containers |
| A session poses as another | The guard ties the caller's container to its session; the route takes the identity from there |
| The server's key gets into a session | Its own store, read in the orchestrator at each call. Errors returned to the agent name the server, not its headers |
| A slow or large answer blocks ShipIt | Answers are streamed, not collected; a request body has Fastify's present limit of 1 MiB, a call ends after 15 minutes as in the stand-in, and a session has a limit on calls at the same time |

**ShipIt's own API** (req 4). ShipIt has no sign-in, so a server address that leads back to ShipIt, also through a forwarder on
the host, would give an agent the user's access (`docs/319-api-reach-through-host req 1`). Two things prevent it before a
call has any effect:

- **Every forwarded request carries a mark in two places:** the header `X-ShipIt-Relay` and a query name of the same meaning in
  the address. ShipIt refuses every incoming request that has either, in the first hook, before any route and before the preview
  proxy. The orchestrator sets both, and a session cannot remove them. Another ShipIt instance refuses them too. The preview proxy
  handles WebSocket upgrades outside Fastify's hooks, so it gets the same check.
- **The orchestrator refuses to connect** to its own addresses, loopback and link-local addresses. It checks the address it
  connects to, not the name.

The first is the real protection, because a forwarder has an address that looks like any other. The header alone would not be
enough, because some proxies remove headers they do not know. A proxy that also removed query names would break ShipIt itself,
whose own page uses them. The security document states the condition: a proxy in front of ShipIt must keep one of the two. An ordinary MCP server ignores the query name. The test button takes the same path.

**Not stopped:** an agent that was led astray can call every tool of the server. What a tool may do is up to the server,
which knows the session and the repository.

## When a change takes effect

These servers join the list that docs/327 gives a session (`resolveServiceMcp`), with the stand-in's address in place of a
service's. So the rules there hold: the worker reports what a running agent holds, also after a restart of ShipIt, and an agent whose list
changed gets a new process before its next turn. One rule differs: a change of only these servers waits while the agent has
background work, because it reaches every session at once. As in docs/327, a running agent keeps its list while `shipit.yaml` cannot be read. Turning a server off works at once, because the route
checks it on every call.

Local mode has no session worker. The option is not offered or accepted there, and a server that has it is reported as failed.

## Which sessions

All sessions (req 7), as with every account MCP server today. The server sees the repository on each call and can refuse it.
ShipIt keeps no list of repositories for this.

## To test first

Whether the orchestrator's container reaches a tailnet address, by IP and by MagicDNS name. A session cannot check it. The
**Test** button on the server's row does, because for such a server it runs in the orchestrator. If it fails on a supported
install, the alternative is that the server connects to ShipIt and waits for calls there.

## Key files

- `src/server/orchestrator/services/mcp-relay.ts` — the call to the server: address check, key, identity, limits, the test.
- `src/server/orchestrator/mcp-relay-mark.ts` — the mark and its refusal; `preview-proxy.ts` repeats it for upgrades.
- `src/server/orchestrator/api-routes-mcp.ts` — `/api/sessions/:sessionId/mcp/relay/:server`, the new key, the test button.
- `src/server/orchestrator/services/mcp.ts` — the option's rules; `credential-store.ts` keeps the keys in `mcpRelayKeys`, and
  writes a server and its key in one step.
- `src/server/orchestrator/service-mcp.ts` — the list a session gets, and the names that a project or plugin cannot take.
- `src/server/session/agent-ops-routes.ts`, `orchestrator-client.ts` — the streaming way from the session to the orchestrator.
- `src/server/session/mcp-service-fetch.ts` — the stand-in's requests to such a server: no time limit of their own, and closed with the call.
- `src/client/components/McpServerSettings/` — the option, the key shown once, the row.
- `src/server/orchestrator/integration_tests/mcp-relay.test.ts` — the whole way, and the boundaries.
