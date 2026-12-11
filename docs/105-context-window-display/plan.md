---
issue: planning#482
title: Context Window Usage Display
description: The composer's context dial — per-turn token/cost breakdown and the session's running cost.
---

# 105 — Context Window Usage Display

## Summary

Show users how much of Claude's context window the current session is using, with a per-turn cost meter and a hover breakdown (system prompt, tool definitions, chat history, attachments, output). Inspired by Conductor v0.33.0 ("context dial") and v0.36.5 ("tokens and cost below responses").

## Motivation

Today, ShipIt's `UsageManager` tracks per-session cost (`usage.ts`) but the only client-visible surface is the session list footer (if at all). Users hit context-limit errors with no warning, and have no way to make informed decisions about when to start a fresh session, fork the conversation ([095](../095-runner-ctx-simplification/plan.md) referenced patterns), or run `/compact`.

Conductor's design — a small dial near the composer that fills as the context grows, expandable to a full breakdown — is the right primitive. It pays for itself the first time a user avoids a "Prompt is too long" error.

## Design

### Data we already have

Each `agent_result` event from `ClaudeProcess` carries usage info: `input_tokens`, `output_tokens`, `cache_creation_input_tokens`, `cache_read_input_tokens`. `UsageManager.recordUsage` (`usage.ts`) accumulates per-session totals. Per-turn deltas are not currently kept, but they're trivially derivable.

### What we add

1. **Per-turn usage**: Extend the post-turn flow (`post-turn.ts`) to attach `{ inputTokens, outputTokens, cacheRead, cacheCreate, costUsd }` to each `MessageGroup`. Persisted in chat history.
2. **Running context size**: Sum of input + output across the turn that produced the largest input — that's effectively the "current context size" since Claude re-reads the full chat each turn. Plus we can ask the SDK for `messageCount` and approximate.
3. **Budget**: Per-model max. Default 200_000 for Sonnet 4.6, 1_000_000 for Opus 4.6 in 1M mode. Read from a small `MODEL_CONTEXT_WINDOWS` constant in `src/shared/agent-registry.ts`.

### UI

A compact "context dial" component near the composer footer in `MessageInput.tsx`:

```
[●●●●●●○○○○]  127K / 200K  ·  $1.42
```

- Dial fills from green → yellow (>70%) → red (>90%).
- Click expands a popover showing per-turn breakdown:
  - Cumulative graph (sparkline) of input tokens per turn.
  - Top 3 contributors (longest tool results, biggest attachments) with file paths.
  - Cost split: input $X, output $Y, cache savings $Z.
- The popover always shows *"Summarize chat history to free up context."* with a **Compact** button that sends `/compact` as a chat message (see below). It used to appear only at orange/red; the user asked on 2026-12-11 for it at every level, so a session can be compacted whenever the user chooses.

### Cost computation

Already in `usage.ts`. Just expose per-turn deltas. Use existing model pricing constants.

### When the user changes models mid-session

The dial re-targets the new model's window immediately. Historic usage is computed at the rate of the model that produced each turn (already tracked).

## Server pieces

- `usage.ts`: `getPerTurnUsage(sessionId): TurnUsage[]` — canonical per-turn store, sourced from the `usage_turns` table.
- `usage.ts`: `getSessionTokenTotals` returns cumulative input *and* output. The `usage_update` WS message includes both.
- New WS server message `turn_usage_update` emitted at end of each turn, so multiple viewers update live.
- `GET /api/sessions/:id/history` returns `{ turnUsage, sessionUsage, cumulativeInputTokens, cumulativeOutputTokens }` so the dial rehydrates from the canonical store on session attach (not from per-message embedded `turnUsage`, which used to live on `MessageGroup` but was an inconsistent secondary source — see "Cost-display unification" below).

## Client pieces

- New store slice in `session-store.ts`: `turnUsage: Record<sessionId, TurnUsage[]>`.
- New component: `src/client/components/ContextDial.tsx` (the compact + popover combo).
- Mount in `MessageInput.tsx` between the model picker and send button.

### Compaction is a chat message

Claude Code already accepts `/compact` as a chat input. The composer routes slash-prefixed messages straight to the agent. There is no separate WS message or endpoint for compaction:

1. User types `/compact` in the composer, or presses **Compact** in the dial's popover. The button was asked for by the user on 2026-12-03, replacing the earlier "type `/compact`" hint. It calls the composer's own `onSend` with exactly the payload a typed `/compact` produces, so the command still lands in the chat history and the agent stays the actor (§5). It leaves the composer's draft and attachments alone, and is disabled while the composer cannot send.
2. The composer (existing path) sends it to the agent like any other message.
3. CLI replaces in-context history with a summary, emits a normal turn.
4. The dial detects the drop in token usage on the next `turn_usage_update` and shows a small "context compacted" pill above the next message group.

The dial surfaces enough state for the user to decide whether to run `/compact`; acting on it is one click, and it still goes through chat.

## Tests

`integration_tests/context-usage.test.ts`:

1. Two completed turns → `turn_usage_update` emitted for each → store contains 2 entries.
2. Aggregation matches `UsageManager.getCumulativeUsage`.
3. Reload session → usage persisted in chat history.
4. After a turn whose input tokens drop sharply (a `/compact` user message), the dial reflects the lower value and the "context compacted" pill renders above the next group.

Component test for `ContextDial.tsx`: dial color transitions at 70/90% thresholds.

## Key files

| File | Change |
|---|---|
| `src/shared/types/agent-types.ts` | Add `usage?: TurnUsage` to `MessageGroup` |
| `src/shared/agent-registry.ts` | Add `MODEL_CONTEXT_WINDOWS` constant |
| `src/server/orchestrator/usage.ts` | Per-turn breakdown API |
| `src/server/orchestrator/ws-handlers/post-turn.ts` | Attach usage; emit `turn_usage_update` |
| `src/shared/types/ws-server-messages.ts` | `turn_usage_update` |
| `src/client/components/ContextDial.tsx` | New component |
| `src/client/components/MessageInput.tsx` | Mount the dial |
| `src/client/stores/session-store.ts` | `turnUsage` slice |

## Cost-display unification

The original design used two cost surfaces in parallel:

1. A **session-cost pill** in the composer toolbar driven from `currentSessionUsage.totalCostUsd` (= `UsageManager.getSessionUsage()` → `usage_update` WS message). Authoritative.
2. The dial popover's **"Total cost" row**, computed by summing `costUsd` across whatever `turnUsage` entries the client had observed in this WS connection. Often **less** than the pill because it didn't see turns from before the connection or from outside chat-history.

This shipped a visible $1.31 vs $5.41-style discrepancy. The fix collapses the two into a single surface on the dial:

- The dial's trigger button shows the running session cost next to the K-token reading (`[icon] [K-tokens] [$cost]`).
- The popover's "Total cost" row reads from `currentSessionUsage` (authoritative) and is wired to open the existing `UsageModal`.
- The standalone cost pill, the `showSessionCost` setting, and its localStorage key were removed.
- `turnUsage` rehydration moved from "attach to the last message group of each turn in chat history" to "fetch from `/api/sessions/:id/history` (sourced from `usage_turns`)". `PersistedMessage.turnUsage` and `WsChatHistoryMessage.turnUsage` are gone; the `messages.turn_usage` SQLite column stays (read-only) for back-compat.

### Codex token-only usage

Codex app-server reports authoritative token telemetry via `thread/tokenUsage/updated` and the adapter emits it on `AgentResultEvent.tokens`, but the app-server does **not** report a per-turn dollar cost. `agent-listeners.ts` therefore records token-only turns in `UsageManager` with `costUsd: 0` instead of dropping them. This keeps `usage_update`, `turn_usage_update`, session turn counts, cumulative token totals, and `/api/sessions/:id/history` rehydration correct without inventing model pricing that the Codex API did not provide.

## Context occupancy includes cache tokens

The dial originally read the "current context size" straight off `TurnUsage.inputTokens`. That was wrong under prompt caching (the default for Claude Code): the CLI reports `input_tokens` as **only the uncached** portion of the prompt, so a turn that actually occupies ~70K of the window can report `inputTokens: 4` while the rest shows up as `cache_read_input_tokens` / `cache_creation_input_tokens`. The dial displayed "Context: 4 / 200K".

Fix: a shared `turnContextTokens(turn)` helper in `usage-types.ts` returns `inputTokens + cacheRead + cacheCreate` — the real context-window occupancy. Every "context size" surface now goes through it:

- `ContextDial` — the dial reading, fill %, level color, sparkline scaling, `wasCompacted()` detection, and the "Largest turns" rows (now sorted by, and labelled with, context occupancy).
- `useMessageHandler` — the `turn_usage_update` handler sets the UI store's `contextTokens` from `turnContextTokens(turn)` (drives the status-bar meter and usage modal).
- `session-data.ts` — rehydration on session attach uses `turnContextTokens()` for the last turn.

`inputTokens` alone is still used where it's genuinely wanted (the popover's "Input tokens" total, the usage modal's "Token totals" → Input row).

## Multi-call turns: use the last iteration, not the sum

The naive `inputTokens + cacheRead + cacheCreate` sum was correct for single-call turns, but wrong by an N× factor for **multi-call (tool-use) turns**. The Claude CLI's top-level `result.usage.cache_read_input_tokens` is the SUM across every API round-trip in the turn, so a turn with 10 tool calls reports ~10× the actual context — surfaced in the wild as "Context: 573.4K / 200K" for a single tool-heavy turn.

The CLI exposes the per-iteration breakdown in `result.usage.iterations[]` (added to `ClaudeResultEvent` in `claude-types.ts`). The LAST iteration's `input_tokens + cache_read_input_tokens + cache_creation_input_tokens` is the true context-window occupancy at turn end.

Plumbed end-to-end:

- `claude-adapter.ts` extracts `contextTokens` from the last entry of `usage.iterations` and emits it on `AgentResultEvent.contextTokens`.
- `agent-listeners.ts` passes `contextTokens` into `UsageManager.record()` and the `turn_usage_update` payload.
- New `context_tokens` column on `usage_turns` (migration 12) so the value is persisted and rehydrated by `/api/sessions/:id/history`.
- `turnContextTokens()` prefers the explicit `turn.contextTokens` when present and falls back to the cache-sum for legacy rows. All call sites (`ContextDial`, `useMessageHandler`, `session-data`) inherit the fix transparently.
- `tokens.cacheRead` / `tokens.cacheWrite` on `AgentResultEvent` keep their existing meaning (turn-wide sums) and continue to drive cost/billing rollups — only the dial's "current context size" reading switched to the last-iteration value.

### Claude-compatible providers report per-call usage in two different places

Every Claude-compatible provider ShipIt routes to omits `result.usage.iterations`
— DeepSeek leaves it out, Z.ai sends an empty array. So the reading has to come
from a per-call event in the stream, and **which event carries it differs by
provider**, which is why the adapter reads both into one
`latestCallContextTokens` field:

| Route | `result.usage.iterations` | `assistant` → `message.usage` | `message_delta` frame |
|---|---|---|---|
| Anthropic (first-party) | populated ✅ | populated | — (flag not passed) |
| DeepSeek (`deepseek:key`) | absent | populated ✅ | populated |
| Z.ai / GLM (`zai:sub`, `zai:key`) | `[]` | **all zeros** | populated ✅ |

The CLI snapshots an `assistant` event's usage from the call's `message_start`
SSE frame, and Z.ai sends zeros there, reporting the real numbers only in the
closing `message_delta`. That left GLM turns with no per-call reading at all, so
`turnContextTokens()` fell back to summing the turn's billing totals — which
multiplies context by the API-call count. Measured on `glm-5.3[1m]`, 2026-08-17:
a 3-call turn whose true final context was 26,145 tokens summed to 77,725, and a
real session reported **2.1M against a 1M window**.

The fix asks the CLI for the raw SSE frames (`--include-partial-messages`) and
takes the last top-level `message_delta.usage`. The flag costs one re-emitted
event per content delta plus a few small lifecycle frames per call (~440 lines
where a small turn had 8; each line is small — a `message_start` frame carries
the response's metadata, not an echo of the request — so the volume does not
grow with context). It is therefore passed **only on a service-routed spawn**:
the first-party Anthropic spawn has real iterations and keeps its argv
unchanged. The adapter consumes the frames and maps them to `null`, so nothing
extra crosses the container boundary.

The gate is per-route rather than per-provider on purpose. It means DeepSeek
pays the chunk overhead for a reading its assistant events already gave it —
accepted, because the alternative is a `serviceId === "zai"` test that puts
provider knowledge in the worker and silently mis-reads the next provider with
GLM's shape.

Precedence is unchanged: `iterations` first, then the last per-call reading from
either event, never the result totals. Within a call the wire order is
`assistant` then the closing `message_delta`, so "latest wins" resolves to the
delta — the protocol's final figure. Both orderings and the agreement between
the two sources are measured, not assumed: on DeepSeek under the flag the
assistant event and the delta read exactly 168 + 25,216 on the last call
(2026-08-17). Nested subagent events (a `parent_tool_use_id` on either the
assistant event or the frame) are excluded — defensively for the frames, since
every frame observed under the flag had it null, including on a turn that ran a
subagent. Zero and output-only usage is ignored rather than written, so a
provider that zeroes one source cannot empty a reading the other supplied. The
turn-wide result totals remain the billing source and are untouched.

Two limits are worth naming. **A provider that reports usage in neither
per-call place** still falls through to `turnContextTokens()`'s sum and can
therefore over-read — the bug class is narrowed to unmeasured providers, not
eliminated. And the reading is cleared at `run()`, `sendUserMessage()` and each
result, but **not on the adoption path** (`turn-adoption.ts` attaches listeners
without going through either entry point), so a turn adopted after an abnormal
end can inherit the previous turn's reading. That is pre-existing behaviour from
the DeepSeek fix; the delta source makes a stale value more likely to be
populated.

## Authoritative context window from `result.modelUsage.contextWindow`

The original implementation derived the context window from a static `MODEL_CONTEXT_WINDOWS` map keyed by substring. That's brittle: Claude Opus 4.7 ships with a 1M window, but the map's `"opus": 200_000` entry beat any future-model substring and pinned the dial at 200K. The Claude CLI already reports the real window in `result.modelUsage.<model>.contextWindow` — that's now the source of truth.

- `ClaudeResultEvent.modelUsage` and `ClaudeModelUsage` types added to `claude-types.ts`.
- `claude-adapter.ts` extracts the largest `contextWindow` reported across models in the turn (handles mid-turn model switches by keeping the more permissive value).
- `agent-listeners.ts` re-emits `model_info` with the authoritative `contextWindowTokens` from the result event, overriding whatever the static map produced on `agent_init`.
- The static map is still used (a) for the first frame before `result` arrives, and (b) for adapters that can't surface the field. `"claude-opus-4-7": 1_000_000` was added so even the first-frame fallback is correct.
- Backend-reported context windows are authoritative for the active session, including Codex profiles that expose less than a model's maximum API context. The static model map remains a first-frame fallback only; completion telemetry replaces it without model-specific reconciliation so the dial reflects the context the backend actually assigned.
- GPT-5.6's static fallback is Codex's 272K assigned window, not the model's larger API-advertised maximum. ShipIt invokes these profiles through Codex, so showing the API maximum before the first telemetry event overstates the context actually available to the session.

### OpenCode on a ChatGPT login

OpenCode reports no window, so the dial kept the catalogue window: 1,050,000 for GPT-6.1 Sol and GPT-6.3 Astra, while a ChatGPT login lets OpenCode use far less. OpenCode 1 is configured with a 272K input limit (`opencodeAccountConfig`), and OpenCode 2 caps input at the login's own per-model window: 500K for GPT-6.1 Sol and 272K for the GPT-6 models. Those are the `context_window` values in the model list Codex 0.177.1 bundles, and they match what OpenCode 2.2.5 was measured to cap at. A model that list lacks, GPT-6.3 Astra included, is taken at 272K, the value of every Astra so far; this is an assumption, not a measurement.

`openCodeAccountContextWindow` (`opencode-spawn-shaping.ts`) returns that input for the `openai` `sub` route on either OpenCode harness and nothing elsewhere. Both OpenCode adapters now name the turn's model in `agent_init`, so `agent-listeners.ts` sends `model_info` when every OpenCode turn starts: the capped input on a ChatGPT login, the catalogue window on any other route. A turn on a new route therefore replaces the previous route's figure before it runs. `GET /api/sessions/:id/history` sends the capped input as `contextWindowTokens`, which `loadSessionHistory` prefers over the catalogue window on reload; it uses the session's current harness and route with its last turn's model. `model_info` waits for the history load (`WAITS_FOR_HISTORY` in `useMessageHandler.ts`): the load seeds the dial from the last finished turn, and OpenCode sends no later window that would correct a starting turn's figure it overwrote.

## The current-context reading belongs to the session on screen

`ui-store.contextTokens` is a session-LESS global, and `ContextDialMount` falls
back to it for exactly the session that has no turns of its own. That makes every
writer of the field a potential cross-session leak, and both writers were one
(planning#482 — "sometimes I open a new session and the context window is already
a third full"):

- `loadSessionHistory` seeded it only `if (data.turnUsage.length > 0)`, so a
  session with no recorded turns never corrected whatever the previously-viewed
  session had left there. It is now authoritative in both directions: no turns ⇒
  `0`. (`modelInfo` deliberately keeps the one-directional seed — clearing it on a
  mid-turn foreground reconnect would hide the dial while a turn is running.)
- `handleUsageUpdate` / `handleTurnUsageUpdate` wrote it with no session check.
  The per-session socket is keyed off the ROUTE (`App`'s `wsSessionId`) while the
  handlers read the STORE, and a switch moves the store first — so the outgoing
  session's trailing usage landed on the incoming one. Both now drop a message
  naming another session; `appendTurnUsage` stays unscoped because it is keyed by
  the message's own session id.

This is the same hazard `TRANSCRIPT_SCOPED_MESSAGES` exists for. `usage_update` is
deliberately outside that set, on the grounds that these messages are "keyed by
their own `sessionId` inside their stores" — true for the per-turn series, and not
true for `contextTokens` (no key) or `currentSessionUsage` (keyed in the object,
read unconditionally by the dial). Scoping lives in the handlers for that reason.

### The guard covers the load's first suspension point only

Scoping the two WS handlers left the third writer of these fields — the
rehydration in `loadSessionHistory` — still able to write for a session the user
has left. The load re-checks `isStillActiveSession()` after its history fetch,
but the model / context-window / spend writes sat **below `await treePromise`**,
a second suspension point the check does not cover. By then the load has already
cleared `inFlightHistoryLoad` (the `finally` around the history fetch), so the
incoming load's `controller.abort()` finds nothing to abort and the outgoing
continuation resumes and overwrites whatever the incoming session just seeded.

The file tree is fetched from the session container while history is served from
the orchestrator's SQLite, so the outgoing tree routinely outlives the incoming
load — a starting container widens the window to seconds.

The symptom was a dial whose **model name and max context window** belonged to
the previous session while its **token count** was current — a 480K-token Opus
session reading `480.0K / 272.0K` against the previous session's GPT model, over
a spurious "type `/compact`" hint. The split is structural, not luck:
`ContextDialMount` selects `turnUsage[sessionId]` from the session store, so the
count and the per-turn bars are keyed by session and cannot go foreign once the
session has a turn of its own. `modelInfo` is a global the dial reads
unconditionally, and nothing rewrites it until a turn starts. `currentSessionUsage`
and the cumulative totals are read unconditionally too, so they went stale in the
same window without announcing it.

Fix: the usage block moved **above** the tree await, into the synchronous region
the existing check already protects. Nothing in it depends on the tree, so the
move is the whole fix — no second guard, and no new ordering to maintain. Guard
test: "a file tree still in flight cannot let the outgoing session reclaim the
dial" (`session-data.test.ts`), which gives every moved field a per-session value
and asserts all of them, so moving any one of them back below the await fails.

### `model_info` carries its session, because socket teardown is not a scope

`model_info` was the one per-session message on the wire with no `sessionId`, on
the reasoning that a foreign one cannot be delivered: `useWebSocket` nulls
`ws.onmessage` and clears `messageQueueRef` when the url changes. That protects
*delivery after teardown* and does not establish *ownership at dispatch*.
`useMessageHandler` drains the queue into a LOCAL array and dispatches the whole
batch, and clearing the ref cannot retract that array. A batch carrying
`session_forked` — which moves the active session mid-loop — followed by the
parent's `model_info` therefore lands the parent's model on the child.

So the message now carries `sessionId` (set from the turn's captured id at both
emitters in `agent-listeners.ts`) and `model-info.ts` drops a mismatch, the same
shape `turn-usage-update.ts` uses. Guard test: `model-info.test.ts`.

### A fork is a session switch, and has to go through the switch path

`handleSessionForked` adopted the child with a bare `setSessionId` and then
pushed the route. That order is why the reset never ran: `useSessionActivation`
calls `resumeSessionInternal` only when `urlSessionId !== sessionId`, and the
store had already been moved to match. The child inherited the parent's whole
session-scoped UI state — visibly the dial's model, context window and spend,
which a fresh fork has no usage row to correct.

It now calls `resumeSessionInternal(childSessionId)`, the one path that knows
what a switch must clear; the route effect still finds the ids equal and does not
repeat it. Guard test: `session-forked.test.ts` — the hook-level test
docs/144-rewind-fork-ux planned for D7 and never wrote.

### `usage_update` no longer writes the reading at all

Scoping fixed *whose* number reached the field; it did not make the number a
context occupancy. `handleUsageUpdate` set `contextTokens` from
`cumulativeInputTokens` — the session's LIFETIME sum of input tokens, which only
grows — falling back to `lastTurnInputTokens`, the uncached portion of one turn's
prompt, which under prompt caching is near zero. One overstates without bound, the
other undercounts heavily, and the field means "occupied NOW".

`turn_usage_update` is the authoritative reading, and every `usage_update` the
agent path emits is emitted alongside one — both live inside the same
`if (perTurnUsage)` block in `agent-listeners.ts` — so the coarse value was
overwritten a moment later in the ordinary case. The case where it was NOT: a turn
that reports no token telemetry (a Codex compact result) produces no per-turn row,
so the dial stayed pinned to the lifetime sum precisely when a compaction had just
FREED context. The write is gone; the last real occupancy stands until the next
per-turn row replaces it.

Consequences: `lastTurnInputTokens` / `lastTurnOutputTokens` lost their only
reader and are off the wire — the same figures ride `turn_usage_update.turn`.
`WsUsageUpdate.subAgent` stays, but no longer as the mechanism that keeps a
consult off the dial (nothing on this message reaches the dial now, and a consult
emits no `turn_usage_update`) — only as the attribution fact, which nothing else
on the message carries.

## Future extensions

- **Auto-compact** — a setting that, on reaching 90%, has the agent itself proactively run a compaction during its next turn (agent-driven, not a UI button).
- **Per-attachment size warning** — flag pasted text > N tokens at composer time.
- **Cost budgets** — per-session or per-day budget cap with a soft block.
