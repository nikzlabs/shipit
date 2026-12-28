---
issue: planning#411
title: OpenCode 2 — fact sheet and integration shape
description: What OpenCode 2 is (released 2026-09-11 as `@opencode/cli`), how stable its API is, and the integration shape — a separate spawn-per-turn harness beside the untouched v1 one.
---

# OpenCode 2 — fact sheet and integration shape

Implements [requirements.md](./requirements.md); the tracked work item is
planning#411, and the build steps are in [checklist.md](./checklist.md). The
harness is implemented on `@opencode/cli` 2.1.1 (see "Implementation"). An
upstream race makes MCP tools miss the first step of every `run --standalone`
turn; the integration shape below works around it (see "MCP tools miss the
first step of every turn").

**Settled direction (user decision, 2026-08-16): ShipIt will run OpenCode 1
and OpenCode 2 integrations AT THE SAME TIME, fully separate if needed** —
v2 is a fourth harness beside the shipped v1 one (docs/268), not a
migration that replaces it. Upstream's own distribution supports this
directly: the two ship as different npm packages installing different,
coexisting binaries. Whether the v1 row is ever retired is a separate,
later decision that nothing here presumes.

> **Re-checked 2026-10-27.** Two premises in the paragraph above no longer
> hold upstream: OpenCode 2's package also installs an `opencode` binary, and
> both versions default to the same data root (see below). The user was asked
> again with those facts and kept the decision: "let's keep opencode1 intact"
> (req 2). Side-by-side is still possible; it is now ShipIt's job to keep the
> two apart rather than upstream's.

Facts checked 2026-10-27 against the npm registry, the `anomalyco/opencode`
tags and changelog (opencode.ai/changelog), `opencode.ai/v2/docs`, and an
in-container probe that installed 2.0.0 and 2.2.0, diffed the generated client
types of every 2.x release, and diffed the live OpenAPI specs of 2.0.0 and
2.2.0. The probe made no model call. OpenCode ships several releases a week —
re-verify anything volatile before acting on it.

## What OpenCode 2 is

- **Released, not beta.** npm **`@opencode/cli`** 2.0.0 shipped 2026-09-11;
  2.2.0 (2026-10-27) is the 39th stable release. `@opencode/client`,
  `@opencode/sdk` and `@opencode/ai` version in lockstep with it. The
  beta-era names (`@opencode-ai/cli`, `@opencode-ai/client`, `0.0.0-next-*`
  builds) published nothing after 2026-09-07.
- **OpenCode 1 is maintenance-only.** `opencode-ai` 1.19.x still ships
  (1.19.4 on 2026-10-22). Its notes: "OpenCode 1 now stays on the 1.x release
  line"; its install script refuses 2.x; `opencode upgrade --major` moves a v1
  user to v2. The docs split: `opencode.ai/v2/docs` is v2, `opencode.ai/docs`
  is v1.
- **Binaries.** `@opencode/cli` declares two bins, `opencode` and `opencode2`,
  pointing at the same executable. Upstream: "OpenCode 1 and OpenCode 2 both
  use the `opencode` command and are no longer installed side by side by
  default."
- **Same data root as v1.** `~/.local/share/opencode` (now holding
  `opencode.db`), plus `~/.config/opencode`, `~/.cache/opencode` and
  `~/.local/state/opencode`. Credentials live in the SQLite database
  (`OPENCODE_DB` / `XDG_DATA_HOME` override it). v2 reads a legacy
  `auth.json` at most once, inside a database migration, and never writes
  back to it (see "ChatGPT token delivery"). `serve` runs a v1-to-v2 history
  migration on the data root it is given.
- **Install shape** is unchanged from v1: a postinstall selects the native
  platform binary, so the docs/268 gated `npm rebuild` exception carries over.
- **Instructions and MCP.** v2 reads `AGENTS.md` only, with no `CLAUDE.md`
  fallback. MCP `codemode` defaults to true: MCP tools are reached through one
  JavaScript `execute` tool. ShipIt leaves that on by default (see "Tools."
  below and docs/341-code-mode-setting) — but see "MCP tools miss the first
  step of every turn".

## How stable the API is

| Surface | Verdict | Why |
|---|---|---|
| `opencode run --format json` | Usable, with gaps | Captured live on 2.1.1 (Phase 0 findings): v1's line types and fields, but the final `step_finish` never arrives, the error line changed, and `callID` moved to `part.id` |
| Server HTTP API + `@opencode/client` | Not yet | Self-declared experimental; minor releases break it |
| Config file | Stable enough | v1-shaped `opencode.json` is still accepted and translated |

**Server API.** The spec (`GET /openapi.json`, Basic auth, user `opencode`)
reads `"version": "0.0.1"`, "Experimental HttpApi surface for selected
instance routes." — unchanged from 2.0.0 to 2.2.0. Paths carry no version
prefix. 41 of 156 operations are experimental, including `session.wait` and
`session.log`; `session.log` is the only event stream with replay, because
`/api/event` is "Volatile by contract" and the client has "no replay or
automatic reconnection". No semver or stability policy exists anywhere
upstream; the server reports no API version (anomalyco/opencode#55705 asks
for one).

Breaking changes across 2.x:

| Release | Kind | What broke |
|---|---|---|
| 2.0.4 (09-16) | patch, no notes | 17 routes removed, 102 operation IDs renamed, two events removed, request fields renamed |
| 2.0.6 (09-17) | patch, no notes | `GET /api/status` removed |
| 2.0.9 (09-19) | patch, no notes | provider/model config moved under `settings` |
| 2.0.20 (09-29) | patch, no notes | `run` continues after a rejected permission; new exit code |
| 2.1.0 (10-20) | minor | SDK + HTTP event fields (`state`/`providerState`/`resultState` → `native`; `session.compacted` removed) |
| 2.2.0 (10-27) | minor | `@opencode/ai` exports; experimental routes only |

The trend is good: since 2.0.6, patch releases only add; 2.1.0 → 2.2.0 broke
only experimental items; and the event fields an adapter needs (step end
tokens and cost, text, execution, idle, status) did not change in any 2.x
release. But nothing upstream promises it.

## Integration shape: a private server per turn

A live capture on 2.1.1 against a mock OpenAI-compatible provider (ShipIt's v1
config shape and spawn env) answers the "load-bearing unknown" this doc
carried as a beta: the JSONL run mode keeps v1's line types, so the v2 adapter
can share docs/268's `shared/opencode-stream.ts` and
`shared/opencode-spawn-shaping.ts`, parameterized by harness — with the
differences below.

Each turn still gets its own process tree with the turn's env and config, as
on v1, but the adapter starts the server itself instead of using
`run --standalone`, because `--standalone` loses MCP tools on the first step
(next section). Per turn, measured on 2.1.1 and 2.2.0:

1. Start `opencode2 serve --port <free>` with the turn's env (`HOME`,
   `XDG_DATA_HOME`, `PWD`, `OPENCODE_CONFIG`, credentials) and an
   `OPENCODE_PASSWORD`; it logs `Server listening on http://127.0.0.1:<port>`
   and answers `GET /api/info` in ~0.3 s.
2. Poll `GET /api/mcp?location[directory]=<cwd>` (Basic auth, user
   `opencode`) until every server reports `connected`, `failed`, `disabled` or
   `needs_auth` (~0.6 s with one stdio server). This call also boots the
   directory's Location. Then wait ~300 ms for the debounced tool reload.
3. Run `opencode2 run --server <url> --format json --auto --model …` from the
   cwd, with the prompt on stdin and stdin closed. With an open stdin, `run`
   blocks reading it.
4. After the run, read per-step usage from
   `GET /api/session/<id>/message?location[directory]=<cwd>`: every assistant
   message carries `tokens` and `cost`, including the last step, whose
   `step_finish` the stream never sends.
5. Kill the server's process tree (docs/289); its MCP children go with it.

This adds about 0.9 s per turn. It touches three server routes — `/api/info`,
`/api/mcp`, `/api/session/<id>/message` — plus the three steering uses below
(`/prompt` and `/inbox`, read and cancel), none under `/api/experimental/`, but
the whole API is still self-declared experimental; client and server are the
same pinned binary, so a version bump re-verifies all of them. It is not the
deferred attach-to-server shape (below): the server lives for one turn only.

Differences from v1, all observed live on 2.1.1:

- **The final `step_finish` never arrives.** Every turn's last step ends
  after its `text` line (4 of 4 text turns, and after a tool step); exit is 0.
  Intermediate `step_finish` lines keep v1's `reason`, `cost` and disjoint
  `tokens` (`tokens.total` is gone; ShipIt does not read it). So the last
  step's usage is lost from the stream and `sawFinalStop` never sets. The
  synthesized result from exit (docs/268 req 4) still ends the turn, and the
  per-turn server supplies the usage (step 4 above).
- **Error lines** are `{type:"error", error:{type, message, status,
  response:{body}}}` — `provider.auth` (401), `provider.internal` (500),
  `provider.no-route` (unknown model) — not v1's `{name, data:{message,
  statusCode}}`. The parser must read `error.message`, and the ChatGPT 401
  check (`adapter.ts`) must read `error.status`.
- **No post-error hang.** The CLI exits 1 right after the error line. A 500 is
  retried 11 times over ~87 s, each retry emitting a new `step_start` (v1
  retried silently).
- **Tools** are `shell` (was `bash`), `subagent` (was `task`), `question`,
  `websearch` and Code Mode's `execute` (new), plus `edit`, `glob`, `grep`,
  `read`, `skill`, `webfetch`, `write`; `todowrite` is gone. The tool
  normalizer needs the new names. `part.callID` is gone and `part.id` now
  holds the provider's call id, which the adapter's fallback already reads;
  `state` keeps `status`, `input` (an object), `output`, `title`, `time`.
  A tool's images (a `read` of a PNG, an MCP screenshot) are only in
  `state.metadata.content`, as `file` parts with a `data:` URI (2.2.5); the
  adapter passes them on as `image` blocks, Claude's shape, so the tool card
  shows them.
- **Reasoning effort** moved into the model string: `--model
  provider/model#high` put `reasoning_effort: "high"` on the wire (title call
  included). There is no `--variant` flag.
- **Server mode.** By default `run` connects to a shared background server;
  `--standalone` spawns a child `opencode serve --stdio` as a private one.
  The adapter uses neither (see the integration shape above).
- **Config.** `OPENCODE_CONFIG` still selects the file (without it the model
  is `provider.no-route`). ShipIt's v1 provider block works unchanged —
  `{env:NAME}` keys, `variants`, `modalities` — and `instructions: [file]`
  still delivers the system prompt. Snapshots are named `snapshots` (the v1
  key `snapshot` still converts) and are off in `OPENCODE_CONFIG_CONTENT`,
  which loads after the project's config (`disableOpenCodeSnapshots`).
- **Instructions and skills.** `AGENTS.md` is read and `CLAUDE.md` is not.
  Skills under `.agents/skills`, `.claude/skills` and `.opencode/skills` are
  all disclosed.
- **`$PWD` still beats the real cwd** (the project was the `PWD` directory),
  so the adapter keeps pinning `PWD`.
- **Env.** `OPENCODE_DISABLE_AUTOUPDATE`, `OPENCODE_DISABLE_MODELS_FETCH` and
  `OPENCODE_CONFIG_CONTENT` exist; `OPENCODE_DISABLE_LSP_DOWNLOAD`,
  `_SHARE`, `_DEFAULT_PLUGINS` and `OPENCODE_AUTH_CONTENT` are gone and do
  nothing.
- **Unchanged:** no block-buffered stdout seen (`step_start` at 1.9 s of an
  11 s turn); `text` is one whole block, not deltas; the prompt can come on
  stdin; `--session <id>` resumes with history.

## MCP tools miss the first step of every turn (2.1.1 and 2.2.0; worked around)

A stdio MCP server in either config shape (v1 `mcp.<name>`, v2
`mcp.servers.<name>`) is started, initialized and listed — the log says
`mcp connected server=probe tools=1` — and is shut down with the turn, so the
docs/268 keep-alive hang is gone. But **the first model request of a fresh
`run --standalone` never includes its tools**, with `codemode` default or
`false`, with an explicit allow permission, and through Code Mode (`execute`
answers "Unknown tool"; its only namespaces are `opencode` and `browser`).
**Later steps of the same turn do get them:** after an 8 s tool call, the next
request had 13 tools including `probe_phase0_ping`. A one-step turn therefore
never sees MCP tools. The same server on v1 1.19.0 exposes its tool on the
first request. ShipIt's own tools and the browser are MCP servers, so the
harness cannot launch on `run --standalone`.

**Cause — a race in upstream code** (v2.1.1 source; unchanged on 2.2.0 and on
`dev` at d76552c):

- `core/src/tool/mcp.ts` registers MCP tools once, from `mcp.tools()`, and
  afterwards only on `McpEvent.ToolsChanged`, debounced 100 ms, then
  `tools.reload()`.
- `mcp.tools()` (`core/src/mcp/index.ts`) returns only connected servers, and
  initial connections are deliberately asynchronous.
- `SessionContext.select()` (`core/src/session/context.ts`) awaits
  `mcpTools.flush` — which waits only for that first, empty registration — and
  then takes the step's tool snapshot. The connect's debounced reload lands
  after the first request is built ("mcp connected" was 58–70 ms before it).
  `callTool` waits on each server's `startup` latch; the snapshot does not.
- No config key makes startup blocking: the MCP options are only timeouts
  (`startup`, `catalog`, `execution`).

**Workarounds measured:**

- **Works — a private server per turn with a readiness wait** (the
  integration shape above): the first step had the MCP tool in 3 of 3 runs on
  2.1.1 and 1 of 1 on 2.2.0.
- Fails — delaying the prompt on stdin with `run --standalone`: `run` reads
  the prompt before it boots the Location.
- Partial — one resident `opencode serve` for all turns: the first turn in a
  directory still misses the tools; later turns have them. It would also make
  per-turn config, credentials and the MCP set server-lifetime.

The proper fix is upstream — wait for each enabled server's `startup` latch,
bounded by `timeout.startup`, before the first snapshot — but it has not been
reported there.

**Re-checked on 2.2.5 with Code Mode on** (2026-11-10, through the adapter's
per-turn server and `run --server`): the first request's system prompt lists
the MCP server's tool in the Code Mode catalog (`tools.probe.snap`) beside
`opencode` and `playwright`, and an `execute` on step one calls it and gets
its text and image back. With Code Mode off, the tool is a direct tool on the
first request, as before. So the workaround covers both.

## Keeping OpenCode 1 intact (req 2)

Upstream no longer separates the two, so ShipIt must:

- **Install.** Pin `@opencode/cli` at an exact, ≥7-day-old version BESIDE
  `opencode-ai` in `docker/agent-cli/package.json` (2.1.1 qualifies on
  2026-10-27; 2.1.0 → 2.1.4 had no breaking change in the client types).
  **Measured:** with both installed, `node_modules/.bin/opencode` points at
  `@opencode/cli` after `npm install`, `npm ci`, and any rebuild that includes
  it, in either dependency order — npm links by path, and `@opencode/…` sorts
  first. Only a single-package `npm rebuild opencode-ai` run last points it
  back at v1. `node_modules/.bin` precedes `/usr/local/bin` on PATH
  (`Dockerfile.session-worker.prod`) and ShipIt spawns `opencode` by bare name
  (`adapter.ts`, `compaction.ts`, `session-namer.ts`), so without a fix the v1
  harness silently runs v2. The installer must point `.bin/opencode` at
  `node_modules/opencode-ai/bin/opencode.exe` after every rebuild, as it
  already removes the grok shim. The v2 harness uses the `opencode2` bin.
- **Prune.** v1's prefix `opencode` globs `node_modules/opencode*`, which never
  touches `node_modules/@opencode/`. The v2 id needs its own prefix covering
  `@opencode/cli` and its `cli-linux-*` payload packages, plus
  `.bin/opencode2`.
- **Data.** v2 gets its own data, config and state roots, never v1's.
  Pointed at v1's root, v2 would migrate v1's database and history. The cache
  stays shared (see "Implementation"). `AGENT_CREDENTIAL_PATHS`, the
  Dockerfile `/credentials/.local/share/opencode2` symlinks and the entrypoint
  prep block have their own `opencode2` entries.
- **Catalogue.** A new `HarnessDef` row (id `opencode2`, display name
  "OpenCode 2", `binary: "opencode2"`) with capabilities verified from
  scratch; nothing observed against v1 carries over on trust.

## Sign-ins and shared models (reqs 4, 5)

- **Sign-ins (req 4).** API keys and the ChatGPT subscription, as on v1
  (docs/295). The ChatGPT half needs a new token delivery path — v1's does not
  work on v2 (next section).
- **OpenCode 2 first (req 5).** Both harnesses run exactly the models
  ShipIt's provider block declares (v2 ran ShipIt's v1-shaped rows unchanged),
  so keeping the two model sets equal is the catalogue's job; the ChatGPT
  route's model ids on v2 belong to the real-account check. Every site that
  picks a harness from a model on its own must rank `opencode2` ahead of
  `opencode`. Most take the first
  matching harness in list order — `agentIdForModel` over `AGENT_DEFS`
  (`shared/agent-registry.ts`) and `harnessesForSelection` over
  `allHarnesses()` (`non-turn-model.ts`) — so the list order decides them.
  Known callers: `selectReviewer` (`reviewer-model.ts`), the reviewer settings
  derivation (`services/reviewer-settings.ts`), the model-owner fallback in
  `services/child-sessions.ts`, model ownership in
  `services/headless-sessions.ts`, and the client model picker
  (`client/utils/agent-for-model.ts`). The implementation must find the full
  list. An explicit harness choice (session, role) is unaffected.
- **Two existing rules stay ahead of req 5.** The reviewer moves the
  implementer's harness last (`harnessesPreferring`), so an implementer on
  OpenCode 2 gets an OpenCode 1 reviewer for a shared model. A child session
  keeps its parent's harness when that harness offers the model
  (`child-sessions.ts`), so an OpenCode 1 parent keeps OpenCode 1 children.
  Neither needs a change: list order applies only after these rules.

## ChatGPT token delivery (tested 2026-10-27, CLI 2.2.0 and 2.1.1)

On v1, ShipIt delivers the ChatGPT token by writing `auth.json` under a
managed XDG root and rewriting it on every Codex refresh
(`shared/opencode-account.ts`, `orchestrator/openai-account-delivery.ts`).
**That does not work on v2.** Tested with fake tokens in ShipIt's exact file
shape, under `--standalone`, no model call:

- The import is the database migration
  `20260805200742_import_legacy_credentials`. A NEW database is created by a
  one-step schema bootstrap that marks every migration done, so the import
  never runs: a fresh v2 data root ignores `auth.json` entirely.
- On an upgraded v1 data root the migration runs once and imports the token.
  A rewritten `auth.json` is then ignored: the database kept token A while the
  file held token B.
- `opencode auth import <file>` does not replace a credential whose id is
  present ("skipped 1 already present"), and one with a new id is added
  inactive.
- **What works:** `opencode auth logout openai <credential-id>` followed by
  `opencode auth import <file>`. The credential is replaced and active, on an
  upgraded database and on a fresh one in a separate XDG root (v1's root
  untouched). About 1.4 s for the pair. The import file is ShipIt-built:
  `[{id, integrationID: "openai", label, active: true, value: {type: "oauth",
  methodID: "chatgpt-browser", refresh: "", access, expires,
  metadata: {accountID}}}]`.
- **No gap:** import the new token under a new id (it lands inactive), then
  `opencode auth switch openai <new-id>` makes it active, then `logout` the
  old one. The logout-then-import pair leaves ~1.5 s with no credential.
- **A running turn picks up the swap.** Measured on 2.1.1 with an api-key
  credential: a replacement made during an 8 s tool call reached the same
  turn's next model request (key A → key B), with no database lock error. The
  turn's private server reads the credential on each request.
- `auth` commands need the turn's `OPENCODE_CONFIG` when the integration is a
  config-defined provider; without it they answer "Integration not found".

Open: whether the ChatGPT backend accepts the delivered token (Phase 0 item 1).

## Phase 0 status (2.1.1, 2026-10-27, before the build)

Answered above: the live JSONL capture, `OPENCODE_CONFIG`, the
`.bin/opencode` winner, model sets, the docs/268 workarounds, the mid-turn
credential swap and import race, `$PWD`, env names, skills and instructions,
MCP tools on the first step (worked around), and the last step's usage (from
the per-turn server). Still open:

1. **Real-account ChatGPT check:** the token accepted on the wire, the v2
   ChatGPT route config (v1's uses `OPENCODE_CONFIG_CONTENT` with the built-in
   `openai` provider and sets `OPENCODE_DISABLE_DEFAULT_PLUGINS=0`, a variable
   v2 no longer has), and its model ids. Needs the user's account.

## Implementation (`@opencode/cli` 2.1.1)

Harness id `opencode2`, display name "OpenCode 2", binary `opencode2`, opt-in
(not in `DEFAULT_HARNESSES`). Key files:

| File | What it holds |
|---|---|
| `session/agents/opencode2/adapter.ts` | The turn: config and env, the per-turn server, the `run --server` client, the synthesized result, interrupt and teardown |
| `session/agents/opencode2/server.ts` | `serve --port 0` start-up, the MCP readiness wait, per-step usage from the message list, compaction, the steering routes |
| `session/agents/opencode2/steering.ts` | Live steering: a steer into the turn's inbox, acknowledged or taken back before the result |
| `session/agents/opencode2/tool-starts.ts` | Tool calls as they start, read from the turn server's event stream |
| `session/agents/opencode2/account.ts` | ChatGPT token delivery into the v2 database |
| `session/agents/opencode2/opencode2-tool-normalizer.ts` | 2.x tool names and arguments onto transcript names |
| `shared/opencode-harness.ts` | `isOpenCodeHarness()` and v2's roots |
| `orchestrator/agents/opencode2/` | Run-params prep and the parallel-sessions prompt |

Shared with v1 without changing v1's behaviour: `shared/opencode-stream.ts`
(now also reads the flat 2.x error line, and `replaceSteps()` takes the
server's per-step usage), `shared/opencode-spawn-shaping.ts` (a `harness`
parameter and `opencode2ModelArg()`), `opencode/turn-files.ts`,
`opencode/subscription-limits.ts`, and the orchestrator's ChatGPT projection
(`openai-account-delivery.ts`, now with a `harness` parameter).

Decisions made during the build:

- **Roots (req 2).** Everything lives under the credential root
  `~/.local/share/opencode2`: `XDG_DATA_HOME=shipit-data`,
  `XDG_STATE_HOME=shipit-state`, `OPENCODE_CONFIG_DIR=shipit-config`, and the
  orchestrator's ChatGPT projection in `shipit-account`, outside the CLI's own
  data root. `XDG_CACHE_HOME` is left alone: every shell command of the turn
  inherits it, and v2's cache subpaths (`npm/`, `skills/`, `bin/rg`) do not
  collide with v1's (`node_modules/`). `OPENCODE_CONFIG_DIR` is used instead
  of `XDG_CONFIG_HOME` for the same reason. v2 runs a config migration on its
  global config dir, so that dir must never be v1's.
- **Tools.** Every turn sets `tools: {question: false, websearch: false}`.
  `run` cancels `question`, and `websearch` asks the user to pick a provider,
  so both fail in a turn with nobody to answer (re-checked on 2.2.5,
  2026-11-10: both are cancelled, and `run` then exits 1). Code Mode's `execute` follows
  the `advanced.codeMode.opencode2` setting, on by default
  ([docs/341-code-mode-setting](../341-code-mode-setting/plan.md)): off adds
  `execute: false` and sets `codemode: false` on every MCP server. A tools-off
  run sets `tools: {"*": false}`; measured on 2.1.1, that sends no tool at
  all, MCP tools included.
- **Credentials through the turn's server.** Without `--server`, `opencode2
  auth` reaches for a shared background service. The adapter runs `auth
  import`, `switch` and `logout` with `--server <the turn's server>`, after the
  server is up and before `run`. It watches the projection during the turn and
  imports a renewal with no gap. The credential id follows the token, so an
  unchanged token needs no command. A non-ChatGPT turn removes ShipIt's
  credential. A logout that fails is kept and retried by every later turn,
  and no `auth` output is ever logged, because an import failure can echo
  the token.
- **Tool calls show when they start.** `run --format json` prints a
  `tool_use` line only on `session.tool.success`/`failed`, so a call that runs
  for minutes was invisible until it ended. Before `run`, the adapter opens
  `GET /api/event?types=session.tool.input.started&types=session.tool.called`
  on the turn's server (2.2.5: `input.started` carries the tool name,
  `called` the parsed input, and both carry the same `id` that `run` later
  prints as `part.id`). A `called` for the turn's session posts the
  `tool_use` block; the later stdout line then posts only the result. Starts
  are held until `run`'s first line names the session, so `agent_init` goes
  first and a subagent's calls are dropped. A call with no start seen (the
  stream failed, or the start lost a race with the completion) still gets
  both halves at completion, as before. Text written before a call ends only
  after the call starts (`session.text.ended` follows `session.tool.called`),
  and `run` prints text once it has ended, so the stream also takes
  `session.text.started`/`ended` and a start waits until stdout has printed
  the session's open text (counted per `assistantMessageID`, which is stdout's
  `part.messageID`). Text that ends empty, or a printed `step_finish`, stops
  the wait.
- **Background subagents keep the turn open** (2.2.5, probed 2026-11-11).
  `subagent` with `background: true` returns a launch note at once
  (`metadata.metadata.status: "running"`, the child `sessionID`), and `run`
  exits as soon as the parent goes idle, which used to tear the server down
  and kill the subagent with it. Now, when `run` exits cleanly with a
  background subagent still running, the adapter keeps the server and polls
  the turn's messages (`background-subagents.ts`). The report arrives as a
  `synthetic` message (`metadata.source: "subagent"`, `childID`, `state`);
  it goes to the card as `agent_self_wake`, the same retirement Claude's
  background agents use. The shared launch-note check
  (`isBackgroundLaunchAck`) knows OpenCode 2's wording, so the card reads
  *running · background* until then. The server resumes the parent on its
  own; its finished messages are fed through the same path as `run`'s lines,
  and the turn ends on the next `idle` message once no subagent is left. A
  turn that ends any other way (stop, error, stall) marks the remaining ones
  *stopped*. A **resumed** child (`subagent` with an earlier call's
  `sessionID`) keeps its session id, so the adapter keeps one entry per
  launch, with the `messageID` that made it. A report retires the oldest
  launch of its child whose message comes before the report in the turn's
  list (a launch that fell out of the listed window counts as older, and is
  taken as done once a later listed launch of its child reports). The first
  run's report then cannot close the resumed launch and end
  the turn while the child still works (seen in production 2026-11-14), and
  each report lands on the card of the launch it answers. Background **shell** commands still end with the turn; waiting
  for them would hold a dev server's turn open until the stall limit, so the
  agent is told instead (`agents/opencode2/system-prompt.md`). The shared
  prompt says a background command needs no wait "unless ShipIt tells you
  this turn's process exits when your message ends", and Claude's per-turn
  `ONE_SHOT_TURN_NOTE` reaches only harnesses that start their own turns.
- **A subagent's own work fills its Work tab** (2.2.5, probed 2026-11-11).
  A subagent runs in a child session that `run` never prints. The tool-start
  stream also takes `session.tool.progress`, whose `metadata` on a
  `subagent` call is `{sessionID: <child>, status: "running"}` as the child
  starts. `subagent-work.ts` then reads the child's messages about once a
  second and posts its text and calls with `parentToolUseId` set to the
  launching call, which the orchestrator files under that call as it does
  for Claude. A call appears once it is `running` (its input is whole), its
  result once it is `completed` or `error`; text appears once its message is
  done or another part follows it. The child gets one last read when its
  call returns (foreground) or its report arrives (background), and every
  child before the turn's result. A call whose progress event was missed is
  still read once, from the child id in its result's metadata. A call that
  resumes a child is added to the child's entry, which keeps what was already
  shown. A resume adds a user message to the child session, so each message
  goes under the call whose prompt it follows: the first run's last steps stay
  on the first card even when one read sees both runs, and the first call's
  late "done" no longer ends the resumed one. Child reads
  write no server log line, so they do not feed the stall check either.
- **Compaction.** The run that compacts starts the server, then `POST
  /api/session/{id}/model` (compaction otherwise runs on the session's last
  model, which this run's config may not declare), then `POST /compact`, then
  polls the compaction message until it is `completed` or `failed`.
- **Automatic compaction and the window.** OpenCode 2 also compacts by itself
  once the context passes `window − max(15% of window, 16K)`. A model with no
  declared window counts as 200K, so it compacted near 170K even on a 1M model.
  The config therefore declares `limit: { context, output: 32000 }` from the
  catalogue window for every model, on the API-key and Claude-account routes
  (`opencode2Limit` in `shared/opencode-spawn-shaping.ts`); the binary ignores
  a `limit` without `output`, and 32K is its own default. Measured on 2.2.5,
  all 45 non-Claude API-key rows reported 200K before this. On the ChatGPT
  route the config declares the catalogue window with output 128K and no
  `input`: the binary's `openai-context-caps` rule, which runs for an `oauth`
  login with method `chatgpt-browser` (ShipIt's import), caps input at 272K
  for GPT-6 and earlier and 500K for GPT-6.1 and later. The old fixed
  `input: 272000` hid the 500K cap. A turn without that login does not run
  (`account.sync` failure ends it), so the cap is always in force; without
  it, OpenCode's own list reports 922K input. OpenCode 1 keeps the fixed
  400K / 272K limit.
- **Session naming** uses `run --standalone`: naming starts no MCP server, so
  the race cannot occur. On the ChatGPT route it imports the token with
  `auth import` / `switch --standalone` into a throwaway root first.
- **OpenCode 1's own prompt is unchanged** (req 2). The other four backends'
  prompts now name `opencode2` among the CLIs not to run directly.
- **Req 5 on a default install.** `opencode2` sits before `opencode` in
  `HARNESSES`. Three sites took the first harness that lists a model,
  installed or not: `agentIdForModel` (shared), the WebSocket connect, and the
  client's `agentIdForModel`. With OpenCode 2 opt-in, they would have named a
  harness the install lacks. They now prefer an installed owner. As a result,
  `harnessForNativeService("opencode")` returns `opencode2`. Its callers ask
  only about services with an account sign-in, and Zen has none.

Verified against the real 2.1.1 binary through the adapter and a mock
provider (the scratch harness is not committed): a text turn with an MCP tool
on the first step, and its usage; a tool turn (`shell` → Bash, `part.id` as
the call id, both steps counted); a 401 as an error result; compaction; an
interrupt that leaves no server behind; an image read by `read` reaching the
model; `anthropic-messages` reaching `<base>/v1/messages` with `x-api-key`;
`openai-responses` reaching `<base>/v1/responses`; and the ChatGPT route. With
a fake token, the import made the credential active, the request reached the
ChatGPT backend, which refused the token, and the adapter raised
`auth_required`. The installer was run for real for `opencode`, `opencode2`
and both: with both, `opencode` reports 1.19.0 and `opencode2` reports 2.1.1.

Not yet verified: the real-account ChatGPT turn, a dogfood turn per auth mode,
`shipit agent run` in both directions, and the depth-0 review probe. A new
process reads the previous turn's prompt cache (probed 2026-11-12 on 2.2.5,
[docs/333 plan, "Verify first" 1c](../333-idle-compaction/plan.md#1c-across-processes-on-opencode-2--warm)),
so idle compaction covers OpenCode 2.

## Live steering (req 6, planning#707)

**Probed on 2.2.5** (2026-11-10), through `serve` + `run --server` as the
adapter runs them, against a mock OpenAI-compatible provider whose first
request answers after 6 s:

- `POST /api/session/{id}/prompt` with `{text, delivery: "steer"}` admits the
  text into the session's inbox (`GET /api/session/{id}/inbox`). The running
  turn takes it at the next step boundary: the model's next request ends with
  it as a user message, after the tool result or after a final text step.
  A final text step does not end the turn while a steer waits; `run --server`
  runs the extra step, then exits 0. The message list keeps the order: prompt,
  assistant, steer, assistant, `idle`.
- With `resume: false`, a steer into a busy turn behaves the same. Into an
  idle session it stays in the inbox and starts nothing. Without it, it would
  start a run that no client follows.
- The inbox is durable: an item is still there for the next server on the
  same data root, and the session's next turn reads it first, before its own
  prompt. `DELETE /api/session/{id}/inbox/{inboxId}` cancels it (204, also for
  an item already gone).
- The stream has no event for a steered message. The inbox id is the id the
  message keeps.

**Design** (`opencode2/steering.ts`, wired in `opencode2/adapter.ts`):

- `sendUserMessage` holds a steer until the turn's first stream event, which
  means `run` has submitted the turn's prompt, then posts it with `delivery:
  "steer", resume: false`, one at a time in the order sent. A compaction turn
  refuses a steer at once.
- At each `step_start` the adapter reads the inbox. A steer that left it was
  read, so the adapter emits `agent_user_replay`.
- When `run` exits, before the result, every remaining steer is settled. It is
  refused with `agent_steer_rejected`, which puts it back in the
  orchestrator's queue (docs/329-user-steers-every-turn), only when it is known
  not to be in OpenCode: it was never posted, the server refused it, or it was
  still in the inbox and the cancel succeeded. Every other steer is
  acknowledged: one that left the inbox was read, and one whose state cannot
  be read waits in the durable inbox for the next turn. Re-queuing that one
  would run it twice. After a failed cancel the inbox is read again: still
  there, the next turn reads it; gone or unreadable, it is re-queued, since
  running it twice is better than losing it. A malformed inbox answer counts
  as unreadable, not as empty. A steer that arrives after the turn's
  end is refused at once.
- The usage reader counts back to the turn's own prompt and skips the user
  messages that are this turn's steers. Before, it stopped at the newest user
  message, so the steps before a steer would have been lost.
- **The result goes out right before `done`**, after the server is gone and
  the subscription-limits reading has finished (up to 2 s on the ChatGPT
  route). With steering on, the orchestrator ends the turn at its result and
  drains the queue then, and a turn it drained used to take the session's
  process as resident until `done`, so a gap between the two handed that
  turn's prompt to a process that was shutting down. Since then
  `processEndsWithTurn` keeps the next turn off a finished process, for
  OpenCode 2 and Codex (docs/329-user-steers-every-turn, "Known limits of
  Part 1").

Known limit: a post the server admitted but did not answer within the request
timeout counts as refused, so that steer can run twice (now and at the next
turn).

Verified through the real adapter and the 2.2.5 binary on the mock: a steer
sent 2 s into a tool turn reached the model's second request, was
acknowledged, and both steps were counted; a steer that arrived as a one-step
turn ended was refused before the result, and the resumed session's next turn
did not see it.

## Attach-to-server: deferred

docs/266 deferred an attach-to-server adapter (a resident server plus an HTTP
client) as its own design task, and v2's server API is its natural target.
It is not ready: the adapter would depend on experimental routes and on an
event stream with no replay, with no written compatibility promise. Revisit
when one of these holds — the spec version reaches 1.0, `session.wait` and
`session.log` leave `/api/experimental/`, or `/api/info` reports an API
version (#55705). That work gets its own docs folder and requirements.
