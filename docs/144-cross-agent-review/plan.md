---
description: Globally-gated `shipit agent` CLI primitive that lets the primary agent spawn any other registered agent with any prompt and get its output back as text. The call blocks, but the run outlives it and stays re-readable. Review is the first consumer.
issue: planning#39
---

# 144 — Sub-agent spawning (cross-agent delegation)

The requirements for the limit on runs are in [`requirements.md`](./requirements.md);
the rest of the feature predates requirements discipline.

> **Reconnect invariant:** the in-flight `sub_agent_spawn` chip is transient
> client state. The client clears it whenever the session WebSocket disconnects,
> then queues any replayed spawn marker until HTTP history has rehydrated. A
> consult that finished while the browser was away therefore leaves only its
> persisted, correctly interleaved terminal card; one still running restores
> the chip against the current transcript instead of retaining a stale footer.
>
> **planning#280 supersedes the chip as the in-flight surface.** The consult card is
> now created `pending` at spawn time and patched to its terminal status on
> completion, so an in-flight consult is durable — it survives a session switch,
> a reload, and a container restart. See §7a; the chip remains only as live
> activity in the moments before the card exists.

## Summary

Today a session is locked to a single agent for life (docs/138). That gives
us clean credential isolation, predictable commit attribution, and a
coherent post-turn flow — but it also means a user who codes with Claude
cannot get a second opinion from Codex (or hand a self-contained sub-task to
a different model) without spinning up a separate session, re-cloning,
re-explaining context, and round-tripping the result themselves.

This doc proposes keeping the primary-agent pin exactly as it is, and adding
a **generic, one-shot sub-agent primitive**: the primary agent can spawn
*any* registered agent with *any* prompt and get that agent's final output
back **as text**, synchronously, within the same turn. The spawned agent
never becomes the session's agent — it runs as a parallel subprocess,
returns its text, and goes away.

The primary invokes it through a **`shipit agent` CLI command**, the same
brokered-shim surface as `shipit issue` and `shipit session create`. The
primary does not need to know how to drive `claude` vs `codex`, which flags
each takes, or how to parse their output — it runs one command and reads
text from stdout. The CLI brokers to the orchestrator, which spawns the
sub-agent subprocess in the session worker and streams the result back.

**Review is the first consumer of this primitive, not the primitive
itself.** "Get a second opinion from Codex on this diff" is just *spawn the
codex agent with a review-shaped prompt that includes the diff, and read
its text back.* Nothing about the core primitive is review-specific. Other
consumers (delegate a self-contained refactor, ask a different model to
explain a subsystem, generate test fixtures) compose the same way.

The whole feature is gated behind a single global setting (`enableSubAgents`,
default on). Sessions belonging to users who have turned it off behave
exactly like docs/138 today — no CLI subcommand wired, no credentials
provisioned, no behavior change.

### v0 scope and the read-only decision

**v0 deliberately ships without a hard read-only sandbox.** The spawned
agent runs **full-capability** — it can read, write, and run shell, exactly
like a normal agent in its container. When the caller wants the sub-agent to
*only* review (or otherwise not mutate the tree), that intent is expressed
**in the prompt**, not enforced by a tool allowlist or filesystem sandbox.

This is a conscious tradeoff: **utility first.** A hard read-only gate
(per-spawn tool allowlist, read-only FS mount, or throwaway-worktree
isolation) is real plumbing, is impossible to enforce uniformly today
(Codex's CLI has no per-spawn tool-restriction flag — see "Future work"),
and would block the feature's broader purpose, which is that a sub-agent may
legitimately do more than review. The accepted consequence: a sub-agent's
writes land in the **shared session workspace** and are committed under the
**primary's** turn (post-turn flow attributes them to the pinned agent, per
docs/138). For v0 that is fine — file writes stay attributed to the pinned
agent either way, and the user opted into the feature.

Hard isolation (so a "read-only" spawn genuinely cannot write, and a
write-capable spawn lands in an isolated worktree whose diff the primary
chooses to apply) is documented as **future work**, not built in v0.

## Motivation

Different model families have different strengths on different code. Users
already consult a second model manually — they paste a diff into another
tool and ask "what did I miss?" — and the principle (§1, §2 of CLAUDE.md) is
that the workflow should happen inside ShipIt instead of routing them out.

But review is only the most obvious case. The deeper point: a session is
pinned to one agent for good reasons, yet a pinned session should still be
able to *consult* or *delegate to* another agent for a bounded, one-shot
sub-task without surrendering the pin. Designing the primitive narrowly
around review would bake in a rigid system that we'd have to re-open the
moment the first non-review use case shows up. So the primitive is generic;
review is layered on top as a prompt + (optional) output renderer.

The current pin (docs/138) is the right default: it makes the session
legible. This primitive doesn't change the pin — it adds a "spawn a helper"
affordance the pinned agent drives.

## Non-goals

- **Per-turn agent switching.** Alternating agents turn-by-turn breaks
  commit attribution, post-turn auto-push, the chat history's mental model,
  and the guarantees docs/138 was built to provide. Pin one. The other is a
  spawned helper, not a co-driver.
- **A hard read-only sandbox in v0.** See "v0 scope" above and "Future
  work" below. v0 shapes sub-agent behavior by prompt, not by enforcement.
- **A second persistent agent slot on the worker.** The existing
  `/agent/start` slot stays single-occupant. The sub-agent runs through a
  *different* worker endpoint (`/agent/spawn`) that spawns a plain
  subprocess, outside the slot machinery, and exits when done.
- **Multi-level recursion.** A spawned sub-agent is not meant to spawn
  another sub-agent; depth is capped at 1 by a best-effort guard (§3), with
  the limit on runs in progress (§5) as the forgery-resistant backstop. Deep agent trees /
  orchestration graphs are out of scope.
- **A slash command.** The primary agent recognizes the user saying "review
  with codex" / "ask claude to draft the migration" and runs the `shipit
  agent` command itself. A `/spawn` command would duplicate the
  natural-language path with a parallel command surface, contrary to
  CLAUDE.md §5.
- **Replacing the existing intra-agent review (docs/125).** That stays. When
  the user wants the *primary* to review (cheaper, same context), they still
  get it. Spawning a different agent is opt-in for when they want another
  model's eyes or hands.

## Current architectural constraints

Confirmed by reading the code, not extrapolated:

- **Per-session credential isolation (docs/138).** A Claude session's
  container never has `.codex` on disk, and a Codex session never has
  `.claude`. `provisionAgentCredentials()` (`session-credentials.ts`) is
  *write-once* on first turn, copying only the pinned agent's subtree. A
  cross-provider spawn is the only thing that puts the other agent's creds
  on disk, and only transiently (§4).
- **Provider-account routing (docs/150/153).** Credentials are no longer a
  single flat root per agent. `providerAccountManager.selectRouteForTurn(agentId)`
  resolves the active account; `provisionProviderAccountCredentials(credentialsRoot,
  sessionId, agentId, accountId)` copies from
  `providerAccountCredentialRoot(...)`. The flat root holds legacy-alias
  symlinks and is **not** the freshest source for a multi-account user. The
  sub-agent's creds must be provisioned from its *resolved account root*, not
  the flat root (§4).
- **One agent process per worker slot.** `session-worker.ts` returns 409 on
  a second `/agent/start` while `this.agent` is non-null. The sub-agent
  therefore cannot share the slot — it spawns as a parallel subprocess
  through a new endpoint that doesn't touch `this.agent`.
- **One agent slot per runner, SSE has no agent identifier.**
  `ContainerSessionRunner` has a single `_agent: ProxyAgentProcess | null`
  and the SSE event handler routes everything onto that field. Critical
  consequence: the sub-agent must NOT emit events into that SSE stream, or it
  will corrupt the primary's accumulators. The subprocess approach (§3)
  sidesteps this by returning the sub-agent's output synchronously over HTTP,
  not over SSE.
- **`set_agent` is locked after pinning.** `index.ts` rejects a switch to a
  different agent once `agentPinned` is set. This stays — spawning a
  sub-agent does not change the pin.
- **`shipit` is a brokered shim, not the raw CLI.** Existing subcommands
  (`shipit issue`, `shipit session create`) run inside the container and POST
  to the **session worker** on localhost (`http://127.0.0.1:9100/agent-ops/*`);
  the shim itself carries **no** session id. The worker's `/agent-ops/*`
  broker (`agent-ops-routes.ts` → `orchestrator-client.ts`) injects the
  **trusted `SESSION_ID`** env — set on the container by
  `container-lifecycle.ts:buildEnv`, and the env name is `SESSION_ID`, not
  `SHIPIT_SESSION_ID` — and relays to the orchestrator's session-scoped
  routes. That worker broker is the security chokepoint: it is what prevents
  the agent from naming a *different* session. `shipit agent` is a new
  subcommand on that same surface — which is why it needs no MCP bridge and
  no per-call nonce: the worker broker is already an authenticated,
  session-scoped channel.

## Design

Nine pieces. The first two are the new surface (CLI command + orchestrator
brokering); §3–§8 are how each load-bearing concern (credentials, output,
caps, recursion, attribution, mode) settles under it; §9 is the re-read path
added by planning#247 once the primitive had shipped and met real consult
durations.

### 1. Global setting: `enableSubAgents`

A single user-level setting in the existing settings store, default
**false**. Surfaced in the settings panel under a heading like "Multi-agent
sessions" with copy explaining: *"Allow the agent in a session to spawn
another agent for a one-shot sub-task (e.g. a second-opinion review). The
spawned agent runs with full tool access and its work is committed under
your session's agent. Enabling this means a session container can briefly
hold credentials for both agents."*

When the setting is **off** (default):

- The `shipit agent` subcommand returns an error: *"Sub-agents are disabled.
  Enable them in Settings → Multi-agent sessions."* — so a primary that
  tries it gets a clear, actionable tool result rather than a silent failure.
- No credentials beyond the pinned agent's subtree are ever provisioned.
- No behavior change vs today for the user.

When the setting is **on**:

- `shipit agent run` works, subject to the authorization checks in §3.
- Credential provisioning fires lazily on the first cross-provider spawn (§4).

The setting is checked at the orchestrator on **every** `shipit agent`
invocation (not cached at session boot), so toggling it off mid-session
takes effect on the next spawn attempt.

### 2. The `shipit agent` CLI command

The primary's entire interface to the primitive. It abstracts away which
underlying CLI runs and how it's invoked.

```
shipit agent run --agent <agentId> --prompt-file - [--model M] [--json]
shipit agent result [RUN-ID] [--json]
```

- **`--agent <agentId>`** — the agent to spawn (`claude`, `codex`, …). May
  be the *same* provider as the primary (a fresh-context helper) or a
  *different* one (cross-agent). Same-provider spawns need no extra
  credentials; cross-provider spawns trigger §4.
- **`--prompt-file -`** — the prompt is read from **stdin** (heredoc style,
  consistent with `shipit issue comment --body-file -`). The caller puts
  *all* context it wants the sub-agent to have into this prompt: the task,
  any diff (`git diff`), file references, focus hints. There is no separate
  `scope`/`diff` parameter — the prompt is the single context channel, which
  is what makes the primitive generic rather than review-shaped.
- **Output:** the sub-agent's **final assistant message**, written to
  **stdout** as plain text. Exit code `0` on success; non-zero with a
  message on stderr for errors (disabled, unknown agent, cap exceeded,
  crash, timeout, cancel).
- **Blocking:** the command blocks until the sub-agent exits. The primary's
  CLI sees it as a long-running shell command, so no MCP-tool-timeout concern
  applies the way it would for an MCP tool. The primary continues its turn
  with the text in hand.

  *Superseded in part by planning#247 (docs/236).* This bullet originally carried a
  "typically 30–120s" estimate; that was a pre-ship guess, and the repo's own
  history contradicts it — the wall-clock cap was raised from 5 to 30 minutes
  five days after this design landed because real consults (audits, large-diff
  reviews, generation) routinely ran past five minutes. The figure is now
  stated non-numerically everywhere ("routinely many minutes, up to the
  30-minute cap"); grounding it in a real distribution is possible (the
  `usage` table stores `duration_ms` per consult against `sub_agent_id`) but
  has not been done. The practical consequence is §3's *survives the caller*
  contract below: a blocking call that outlives the caller's foreground shell
  cap is the normal case, not an edge case.

The user-facing invocation stays natural language: "review this with Codex",
"ask Claude to draft the migration script". The primary recognizes the
intent, assembles the prompt, runs `shipit agent run`, and acts on the text.
No slash command, no UI button (CLAUDE.md §5).

`shipit agent` is **agent-facing platform behavior**, so when this ships it
needs a doc in `src/server/shipit-docs/` (e.g. `agent.md`) describing the
command, baked into the worker image at `/shipit-docs/`. (Not added now —
shipit-docs describe *shipped* behavior.)

### 3. Worker broker + subprocess execution model

`shipit agent` brokers through the **session worker** like every other
`shipit` subcommand; the worker injects the trusted `SESSION_ID` and relays
to the orchestrator, which owns the lifecycle and the guards. No MCP bridge,
no per-call nonce — the worker broker is already the authenticated,
session-scoped channel the old `REVIEW_ID` mechanism was reconstructing.

Flow:

1. **Shim → worker broker.** The shim POSTs `{ agentId, prompt, depth }` to
   the worker on localhost (`POST http://127.0.0.1:9100/agent-ops/agent/spawn`).
   The shim carries **no** session id — it reads its own inherited
   `SHIPIT_AGENT_DEPTH` env (absent ⇒ `0`, i.e. a primary) and forwards it as
   `depth`; that is the **only** way the recursion guard downstream can see
   the caller's depth, since the orchestrator runs in a different process and
   never sees the calling subprocess's env.
2. **Worker broker → orchestrator.** `agent-ops-routes.ts` injects the
   trusted `SESSION_ID` (the agent cannot name a different session) and
   relays to the orchestrator's session-scoped route
   (`POST /api/sessions/:id/agent/spawn`), forwarding `agentId`, `prompt`,
   and `depth`.
3. **Orchestrator authorization** (`services/sub-agent.ts`):
   - `enableSubAgents` is on (§1).
   - `agentId` is registered and authed
     (`agentRegistry.get(agentId)?.authConfigured === true`; call
     `agentRegistry.refreshAuth(agentId)` first to re-probe).
   - The session is pinned (`agent_pinned === true`) — a pre-pin session has
     no primary identity.
   - **Recursion depth (best-effort).** The forwarded `depth` is `0`. A
     non-zero `depth` means the caller is itself a spawned sub-agent and the
     call is rejected (*"Sub-agents cannot spawn further sub-agents."*). This
     is the generic replacement for the old "reviewers can't review" rule and
     stops a *well-behaved* sub-agent from recursing. It is **not** a
     forgery-resistant boundary: `depth` rides in the request body, and a v0
     full-capability sub-agent with shell access can override its inherited
     `SHIPIT_AGENT_DEPTH` (e.g. `SHIPIT_AGENT_DEPTH=0 shipit agent run …`) or
     POST the localhost worker directly with `{"depth":0}`. The worker can't
     close this in v0 — it's a single long-lived process, so it has no trusted
     view of an arbitrary calling subprocess's env (unlike `SESSION_ID`, which
     it injects). The actual forgery-resistant bound on fan-out is the
     **limit on runs in progress (§5)**, which the next check enforces: the
     orchestrator counts it against the runner that the worker-injected
     `SESSION_ID` resolves to, so *every* run in the session — including any a
     sub-agent forges its way into — holds a slot of the same limit for as long
     as it runs. Worktree isolation (Future work) is what
     would let a later version make depth itself enforceable.
   - Runs in progress (§5) below the limit.
4. **Credential provisioning (§4)** runs synchronously for a cross-provider
   spawn, before the subprocess starts.
5. **Orchestrator → worker spawn.** `POST /agent/spawn` on the session
   worker. Body: `{ agentId, prompt, spawnId }`. The handler **reuses the
   existing per-agent adapter** (`ClaudeAdapter` / `CodexAdapter`) — it must,
   because Codex's `app-server` requires JSON-RPC handshake and event parsing
   that lives in the adapter. It instantiates a **fresh** adapter, **stamps
   `SHIPIT_AGENT_DEPTH = <caller depth> + 1` on the subprocess env** (so the
   sub-agent's own `shipit agent` calls forward a non-zero depth and are
   rejected at step 3), wires the adapter's events into a **local result
   accumulator** instead of the broadcast SSE, runs to completion, and
   returns the accumulated final text synchronously. The slot (`this.agent`)
   is untouched. **This is a meaningful new code path, not a drop-in reuse**
   — naming it honestly so the implementer scopes correctly. (`spawnId` is an
   orchestrator-internal handle for tracking and cancellation, not an
   authorization token.)
6. **Worker → orchestrator → worker broker → shim stdout.** The text flows
   back up the synchronous chain and out the CLI's stdout.

- **No SSE involvement.** The sub-agent's output flows through the
  synchronous HTTP response, not the SSE channel that feeds the runner's
  `_agent`. Therefore: no `_agent` swap, no drain, no `activeInvocation`
  flag, no sub-agent field on the runner, no queue.
- **Concurrency.** Two CLI processes alive concurrently during the spawn
  window: the primary (blocked on the `shipit agent` shell call) and the
  sub-agent (active). Peak memory cost ≈ +500MB–1GB RSS for typical
  Claude/Codex runs. **Container sizing must be confirmed against this floor
  before shipping** — see Touchpoints.
- **Multi-session isolation is free.** Each `shipit agent` call is its own
  request/response with its own subprocess and its own synchronous result.
  Two sessions spawning simultaneously share nothing — there's no per-review
  buffer to key, which is the other thing the old `REVIEW_ID` mechanism was
  for.
- **Crash handling.** Subprocess exits non-zero → the orchestrator returns
  an error; the CLI exits non-zero with the message; the primary sees it and
  can react. Credential wipe (§4) fires in `finally` regardless.
- **A failed run carries its reason.** `runAgentToCompletion` keeps the exit
  code and a 300-character tail of the harness's stderr (the adapters' `log`
  events from a `…stderr` source). `describeSubAgentFailure`
  (`shared/sub-agent-run.ts`) makes one line from the message, the exit code
  and the tail. That line is in the worker's `worker done` log, in the
  orchestrator's `finished` log, in the card's `statusDetail` (so
  `shipit agent result` prints it again), and on the stderr of
  `shipit agent run`.
  - **Redaction.** `shared/redacted-tail.ts` keeps the stderr lines as the
    adapter gave them and redacts all of the kept text with `redactCredentials`
    one time, when the run ends: the redaction comes before the white space is
    removed and before the 300-character cut. A text with a part removed cannot
    be redacted by shape: the cut can go through a credential, and it changes
    which quotes are a pair in all the text after it. So the budget is 256,000
    characters, and of a longer stderr, or of one from which the emitter
    removed a line, nothing is shown (the line then says
    `[not shown: too long for a safe redaction]`). `describeSubAgentFailure`
    redacts and bounds its input again, because a result can come from a
    worker. The `error` that the account failover reads stays as the harness
    gave it; the copies of `error` and `stderrTail` in the answer to the CLI
    are redacted.
  - **Whole lines.** The redaction is sound only if each emission is a whole
    line: a credential in two emissions has no shape. Every process that
    `runAgentToCompletion` runs emits stderr as lines. The Codex adapter
    emitted trimmed pipe chunks before; it now uses
    `session/agents/stderr-lines.ts`, one for each process:
    - a text with no line end is given after 250 ms of quiet (a prompt waits
      with no line end), when the process closes, and when the adapter is
      killed (the time limit of a run reads the tail directly after the kill;
      what a killed process writes after that is not logged);
    - the auth check runs on each given line, after its `log`, so a text with
      no line end raises `auth_required` up to 250 ms later than before;
    - a line longer than 64,000 characters is removed, not cut: the logs get
      `STDERR_TEXT_REMOVED` in its place, which makes the tail show nothing,
      and the auth check still reads the removed text.

    **Known limits.** The redaction reads the lines as the adapters give
    them: each adapter trims a line, and the Claude adapter removes ANSI
    sequences. A credential whose shape needs the removed characters is not
    found (that is true for every reader of these logs). A text with no line
    end that is younger than 250 ms when
    the adapter reports an `error` is not in that run's tail. The resident
    Claude process (`StreamingClaudeProcess`, used only for primary turns with
    `useStreaming`) still emits chunks, and the primary turn's tail
    (`agent-stderr-tail.ts`) cuts its buffer before it redacts, so that tail
    can still show a part of a credential. A sub-agent run uses neither.
  - **`auth_required`.** An adapter that finds no credential emits it inside
    `run()` and starts no process, so no `done` follows; such a run used to wait
    for the wall-clock cap. Each caller starts the adapter through
    `handle.start(() => agent.run(…))`, and an `auth_required` in that call ends
    the run at once (as `cancelled` if the caller cancelled it before). From a
    live process the event does **not** end the run:
    the Codex adapter emits it for any stderr line with "api key" in it, and a
    result can follow whose error the account failover must read. If the
    process then exits with no result, the run is an `error` that names the
    credential, also when the exit code is 0 (the Claude adapter does not pass
    on the result of an auth failure).
- **Cancel handling.** *Superseded 2026-08-31 — see §8.* Cancelling the
  primary's turn does **not** cancel the sub-agent running on its behalf, and
  the `POST /agent/cancel` primitive this bullet described is gone. A spawn ends
  only on its own wall-clock cap or when the container goes away; either way the
  exit triggers the credential wipe and the `shipit agent` command exits
  non-zero, with the card's `statusDetail` naming which of the two it was.
- **The run survives the caller (planning#247).** A caller that merely goes away
  is not a cancel either: when the shim
  process dies — overwhelmingly because the calling agent's foreground shell
  tool hit its cap and SIGTERMed it (10 min in Claude Code, well under the
  30-minute consult cap) — the spawn is **not** cancelled. The orchestrator
  route keeps awaiting the subprocess, the run finishes server-side, and it
  persists its consult card exactly as it would have. Deliberately so:
  discarding a long, expensive consult to avoid a card the caller didn't read
  is worse than making the result recoverable, which is what
  `shipit agent result` (§9) is for. Two consequences follow, and both are
  built: the shim must not die *silently* (`onTerminationSignal` prints where
  the output will be), and every run must be nameable (`spawnId` on stderr),
  because a UI holding a card from a run the agent never saw is otherwise
  indistinguishable from the two copies disagreeing. Guidance for callers —
  launch anything review-sized in the background — lives in
  `shipit-docs/agent.md` and in both agents' always-loaded system prompts.

### 4. Lazy, scoped, post-spawn-wiped cross-agent credentials

Every provisioned spawn — cross-provider or not — gets credentials of its own,
in a home of its own.

- **Lazy.** A sub-agent's credentials are provisioned *only* on a `shipit agent`
  invocation, which only fires if the setting is on AND the primary chose to
  spawn. Pre-invocation, docs/138 isolation holds exactly.
- **Just-in-time, account-correct, one private home for each spawn.**
  `runSubAgent` resolves the sub-agent's provider-account route first, then
  `provisionSubAgentSpawnHome(credentialsRoot, sessionId, spawnId, subAgentId,
  accountId)` copies `AGENT_CREDENTIAL_PATHS[subAgentId]` from *that account's*
  root — the flat root only for the legacy no-account fallback, which is **not**
  the freshest source for a multi-account user — into
  `<credentialsRoot>/sessions/<id>/sub-agent-homes/<spawnId>`. The spawn request
  carries the container path of that home as `homeDir`, and each adapter prefers
  it over its own home. The session's own subtree is never written: not the
  pinned agent's (docs/138 §"write-once"), and not another harness's.
- **Copied off the event loop, outside the session.** An account's directory can
  hold thousands of files: one start of the Codex app-server puts a plugin
  catalogue of about 5,900 files (120 MB) in `.codex/.tmp/plugins`. The home is
  therefore built with async file calls in `<credentialsRoot>/sub-agent-staging/<id>`,
  which no session can reach, is given to the session's user there, and moves in
  with one rename. In the same tick as the rename, the code checks that the
  session still has its directory and that the credentials were not revoked
  during the copy. The catalogue is copied and not left out, because Codex
  downloads it from GitHub again at each start in a home without it. A release
  takes the home out of the session with a rename to the same directory, and
  deletes it there off the event loop. A copy or a delete that
  an orchestrator restart cut off is removed at the next start
  (`sweepCredentialStaging`). The OpenCode account projection is a few files and
  is still written in place.
- **A session's own copy is made the same way.** `provisionAgentCredentials` and
  `provisionProviderAccountCredentials` fill a staging directory, then move its
  entries in, one tick for the credentials and the account record together. The
  session's conversation state stays where it is. In both kinds of copy, the
  token files are read only in that tick, because a new sign-in can replace them
  during the copy.
- **The run is registered before its home is prepared.** The copy runs in the
  spawn request's `prepareHome`, so the idle enforcer does not reclaim the
  runner under it, and a forced teardown aborts it.
- **A Claude spawn runs under the managed settings.** `buildSubAgentRunParams`
  passes `--settings /etc/shipit/managed-settings.json`, as a main turn does, so
  the deny list (docs/097-explicit-session-agent-permissions) and the
  branch-block hook apply to it. A sandbox session's `shipit agent run` spawn
  carries `sandbox`, so the hook's sandbox exemption (docs/211) holds for it as
  for its parent. Session-naming and PR-description spawns (`non-turn-work.ts`)
  do not carry it: they have no reason to move a branch. The
  Stop hook stays quiet: a spawn sets no `autoCreatePr`, so
  `SHIPIT_AUTO_CREATE_PR` is unset. A tools-off spawn still has no tools
  (measured with Claude Code 2.1.300). The post-merge destructive-git guard
  (`SHIPIT_GUARD_DESTRUCTIVE_GIT`) is not passed to a spawn.
- **Token-sync-back before delete.** If the CLI rotated its OAuth refresh token
  during the run (docs/142), the new token lives in the spawn home.
  `releaseSubAgentSpawnHome` publishes it to the root the home's
  `.shipit-spawn-home.json` names — the root it was provisioned from, never a
  caller-supplied account — and only then deletes the home. A rotation that can
  be neither published nor quarantined keeps the home, and the next container
  create tries again (`sweepSubAgentSpawnHomes`).
- **A home is provisioned once.** `provisionSubAgentSpawnHome` empties its
  target first, so a second provision of a kept home would delete the only
  copy of that rotation. An account-failover attempt therefore gets a home of
  its own, `sub-agent-homes/<spawnId>-<attempt>`.
- **Deleted when the run settles.** The release runs in a `finally` once the
  run has an outcome (success, failure, crash, timeout or cancel), and before
  each account-failover attempt. The worker has signalled the CLI by then; its
  exit is not awaited. A home orphaned by an orchestrator restart is released
  at the next container create (`sweepSubAgentSpawnHomes`).
- **Revocation.** A spawn home sets no session account marker, so its
  provenance file is the only record of what it holds, and both revocation
  paths read it (`removeSubAgentSpawnHomesOf`, no sync-back). Disconnecting an
  account, or signing out of a provider (`revokeRecordedAccountCopies`,
  `services/settings.ts`), removes the homes provisioned from those accounts
  in every session. When an agent becomes unrunnable (`AgentRegistry` emits
  `sign-out` for `agentX`), the orchestrator removes, in every session where
  `agentX` is *not* the pinned agent, the homes provisioned for `agentX` and
  any `agentX` subtree an older build left in the session's own directory. A
  run still in flight loses its home and can fail; one that is still being
  prepared stops, and its card names the reason.

**Why not one subtree for each (session, harness).** That was the design for
cross-provider spawns until 2026-10-13: they borrowed the session's subtree for
that harness, with a ledger of holders so that only the last release wiped it
(planning#572 records the half that ledger did not fix). Same-harness spawns had
left it on 2026-08-22, when a borrow replaced the live primary's token. That
code is deleted; docs/260-turn-level-account-routing §4b keeps its history. Two
consults of one harness at one moment are routine, and
a shared home fails them in two ways, both reproduced with three Codex consults
started at one moment:

- **Each provision prunes the home under the CLIs already in it.** A provision
  removes everything but conversation state and copies the account's files
  again. Recorded on the deployed build: the second provision deleted the first
  process's `state_5.sqlite` and its `auth.json` 50 ms after that process
  started.
- **The CLIs race to create one set of state.** Codex creates and migrates its
  SQLite state databases at startup, and a provision makes the home new again
  each time. Two processes that start within about 30 ms of each other in such
  a home: one exits with code 1 in 50–200 ms (`failed to initialize sqlite state
  runtime`), or waits 30 s for the other's "state db backfill" and then exits
  the same way. On Codex 0.159.2 and 0.160.1, 16–17 of 30 starts failed in a
  shared new home, and 0 of 30 with a home for each process.

Serialising the starts was the alternative. It needs a signal for "this CLI
finished its startup" for every harness, it makes a consult wait for the turn
or the consult before it, and it leaves two runs on different accounts writing
one token file. A private home needs none of that and was already the
same-harness path.

**The cost: several copies of one account's token.** Three consults on one
account each hold a copy of its refresh token, where the shared subtree held
one file. Codex reloads its auth file before a refresh and skips the refresh
when the file changed, so with one file a second process could see the first
one's rotation; with a copy each it cannot, and a late refresh with the old
token is refused. The shared file never made two refreshes at one moment safe
(the CLI's guard is process-local), and same-harness spawns have had this
exposure since 2026-08-22. A consult's CLI should not refresh at all: the
orchestrator renews a Codex or Claude account's token 45 minutes ahead of
expiry (`agents/*/oauth-refresher.ts`), the Codex CLI refreshes by itself only
in the last 5, and a consult is capped at 30. The exposure is a renewal that
is overdue when the consult starts.

**Local mode is not covered.** `RUNTIME_MODE=local` provisions no home (§8;
OpenCode is the exception), so a spawn there runs in the user's own home and
shares it with the session's turns.

### 5. Caps, cost, attribution

- **Runs in progress (the real fan-out bound).** A session may have
  `MAX_SUB_AGENT_RUNS_IN_PROGRESS` runs in progress at the same time: 16 by
  default, the value of the limit on unfinished child sessions (req 2,
  docs/117), and `SHIPIT_SUB_AGENT_MAX_IN_PROGRESS` on the orchestrator changes
  it. A run holds a slot from admission until `runSubAgent` settles — success,
  error, time limit or cancellation, through its credential cleanup and its
  commit step. A call past the limit returns an error (429) without spawning and
  without a card, and the error tells the caller to wait for a run to finish and
  then try again.

  This is the bound that a sub-agent cannot forge its way past (§3). The
  orchestrator keeps the count (`runsInProgress` in `services/sub-agent.ts`)
  against the runner that the worker-injected `SESSION_ID` resolves to. A
  sub-agent that forges its depth and spawns another holds its own slot while
  it waits for the other, so a chain stops at the limit.

  **It counts the runs the orchestrator is waiting for**, which is not always
  the processes alive in the container. A run whose connection to the worker
  failed frees its slot while its process can go on, and so does every run that
  outlives an orchestrator restart. Both end on their own wall-clock cap. Like
  the child-session limit, this is a brake on an accident and not admission
  control.

  **There is no count for each turn, on purpose (req 1).** v0 allowed 3 runs for
  each turn. A refusal for that count does not clear inside the turn, so a turn
  that nobody interrupts stops there. A refusal for runs in progress clears when
  a run ends, so the agent waits and continues.

  **The limit does not protect a small container (req 3).** A run is a process
  in the session's container and shares its memory with the primary agent; a
  child session has a container of its own.
- **Wall-clock and output-size caps. There is no cost cap.** Wall-clock cap on
  each subprocess (30 min, raised from the initial 5 min because real consults —
  audits, large-diff reviews, generation — routinely overran it; override via
  `SHIPIT_SUB_AGENT_TIMEOUT_MS`); output-size cap on the returned text
  (`DEFAULT_SUB_AGENT_MAX_OUTPUT_CHARS`, 32,000 characters). Hitting either flags
  the result `truncated`. The result's `outputLimitChars` is present only when
  the size cap cut the text, so the CLI's note names the cap that applied; a
  timed-out run has status `timeout`.
- **Recursion cap.** Depth 1 (§3) — a best-effort guard that stops a
  well-behaved sub-agent from recursing; not forgery-resistant in v0 (the
  limit on runs in progress above is what bounds an adversarial sub-agent's
  fan-out).
- **Usage attribution.** `UsageManager` records the sub-agent's cost **and full
  token breakdown** (input/output/cache/context) against `subAgentId`, not the
  runner's pinned `agentId`. The token breakdown is carried back from the spawn
  via the new token fields on `SubAgentRunResult` (`sub-agent-run.ts`) — without
  them only the (often $0, for a subscription backend like Codex) cost landed
  and every token was dropped. Recording is gated on *any* telemetry (cost,
  duration, or tokens), not cost alone, so a $0 Codex consult still records its
  tokens. After recording, `runSubAgent` emits a `usage_update` so the live bill
  (cost pill + cumulative tokens) refreshes the instant the consult finishes —
  the normal turn path emits this from `agent-listeners`, but a consult runs
  outside that path. That `usage_update` is flagged `subAgent: true` so the
  client rolls it into the bill/cumulative totals **without moving the context
  dial** — the dial tracks the *pinned* agent's window, and a one-shot consult
  has its own, smaller one. For the same reason no `turn_usage_update` is emitted
  for a consult, and `getPerTurnUsage` (the dial's per-turn series) excludes
  rows with a `sub_agent_id`. The per-session usage UI surfaces the breakdown as
  a separate row per agent.
- **Subscription-limit attribution.** A consult also draws down the sub-agent's
  *subscription* quota (a separate signal from the dollar/token bill — the limit
  pills, fed by `LimitsRegistry`). Both providers are push-only/event-fed, and a
  spawned agent's `agent_rate_limits` events are confined to the one-shot adapter
  (`runAgentToCompletion` is layer-agnostic — no registry), so they'd otherwise
  be dropped and the pill would stay stale until the next *primary* turn. Fixed
  symmetrically to the token work: `runAgentToCompletion` captures the latest
  `agent_rate_limits` snapshot (last-one-wins) into `SubAgentRunResult.rateLimits`,
  which rides the same worker→orchestrator JSON; `runSubAgent` forwards it via a
  threaded `recordAgentRateLimits(subAgentId, …)` (the same closure the WS turn
  path uses, added to `ApiDeps`), so the consuming agent's pill refreshes.
- **Visible attribution in chat.** The primary's resulting chat message is
  naturally attributed to the primary (it's the primary speaking). The
  orchestrator additionally emits a small inline card — "Consulted Codex" /
  "Delegated to Claude" with timing/cost — anchored where the consult happened,
  so the user sees the spawn happened. Status, not a control surface
  (CLAUDE.md §5). Persisted, not emit-only (§7).

### 6. Output is text; review is an optional renderer

The primitive returns the sub-agent's **answer** as text. (Originally "its
final assistant message"; planning#247 widened this to *every* completed assistant
message joined in order — see §9 — because a multi-message adapter made
"final message" a suffix of the answer.) That is the whole contract. The
primary reads it and does whatever the task needs — summarize it, act on it,
paste suggestions into its own work.

Structured review (the inline review card from docs/125) is now an *optional
layer on top*, not part of the primitive:

- For a review-shaped spawn, the prompt asks the sub-agent to produce its
  findings as text (file + line + comment). The primary relays them into the
  existing review surface, or simply summarizes them in chat.
- If we later want the sub-agent to emit *structured* comments that render
  directly as a review card, we can give it the docs/125 `submit_review_comments`
  MCP tool in the spawn and capture those posts — but that's a review-consumer
  enhancement, **not** a requirement of the spawn primitive, and is out of v0
  scope. The old `submit_diff_review` tool and its bridge/nonce plumbing are
  dropped from this design entirely.

### 7. Chat surfacing

Two distinct surfaces — split along the transient/transcript line CLAUDE.md
draws:

- **The in-flight spinner (transient).** A single "Asking Codex… (often
  several minutes)" spinner shows at the bottom of the transcript as live activity
  while the `shipit agent` call is in flight. Emit-only (`sub_agent_spawn` WS +
  the `subAgentSpawns` store), correctly disappears on reload — it is live
  activity, not transcript content. Cleared when the terminal card lands.
  **Superseded as the in-flight surface by §7a (planning#280)** — it is now shown only
  in the brief window before the durable pending card exists.
- **The "Consulted Codex · 47s" card (persisted transcript content).** The
  record of a spawn IS transcript content — the user expects it to stay
  *where the consultation happened* and survive a session switch and
  a full reload (the previous emit-only chip floated to the bottom and vanished
  on switch — the recurring ephemeral-card bug class). So it follows CLAUDE.md's
  side-channel-card contract: emitted via `emitChatCard` (live WS
  `sub_agent_consult_card` + in-band record anchored at the spawn's group index +
  immediate persist), a typed `SubAgentConsultCard` on `PersistedMessage`
  (`subAgentConsult`) with its DB column + `toRow`/`fromRow` + migration, listed
  in `CARD_MESSAGE_FIELDS`, and covered by the round-trip + render guard tests.
  Static payload (no client store) — rendered straight from the message field
  and idempotent by `cardId`. Rendered for **every** terminal status
  (success / error / timeout / cancel), since a cancelled or failed consult is
  still a fact the transcript should keep. **docs/220 — content-carrying:** the
  card now also carries the sub-agent's verbatim output (`outputMarkdown`, riding
  inside the existing `sub_agent_consult` JSON blob — no migration). The row shows
  a stripped-down preview and opens the full markdown in a read-only viewer, so a
  brokered consult is *visible*, not just attested — ShipIt renders what it
  brokers.

#### 7a. The card is created at SPAWN time, not at completion (planning#280)

The two bullets above described the state before planning#280, when the card existed
only once the run finished. That was defensible while a consult *blocked* the
primary turn: the user watched a spinner for the duration and the card landed a
moment later. docs/236 broke the assumption by making **backgrounding the
recommended shape** for any long consult, and the failure showed up in the field:

> A user asked for a Codex review, the agent backgrounded it, and for the whole
> 15 minutes the only in-flight signal was the transient `sub_agent_spawn` chip.
> The first session switch wiped it. The session looked stuck, so they hit
> **Restart agent** — which force-disposed the runner and destroyed the
> container out from under the still-pending `/agent/spawn` request. No terminal
> card was ever emitted, nothing was persisted, and `shipit agent result` was
> empty. Fifteen minutes of review work left no trace anywhere.

So the card now spans the whole lifecycle:

- **At spawn**, `runSubAgent` emits a `status: "pending"` card through
  `emitChatCard` — same contract, same anchoring, just earlier. This is the
  durable in-flight surface: it survives a session switch, a full reload, and a
  container restart.
- **At completion**, the SAME `cardId` is re-emitted with its terminal status and
  the row is patched, via `persistCardTransition`. The client patches its message
  in place, so one consult is one transcript row that transitions — never two.
- **The transient chip stays**, but only as belt-and-braces live activity:
  `MessageList` hides it once a card exists for that `spawnId`, so the two never
  render two spinners for one consult.

Two hazards this navigates, both from the incident:

- **The runner may be gone by completion.** Emitting through a disposed runner
  drops the live card (no attached viewers) *and* `persistTurnInProgress` would
  rebuild `in_progress=1` rows from its stale turn state, which the next turn
  then clobbers — the "no live card AND no persisted card" outcome. So the runner
  is **re-resolved from the registry** at completion time.
- **The originating turn is usually already finalized.** `persistCardTransition`
  splits on exactly that: patch the recorded card while the turn still holds it,
  else patch the finalized DB row (`ChatHistoryManager.updateSubAgentConsultCard`).
  A post-finalize `persistTurnInProgress` would revive the finished turn as a
  duplicate in-progress row.

This also **fixes the positional drift** the previous text called cosmetic: the
anchor is now taken when the consult is *issued*, so a backgrounded run's card
sits at the call site rather than wherever the transcript happened to be when it
finished.

**Cancellation and the transport bound.** `restartAgent` / `restartContainer`
kill the *primary* agent on the worker and then force-dispose the runner; nothing
on that path used to notice an in-flight spawn. `ContainerSessionRunner.dispose`
— the chokepoint every force-teardown funnels through — now aborts each in-flight
`/agent/spawn` request (`_subAgentAborts`, mirroring the local runner's
`_subAgentHandles`), so `runSubAgent` lands a **cancelled** card instead of
hanging or failing silently. And the request itself is no longer `{ timeoutMs: 0 }`:
`SUB_AGENT_TRANSPORT_TIMEOUT_MS` (the worker's own wall-clock cap plus a margin)
is a backstop for a half-open socket or a destroyed container, producing a
**timeout** card rather than a promise that never settles. The worker's cap stays
authoritative.

The same `dispose` also grew the mirror-image guard: a **non-forced** dispose
(idle cleanup, a WS lifecycle event) now *defers* while a spawn is in flight,
exactly as it already did for a running agent. Without it, a backgrounded consult
— whose primary turn has ended, so `running` is false — was reapable by routine
idle cleanup. An explicit teardown (`{ force: true }`) still proceeds and cancels.

**Observability.** The whole path — `runSubAgent`, every one of its rejection
gates, the account-exhaustion fallback, the credential provision/wipe,
`ContainerSessionRunner.spawnSubAgent`, and the worker's `/agent/spawn` — was
*completely unlogged*, so the incident had to be reconstructed from a git commit
message. Every stage now logs under a `[sub-agent]` prefix (ids and sizes only,
never prompt or output text), matching the `[spawn-child]` / `[turn]` /
`[steer-send]` house style of the paths next to it. A silent 403/409 was the
worst case: "codex just didn't run", with nothing in the logs to say why.

**Both surfaces are session-scoped, and the client enforces that centrally.**
The browser holds exactly one transcript in memory (the active session's
`messages` array), while the per-session WebSocket is keyed off the *route*
(`urlSessionId` in `App.tsx`) and every handler writes through the *store*
(`useSessionStore.sessionId`). Those two agree in the steady state but not
across every switch / fork / claim transition, so a card arriving inside that
window landed in whichever session happened to be active — the reported "a
sub-agent spawned by another session shows up in the one I'm looking at" bug.
`sub_agent_spawn` couldn't even be filtered: it carried no `sessionId` at all.
The fix is a single gate rather than a per-handler check — `sub_agent_spawn` now
carries the owning `sessionId`, and `dispatchMessage`
(`client/hooks/message-handlers/index.ts`) drops any message in
`TRANSCRIPT_SCOPED_MESSAGES` whose `sessionId` doesn't match the active session.
Dropping is the right disposition: every card in that set is either persisted in
its owner's chat history (so switching there rehydrates it) or transient live
activity that is meaningless once stale. Messages that legitimately describe
*other* sessions (`session_status` sidebar dots, `pr_lifecycle_update`,
`reset_eligible`, `usage_update`, `session_forked`, …) are deliberately outside
the set and keep flowing. Guard test:
`client/hooks/message-handlers/dispatch-session-scope.test.ts`.

### 8. Local / dogfood mode

In `RUNTIME_MODE=local`, agents run in-process and credential provisioning is
a no-op (docs/138). Sub-agent spawning in local mode:

- Spawn-home provisioning (`provisionSubAgentSpawnHome`) is skipped, mirroring
  docs/138 — except for OpenCode, which always needs its private data home.
- The "spawn sub-agent as subprocess" path mirrors local mode's primary-agent
  flow (in-process spawn rather than container subprocess).
- Setting gate, limit on runs in progress, run caps, recursion cap, and the
  `shipit agent` command all behave identically.

### 9. Re-reading a finished run — `shipit agent result` (planning#247)

Added after v0 shipped, once the primitive met real consult durations. Full
rationale in `docs/236-sub-agent-result-delivery`; the parts that belong to
this primitive's contract:

```
shipit agent result [RUN-ID] [--json]
```

- **It reads the persisted consult card (§7), not a separate run store.** That
  is the whole trick: "the agent can fetch exactly what the user sees" holds by
  construction rather than by two writers agreeing, and it costs no table,
  column, or migration. No `RUN-ID` ⇒ the session's most recent run; an
  unambiguous id prefix is accepted, an ambiguous one is refused rather than
  guessed.
- **Every run is named.** `runSubAgent` returns its `spawnId` — the same id
  already on the card — and `shipit agent run` prints it on **stderr** (stdout
  stays the sub-agent's verbatim text, so piping is unaffected). Two consults in
  a turn produce two cards; without an id neither side can say which one they
  mean, which is what made "the UI shows something different from what I got"
  unfalsifiable.
- **It is the recovery path** for §3's survives-the-caller contract: a run whose
  `shipit agent run` was killed still completes and persists, so its output is
  fetchable afterwards instead of existing only in the UI.
- **The shim does not die silently.** `onTerminationSignal` (`shim-common.ts`)
  installs a handler for the in-flight window — Node's default, exiting with no
  output, is exactly wrong when the work continues server-side — and prints that
  the run is still going plus where to read it.
- **Capture is whole-answer, not last-message.** `runAgentToCompletion`
  accumulates every completed assistant message in order and joins them
  (deduping an adapter's verbatim re-emit), falling back to the last full
  message for adapters that never set `isStreamCompletion`. Codex completes
  several `agentMessage` items in a long turn, so the previous last-one-wins
  capture silently returned a *suffix* of the answer. §6's "output is the final
  assistant message" now reads: the sub-agent's whole answer.

Route chain, mirroring the spawn path: `shipit agent result` →
`GET /agent-ops/agent/result` (worker broker, trusted `SESSION_ID`) →
`GET /api/sessions/:id/agent/result` → `getSubAgentResult` →
`listSubAgentConsultCards`. It is a cheap read, so the default timeout applies
(unlike the unbounded spawn leg).

### 10. A consult's work is committed when it outlives its turn (planning#301)

§3's "the run outlives its caller" contract has a consequence the v0 design did
not follow through on: a sub-agent **writes into the session workspace**, and
`postTurnCommit` is a *turn-end* hook. `shipit-docs/agent.md` tells the agent to
background a long consult, and the transport allows it 35 minutes, so the normal
shape is a run that finishes minutes-to-hours after its parent turn already
auto-committed and pushed. Nothing was scheduled to commit what it wrote.

Observed twice in production as "changes missing from the merged PR". In the
incident that produced this section the parent turn committed at 14:10:56 and
the consult finished at 14:22:36; the files it wrote entered git at 16:35:28 —
two minutes *after* the PR merged — swept up by the next user turn under that
turn's summary. The dirty tree also silently blocked the docs/218 pre-turn
auto-reset (`computeResetBlocker` requires `git.isClean()`), which is how that
next turn came to author a commit onto an already-merged branch.

So `runSubAgent` ends every terminal path — success, error, timeout, cancel — by
calling `commitSubAgentWork` (`services/sub-agent-commit.ts`):

- **Only when the parent turn is already over** (`runner.running === false`,
  re-resolved from the registry at completion time). A foreground consult's work
  is the turn's work; `postTurnCommit` picks it up, and committing early would
  split one turn across two commits under two subjects.
- **Through `flushPendingTurnCommit`**, the helper docs/116 added for the
  structurally identical `gh pr create` case — not a third commit path. That
  brings the docs/213 secret scan (a refused commit stays refused, with the
  redacted notice) and the conflict notice with it. It is called with an explicit
  `summary` override, because the default (`runner.turnSummary`) would attribute
  the commit to the previous turn.
- **Not through `postTurnCommit`**, whose closing `updateLastMessage` would
  repoint the *previous* turn's rewind target at a commit that turn did not make.
- **Under `withWorkspaceLock`** (docs/149): a consult finishing while a new turn
  starts is two concurrent `git add -A` runs on one workspace.
- **Honouring the same kind gates** as the post-turn path: a `sandbox` session
  has no root repo and is skipped entirely; an `ops` session commits but never
  pushes.
- **Pushing via `runner.schedulePostTurnPush()`**, which delegates to the same
  `SystemTurnDeps.scheduleAutoPush` closure `postTurnCommit` pushes through — so
  gates on the post-turn push (the merged-PR gate in particular) are inherited
  rather than written twice.
- **Visibly.** The commit subject is
  `Sub-agent consult (<agent>): work committed after the turn ended`, and one
  persisted `system_notice` names the short hash. This incident was fundamentally
  about an invisible state change; silent-but-correct would still be silent.

Fail-safe throughout: every failure is caught and logged, and the card, the
persisted output and `shipit agent result` are unaffected.

## Touchpoints

- **Global settings (`SettingsManager` / settings store)** — add
  `enableSubAgents: boolean` (default false). UI under "Multi-agent
  sessions" with the §1 copy. Orchestrator reads it on every spawn.
- **`shipit` CLI** — new `agent run --agent <id> --prompt-file -` subcommand
  on the shim: read prompt from stdin, read the inherited `SHIPIT_AGENT_DEPTH`
  env (default `0`), POST `{ agentId, prompt, depth }` to the **worker** on
  localhost (`/agent-ops/agent/spawn`), stream stdout from the response, map
  error shapes to non-zero exits. The shim sends no session id. Plus (§9)
  `agent result [RUN-ID]`, the run-id footer on stderr, and the
  termination-signal handler that names the recovery path instead of exiting
  silently.
- **`agent-ops-routes.ts` (worker broker)** — new `/agent-ops/agent/spawn`
  route that injects the trusted `SESSION_ID` (via `orchestrator-client.ts`)
  and relays `{ agentId, prompt, depth }` to the orchestrator's session-scoped
  route, exactly like the other agent-ops subcommands. Plus (§9)
  `GET /agent-ops/agent/result[?spawnId=…]`, the same injection on a cheap
  bounded read.
- **New orchestrator route** — `POST /api/sessions/:id/agent/spawn`,
  delegating to `services/sub-agent.ts`. Receives the worker-injected session
  id in the path and the forwarded `depth` in the body. Plus (§9)
  `GET /api/sessions/:id/agent/result` → `getSubAgentResult`.
- **New `services/sub-agent.ts`** — `runSubAgent({ sessionId, subAgentId,
  prompt })`. Checks the setting + auth + pin + recursion depth + the limit
  on runs in progress; resolves the sub-agent's provider-account route;
  provisions the spawn home (§4); calls worker `/agent/spawn`; on completion
  runs token-sync-back and deletes the home in `finally`; records usage + emits
  the live
  bill refresh; returns `{ status, text, truncated, durationMs, costUsd,
  inputTokens?, outputTokens?, cacheReadTokens?, cacheCreateTokens?,
  contextTokens? }`. Tracks each in-flight spawn so it can
  SIGTERM the subprocess on cancel/timeout. Ends every terminal path by calling
  `commitSubAgentWork` (§10).
- **New `services/sub-agent-commit.ts` (planning#301)** — `commitSubAgentWork`:
  commits (and pushes) work a consult left behind when its parent turn has
  already ended, via `flushPendingTurnCommit` under `withWorkspaceLock`, with
  the sandbox/ops kind gates and a persisted notice. Never throws. Paired with
  `SessionRunnerInterface.schedulePostTurnPush()`, which exposes the shared
  `SystemTurnDeps.scheduleAutoPush` closure to non-turn callers.
- **`session-worker.ts`** — new `POST /agent/spawn` endpoint (a companion
  `POST /agent/cancel` shipped here and was deleted in the §8 reversal — with
  no primary-turn coupling left it had no caller, and a dormant cancel
  primitive is how the coupling comes back). The handler instantiates the
  appropriate per-agent adapter
  (`ClaudeAdapter` / `CodexAdapter`) fresh — NOT through the `/agent/start`
  slot — wires events into a **local result accumulator** rather than the
  broadcast SSE, stamps `SHIPIT_AGENT_DEPTH` on the subprocess env. The slot
  (`this.agent`) is untouched. Worker memory holds two CLI processes during a
  spawn window. **This is a meaningful new code path, not a drop-in adapter
  reuse.**
- **`session-credentials.ts`** — `provisionSubAgentSpawnHome()` /
  `releaseSubAgentSpawnHome()` (lazy + scoped + account-correct per §4; the
  release publishes a rotated token before it deletes the home) and
  `removeSubAgentSpawnHomesOf()` for the sign-out sweep. Reuses
  `providerAccountCredentialRoot` (docs/150/153).
- **`AgentRegistry`** — `refreshAuth(agentId)` and `get(id)?.authConfigured`
  already exist (verified). `AgentRegistry` becomes an `EventEmitter` (new
  public API) and emits `sign-out` (`agentId`) from the sign-out HTTP routes;
  `services/sub-agent.ts` subscribes for the sign-out sweep.
- **Recursion-depth env (`SHIPIT_AGENT_DEPTH`)** — the worker stamps it
  (`= caller depth + 1`) on every spawned subprocess (§3 step 5); the
  `shipit agent` shim reads its inherited value and forwards it as `depth`;
  the orchestrator's authorization check rejects any non-zero `depth`. This is
  a **best-effort** guard against accidental recursion only — `depth` is
  caller-supplied and a shell-capable sub-agent can spoof it (§3); the
  forgery-resistant fan-out bound is the limit on runs in progress (§5), not
  this env.
- **Worker memory headroom** — confirm container sizing tolerates a
  +500MB–1GB peak RSS during a spawn window before shipping. Block-shipping
  concern, not a write-now concern.
- **`ContainerSessionRunner`** — no sub-agent slot, queue, or SSE machinery,
  and no run counter: `services/sub-agent.ts` counts the runs in progress (§5).
- **`UsageManager`** — accept a `subAgentId` parameter distinct from the
  runner's `agentId` when recording sub-agent costs.
- **Chat surfacing** — the transient in-flight spinner (`sub_agent_spawn` +
  `subAgentSpawns` store) PLUS the persisted terminal "Consulted Codex" card
  (`sub_agent_consult_card` via `emitChatCard`, `SubAgentConsultCard` on
  `PersistedMessage`, DB column + migration, `CARD_MESSAGE_FIELDS`) (§7).
- **`src/server/shipit-docs/`** — add an agent-facing `agent.md` describing
  `shipit agent run` **when the feature ships** (not before).
- **Integration tests** — `integration_tests/sub-agent.test.ts` covering:
  - Setting off → `shipit agent` returns the disabled error, no creds
    provisioned.
  - Setting on, happy path (cross-provider): primary spawns sub-agent,
    subprocess runs, final text returned on stdout, primary continues turn,
    creds wiped after.
  - Same-provider spawn: no extra credentials provisioned, runs and returns
    text.
  - Account-correct provisioning: multi-account user → sub-agent creds copied
    from the resolved account root, not the flat root.
  - Token-sync-back: sub-agent rotates its OAuth token mid-run → the resolved
    account root's `auth.json` updated before wipe; next session's lazy
    provision starts fresh.
  - Recursion cap (best-effort): a spawned sub-agent whose shim forwards a
    non-zero `depth` is rejected. Companion test documents the known v0 gap —
    a sub-agent that spoofs `depth: 0` is *not* rejected by the depth guard
    and is instead bounded only by the limit on runs in progress.
  - Runs in progress: a call at the limit returns an error without spawning,
    and a run that ends — in success, in failure or in a refusal after
    admission — frees its slot.
  - Output-size cap: synthetic over-limit output truncated, result flagged.
  - Crash path: subprocess killed → primary sees error, creds wiped.
  - Spawn lifetime (§8): a primary-turn interrupt or kill leaves an in-flight
    spawn running and its result still reaches the card; only `dispose()` and
    the wall-clock cap end one, and both name themselves on the card.
  - Sign-out propagation: signing out of the other agent wipes its subtree
    from sessions where it was provisioned for a spawn.
  - Two-CLI memory: primary and sub-agent processes alive concurrently.
  - Local mode: spawn runs in-process, provisioning helpers no-op.

## Security framing

Two layers of gating, plus one honestly-named v0 regression.

1. **Global setting (§1).** `enableSubAgents` gates the whole feature, and the
   user can turn it off. Default on. Users who turn it off see docs/138's
   invariant intact, word-for-word, forever.
2. **Lazy + scoped credential provisioning (§4).** Even for users who enable
   the setting, the cross-agent credential window opens only during the
   lifetime of an active *cross-provider* sub-agent subprocess, and a
   same-provider spawn opens no window at all. Outside that window the
   per-session credentials dir holds only the pinned agent's subtree.

**The v0 regression, named honestly:**

- **No write sandbox.** A spawned sub-agent runs full-capability and shares
  the session workspace, so it *can* edit files and run shell. This is the
  conscious "utility first" tradeoff (see "v0 scope"). The mitigations: the
  feature is opt-in (gate), file writes are still committed under the pinned
  agent (attribution holds), and a sub-agent can't push or alter the pin (it
  runs outside the primary's post-turn flow and never becomes the runner's
  agent). The hard sandbox is future work.
- **Doubled cred blast radius during a cross-provider window.** Between
  provision and wipe — the sub-agent's whole run, so routinely many minutes and
  bounded only by the 30-minute cap — a supply-chain compromise of
  *either* agent CLI in the container could exfiltrate *both* agents' tokens;
  without the feature it could exfiltrate one. The global setting is the
  user's informed consent. A fuller mitigation (egress broker with scoped
  ephemeral tokens) is the same broker work docs/138 punted as out of scope.
  That decision still holds.

## Future work

- **Hard read-only / write isolation.** Give a spawn a `mode`:
  - `read-only` — genuinely cannot mutate the tree (per-spawn tool allowlist
    where the CLI supports it, or a read-only FS view), for safe second
    opinions.
  - `isolated` — runs in a throwaway `git worktree`; writes land there and the
    primitive returns a **diff** the primary chooses to apply, keeping
    canonical-tree writes primary-attributed. This is the platform's existing
    `isolation: 'worktree'` pattern and the clean way to let a sub-agent
    *do work* without clobbering the shared tree.
  Worktree isolation also closes the enforcement gap that blocks an
  allowlist-only approach today: **Codex's CLI has no per-spawn
  tool-restriction flag**, so an allowlist can't make a Codex sub-agent
  read-only — but a throwaway worktree sandboxes its writes regardless of
  which tools fire.
- **Structured review cards.** Wire the docs/125 `submit_review_comments`
  tool into a review-shaped spawn so findings render as an inline review card
  (§6), following CLAUDE.md's side-channel-card persistence contract.
- **Streaming sub-agent progress.** v0 is silent for the spawn duration
  (just the chip). A future version could stream the sub-agent's intermediate
  output into a collapsible chat region.

## Resolved decisions

Traceability for the product decisions made during design:

1. **Generic primitive, not a review tool.** The primary spawns *any* agent
   with *any* prompt and gets *text* back; review is the first consumer.
   Designing narrowly around review would bake in a rigid system we'd reopen
   on the first non-review use case.
2. **CLI surface (`shipit agent`), not an MCP tool.** The primary invokes via
   the brokered `shipit` shim so it needs no knowledge of the underlying
   CLI's flags, and the design needs no MCP bridge or per-call nonce — the
   shim is already an authenticated per-session channel.
3. **v0 has no hard read-only sandbox; behavior is prompt-shaped.** Utility
   first. Full-capability sub-agent, writes committed under the pinned agent.
   Hard isolation (read-only / worktree modes) is future work.
4. **Output is text.** Structured review cards are an optional renderer on
   top, not part of the primitive.
5. **Recursion capped at depth 1 (best-effort).** A spawned sub-agent is
   blocked from spawning another via a body-carried `depth` guard that stops
   well-behaved recursion; it is not forgery-resistant in v0 (a
   shell-capable sub-agent can spoof `depth`). The limit on runs in progress
   (§5), counted for the session that the worker-injected session id names, is
   the forgery-resistant bound on fan-out.
6. **At most 16 runs in progress for a session, and no count for each turn**
   (requirements.md req 1–3). This replaced v0's "per-turn cap = 3 spawns".
7. **Synchronous, not fire-and-forget.** The `shipit agent` command blocks on
   the result; the primary continues its turn with the text in hand. No
   "inject into next turn" mechanism needed. *Amended by planning#247:* the **call**
   still blocks, but the **run** is no longer coupled to it. A caller that
   dies (typically a foreground shell-tool cap) does not cancel the spawn, and
   `shipit agent result` re-reads a finished run's output. Callers are told to
   background anything review-sized, so "blocks" is a property of the command,
   not a promise that the answer lands inside the shell call.
8. **A spawn's lifetime belongs to the spawn.** *Reversed 2026-08-31 — this
   used to read "Cancel = symmetric: cancelling the primary's turn cancels the
   sub-agent running on its behalf", scoped to an explicit user interrupt/kill.
   Do not restore that coupling as a correctness fix; it is the bug.*

   **Nothing on the primary turn's lifecycle ends a spawn.** Not an interrupt,
   not a kill, not the turn finishing. There are exactly **two terminators**:

   - the spawn's own **wall-clock cap** (`DEFAULT_SUB_AGENT_TIMEOUT_MS`, 30
     min), backstopped on the transport by `SUB_AGENT_TRANSPORT_TIMEOUT_MS`;
   - the **container going away** — `ContainerSessionRunner.dispose()`
     (Restart agent, Restart container, Rescue, archive, full reset) via
     `cancelInFlightSubAgents`, and `AgentController.stop()` worker-side, where
     the child process dies with the worker regardless.

   The symmetric rule read as safe and was not, because **most interrupts are
   not user actions**: `ws-handlers/agent-listeners.ts` interrupts the turn on
   every well-formed `AskUserQuestion` and `ExitPlanMode` tool call, since the
   CLI auto-resolves those and the turn has to stop for the card to be
   answerable. In production (2026-08-31, session 8e578394) that SIGTERMed a
   5.4-minute review 3 ms after the primary asked its user a question, leaving
   1111 characters of partial output. Accidental cancellation is frequent; a
   deliberate one has no known use case.

   So the coupling is cut at the **route**, not at the trigger:
   `POST /agent/interrupt` and `POST /agent/kill` no longer touch the spawn
   registry, and the dormant `POST /agent/cancel` primitive was deleted rather
   than left for a future caller to rediscover. A per-consult cancel is
   deliberately **not** offered — a runaway consult is already reachable
   through Restart agent, which goes via `dispose()`.

   A caller merely going away is not a cancel either (§3, planning#247); the
   recovery path depends on the spawn surviving.

   **Every card that reaches `cancelled` says why**, in `statusDetail` — the
   incident was slow to diagnose precisely because "Cancelled" could not say who
   did it. Three producers, and the third is deliberately not a terminator:

   | Producer | What it means |
   |---|---|
   | `WorkerAbortedError` from `dispose()` | the container was torn down under the run; the spawn is gone |
   | a `cancelled` result returned normally | the process hosting the spawn was shut down with its session — the worker (`AgentController.stop`) or, in local mode, a forced `SessionRunner.dispose()` |
   | the **boot reconcile** (planning#309) | an **orchestrator restart** left the card `pending` with nobody holding its handle |

   That last row is an ownership loss, **not** a termination: a graceful
   orchestrator shutdown disposes with `preserveAgent`, which deliberately skips
   `cancelInFlightSubAgents`, so the worker spawn keeps running and finishes into
   a socket whose other end is gone. Its card is cancelled because the result is
   unrecoverable, not because anything ended the run — and
   `ORPHANED_CONSULT_DETAIL` is worded to say exactly that. Recovering such a run
   would take a durable worker-side record plus a re-attach path, which docs/249
   ruled out of scope and planning#487 tracks. So "two terminators" is a claim
   about what can **end a spawn**; it is not a claim that every `cancelled` card
   corresponds to one.

## Implementation status (v0)

v0 is implemented end-to-end behind the `enableSubAgents` global setting
(default on). Key files:

- **Setting (`enableSubAgents`)** — `credential-store.ts`
  (`get/setEnableSubAgents`), `services/settings.ts` + `services/types.ts`
  (`GlobalSettings`), `api-routes-bootstrap.ts` (`PUT /api/settings`), client
  `settings-store.ts` / `Settings.tsx` (`MultiAgentSettings`) /
  `session-data.ts` / `App.tsx` / `message-handlers/global-settings.ts`.
- **CLI surface** — `agent-shim/shipit.ts` (`dispatchAgent`, help text) +
  `agent-shim/shipit-agent.ts` (`handleAgentRun` / `handleAgentResult`,
  `inheritedAgentDepth`). `run` reads the prompt from stdin, forwards the
  inherited `SHIPIT_AGENT_DEPTH`, prints the sub-agent's text on stdout and the
  run id on stderr.
- **Worker broker** — `agent-ops-routes.ts` (`POST /agent-ops/agent/spawn`,
  unbounded timeout) → orchestrator session-scoped route.
- **Unbounded transport on the two `fetch` legs** — the spawn holds one request
  open for the whole run (up to the 30-min sub-agent cap), but the global `fetch`
  (undici) imposes a default 300s `headersTimeout` that `{ timeoutMs: 0 }` cannot
  disable, so a longer consult aborted as the opaque `TypeError: fetch failed` —
  surfaced by the shim as a (false) "Could not reach the ShipIt session worker".
  The shim→worker leg (`agent-shim/shim-common.ts` `callBroker`) and the
  worker→orchestrator leg (`orchestrator-client.ts` `OrchestratorClient.request`)
  now route the explicitly-unbounded (`timeoutMs: 0`) request over Node `http`
  (no default response timeout), matching the orchestrator→worker leg which
  already used `worker-http.ts`. Short/bounded calls keep the `fetch` path on
  the shim→worker leg; the worker→orchestrator leg now uses Node `http` for
  every call (docs/306-spawn-retry-safety req 6).
  Tests: `agent-shim/shim-common.test.ts` (`callBroker`),
  `orchestrator-client.test.ts` (unbounded relay).
- **Orchestrator route + service** — `api-routes-agent.ts`
  (`POST /api/sessions/:id/agent/spawn`) → `services/sub-agent.ts` (`runSubAgent`
  with the setting/auth/pin/recursion/runs-in-progress gates, lazy account-correct
  spawn-home provisioning, usage attribution, the spawn chip, and token-sync-back
  + home release in `finally`; `sweepSubAgentCredentialsOnSignOut`).
- **Worker spawn execution** — `session/agent-controller.ts` (`POST /agent/spawn`,
  a fresh adapter outside the slot, `SHIPIT_AGENT_DEPTH` stamping, and
  `cancelAllSpawns` reachable only from `stop()` — see §8), sharing the
  adapter-run core with local mode via `shared/sub-agent-run.ts`
  (`runAgentToCompletion`).
- **Runner wiring** — `session-runner.ts` (interface + in-process
  `SessionRunner.spawnSubAgent`), `container-session-runner.ts`
  (`ContainerSessionRunner.spawnSubAgent` → worker).
- **Credentials** — `session-credentials.ts`
  (`provisionSubAgentSpawnHome` / `releaseSubAgentSpawnHome`, one home for each
  spawn under `sub-agent-homes/`; token-sync-back is
  `syncSubAgentSpawnHomeTokenBack`, driven by the home's provenance file).
- **Registry sign-out** — `shared/agent-registry.ts` (now an `EventEmitter`,
  emits `sign-out` on a configured→not-configured edge), wired in
  `app-lifecycle.ts`.
- **Usage attribution** — `usage.ts` + a `sub_agent_id` column migration in
  `shared/database.ts`.
- **Chat surfacing** — transient spinner: `ws-server-messages.ts`
  (`WsSubAgentSpawn`, narrowed to the in-flight announcement), client
  `session-store.ts` (`subAgentSpawns` + `removeSubAgentSpawn`),
  `message-handlers/sub-agent-spawn.ts`, `MessageList.tsx`
  (`SubAgentSpawnChipRow`). Persisted terminal card:
  `domain-types.ts` (`SubAgentConsultCard`), `ws-server-messages.ts`
  (`WsSubAgentConsultCard`), `services/sub-agent.ts` (emits via `emitChatCard`,
  all terminal statuses + a throw-path error card), `chat-history.ts` +
  `database.ts` migration (`sub_agent_consult` column), `visual-elements.ts`
  (`CARD_MESSAGE_FIELDS`), client `message-handlers/sub-agent-consult-card.ts`,
  `MessageList.tsx` (`SubAgentConsultCardRow`).
- **Re-read path (§9, planning#247)** — `agent-shim/shipit-agent.ts`
  (`handleAgentResult`, the run-id footer, and the `onTerminationSignal` handler
  from `agent-shim/shim-common.ts`) → `agent-ops-routes.ts`
  (`GET /agent-ops/agent/result`) → `api-routes-agent.ts`
  (`GET /api/sessions/:id/agent/result`) → `services/sub-agent.ts`
  (`getSubAgentResult`, and `runSubAgent` returning its `spawnId`) →
  `chat-history.ts` (`listSubAgentConsultCards`). Whole-answer capture lives in
  `shared/sub-agent-run.ts`.
- **Agent-facing surfaces** — `src/server/shipit-docs/agent.md` (the full
  reference: parity guarantee, background-it guidance, `agent result`) and, for
  the always-loaded orientation, the `shipit agent run` blocks in
  `orchestrator/agents/claude/system-prompt.md` and
  `orchestrator/agents/codex/system-prompt.md`. The system prompts carry only
  what a caller must know without reading anything (block, background it, a
  killed call doesn't kill the run, `agent result` recovers it) and point at
  `/shipit-docs/agent.md` for the rest.

Tests: `shared/sub-agent-run.test.ts`, `services/sub-agent.test.ts`,
`session-credentials.test.ts` (sub-agent block), `shared/agent-registry-signout.test.ts`,
`agent-shim/shipit.test.ts` (`agent run` + `agent result` blocks),
`session/agent-ops-routes.test.ts` (broker query forwarding),
`orchestrator/chat-history.test.ts` (`listSubAgentConsultCards`), client
`message-handlers/sub-agent-spawn.test.ts`.

Deferred from the plan's full test list (the v0 behavior is covered at the
unit/service level above rather than through a Docker-backed integration run):
the two-CLI-memory floor confirmation and the live token-rotation-mid-run
assertion. See `checklist.md`.

## Proposal — cross-agent review surfacing (moved)

The proposal that cross-agent reviewer output should be rendered
deterministically by ShipIt (a content-carrying `sub_agent_consult_card`)
rather than routed back through the parent agent's `submit_review` call — i.e.
**"ShipIt renders what it brokers"** — now lives in its own doc:
`docs/220-cross-agent-review-surfacing`. It revisits §6–§7 above and partially
supersedes `docs/203`. Pre-decision; nothing implemented.

## Related

- `docs/220-cross-agent-review-surfacing` — the content-carrying consult card,
  which is what made the persisted card a full artifact and therefore a usable
  read target for §9.
- `docs/236-sub-agent-result-delivery` (planning#247) — one artifact, named and
  re-readable. Source of §9, the whole-answer capture amendment to §6, and the
  survives-the-caller contract in §3.

## Out of scope
