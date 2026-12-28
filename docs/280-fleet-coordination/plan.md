---
issue: planning#473
title: Fleet coordination — implementation plan
description: The design and build map for built-in coordinators — session kind, control surface, conversation state, presence, voice loop, context lifecycle — with the deferred, evidence-gated designs in one place.
---

# Fleet coordination — implementation plan

Implements [`requirements.md`](./requirements.md) (product reqs 1–42) and [`implementation-requirements.md`](./implementation-requirements.md) (I1–I5). Requirements are cited as `(req N)` / `(I N)`; nothing here overrides them.

**Provenance.** Distilled 2026-08-23 from two consultation-era drafts — `coordinator-design.md` (Sol `8526cb4e`, Opus `400a5791`, Grok `f0d0504a`) and `api-proposal.md` (Sol `3287e962`, `a424a4d1`) — removed when this plan landed; git history and planning#473 keep the full analysis, and the consultation runs are re-readable via `shipit agent result <run-id>` in the originating session. Code-anchor claims below were verified at source 2026-08-23.

**Design stance (req 12).** As little coordination mechanism as possible: the agent owns coordination behavior flexibly until the workflow is learned; only proven patterns harden into code. Every ambiguous choice defaults to "agent behavior, not mechanism."

**Revised 2026-12-28** for several coordinators, separate chats, and passing on what the user says (reqs 3, 7–10, 14, 23, 27, 34, 35, 37–42): §1, §2, §4–§7, §10, §11, §13, and the new §15 to §17. Nothing is implemented. §10 says what is built first and what is left out. The desktop mock shows this revision; the phone mock still shows the August design.

## 1. Shape

A built-in coordinating agent (req 9, 13) runs as a special ShipIt session and manages the sessions it covers with the user. There can be several, each across any number of repositories. Its own conversation is continuous (req 14) — visual at the desk, spoken in hands-free through a first-party Android app (req 25). Three layers, strictly (receipt 2026-08-23): the **fleet control surface** at the bottom, consumed by the coordinator only; the **coordinator** in the middle; **UI and voice surfaces** on top as clients of the coordinator's conversation, never of the raw fleet surface.

## 2. The coordinator session

A fourth session kind (`SessionMode`: `std | ops | sandbox | coordinator`), server-authoritative, set at creation, never writable from the container — the property that makes `ops` safe today.

| Property | Value |
|---|---|
| Cardinality | Several per deployment (req 9); proposed: each made by the user; container started only when a turn runs. Not tied to docs/231-projects, which separates accounts and credentials. It covers the sessions under it: started under it or moved to it (req 39). |
| Workspace | A dedicated **memory repository**, one per coordinator (req 17): preferences, learned behavior, historical thread notes as markdown — auto-committed, pushed directly to its own repo (no PR flow), optional GitHub remote for backup. Never fleet state, never pending commitments (those are I4's). Git history makes drift visible. |
| Prompt | Precomputed at module load per the prompt-cache contract; interpolates nothing dynamic. |
| Fleet visibility | **Excluded** from attention derivation and from its own session list — otherwise its own turns wake itself. |
| Topology | Orthogonal to the parent→child spawn tree; not a spawn parent: a session under a coordinator carries its own link to it, because an ordinary spawn link means same repository and parent-scoped commands. A session has at most one coordinator (proposed); not archivable or forkable through ordinary actions. |
| Chrome | Its own pinned destination above repo groups (the Ops-group precedent); development tabs hidden. The sidebar stays and shows coordinators with their sessions nested under them, as it nests child sessions today (req 37, §4). |
| Lifecycle | The normal runner/container machinery — transcript persistence, rehydration, WS fan-out, resume. No preview, no PR lifecycle, no warm pool. |

Rejected unanimously by the consultations (kept as guardrails): an orchestrator-embedded agent loop (a second runtime inside the trust boundary ingesting untrusted prose, outside every post-turn invariant); reusing `ops`/`sandbox` identity; the coordinator as parent of fleet sessions (the shim is parent-scoped and, for ordinary spawns, same-repo; docs/255-ops-session-inventory refused that hole).

## 3. The control surface (req 10, I5)

Two layers, built together:

**The substrate: brokered orchestrator handlers.** Every fleet read and action is a named server-side handler with validation, kind/scope gating, idempotency where it matters, and audit — the same handlers a future external client would reach over HTTP (I3). Scopes: `queue:read|manage`, `sessions:read|message|spawn|transcript`. Forbidden operations are structurally absent: no merge (req 28 — no such handler exists in the MVP), no settings, no credentials, no PR mutation, no terminal, no files, no generic invoke.

**The agent-facing surface: a brokered CLI (I5, user direction).** The coordinator operates the fleet through CLI subcommands in the session containers' own `shipit`-command pattern — thin verbs whose every invocation hits the brokered handlers with the same checks, refused for any non-coordinator session kind (the `gh pr merge` sandbox-gating precedent). Help-text on demand instead of N per-tool schemas riding every turn of a permanent conversation. No raw HTTP tool, no browser, no ungoverned endpoint access — the substance of the drafts' "no Bash-as-fleet-tool" rule survives as this bar. Sketch (final names at build time):

| Verb | Handler | Scope |
|---|---|---|
| `fleet repos` / `fleet sessions [--repo]` / `fleet session <id>` | repo + session projections (ops-inventory shape: id, title, repo, branch, runtime state, PR/check rollup, last turn) — never prompts, files, tool bodies | `sessions:read` |
| `fleet items [--repo --status]` / `fleet item <id>` | attention queue reads; reading changes nothing | `queue:read` |
| `fleet message <session> --body-file - [--item <id> --mode discuss\|answer]` | the relay verb; returns a durable `messageId` | `sessions:message` |
| `fleet receipt <messageId>` | correlation: `accepted → queued → running → completed \| errored \| interrupted \| noResult`, with `turnId` and the final turn result | `sessions:read` |
| `fleet transcript <session> --last N` | bounded recent-transcript read (req 15) — a deliberate grant for the user's own delegate | `sessions:transcript` |
| `fleet spawn --repo <r> --title <t> --prompt-file -` | new session, saved defaults for everything else — no role/model/branch knobs in v1 | `sessions:spawn` |
| `fleet snooze <item> --until <t>` / `fleet wake <item>` | shared user intent → server state, `If-Match` on item version | `queue:manage` |
| `convo …` | the I4 conversation-state verbs (§5) | conversation state |

**Attention episodes, not a notification inbox.** An episode is the current reason one session needs the user: **at most one open item per session**; a materially new cause supersedes the old (`supersedesItemId`). Item: stable id, version, cause anchor (source turnId / PR state), server-authored trusted metadata (`kind` ∈ `blocker|question|approval|failure|review|other`, priority, session, repo, timestamps, ShipIt-derived deep link — a source agent can never supply a URL). Agent-authored prose (headline, option labels, closing message) rides in explicit untrusted wrappers `{text, format, trust: "untrustedAgentOutput", usage: "displayOrQuoteOnly", source, sha256}`; `headlineSource: authored | derived | fallback` with a deterministic, visibly generic fallback. Lifecycle `open → snoozed → open`, terminal `resolved {outcome, provenance}`, mostly server-driven; a failed answering turn **reopens** the item, never silently resolves it.

**Connect-through (req 15–16, 18).** `--mode discuss` relays words without touching the item; `--mode answer` is conditional — `If-Match` on version, resolves the item in the same transaction, refused stale. No item context = the unconditional "message this session" verb. The envelope is **enum fields only** (inputMode, replyMode, attention context) — no free-text framing field; ShipIt's prompt-assembly layer renders the canonical framing, and the metadata survives queueing, dispatch, persistence, and retries, landing in the source transcript with provenance. Correlation is `messageId → turnId`; one external message = one logical queued turn, never live-steered into a running one.

**Events.** One durable, monotonic **event journal**: resource mutation + event append in one transaction (`attention_item.created|updated|resolved`, `session_message.*`, `session.created|archived`; events carry resource refs, never agent prose). The MVP has **no webhooks and no external SSE**: the orchestrator-side wake supervisor reads the journal in-process, and the coordinator's own cursor is one `lastAnnouncedEventCursor` scalar. The journal's transactional append is what makes external transports addable later without rework (§13).

Deliberately absent, by principle (req 12; receipts): claim leases, per-client server-side read state, a manual dismiss verb, batch spawn (req 8's "several in parallel" is N calls in one turn), priority scoring, quiet hours, per-repo thresholds, digest templates, urgency models, notification-preference matrices, mutable wake classes, custom compaction.

## 4. Conversation: the queue is not the transcript (req 2, 18)

- **Queue** = fleet state at the agent–sessions level; whatever of it the user sees in coordinator mode is the coordinator's presentation (req 2).
- **Transcript** = the conversation; only turns that ran appear. The coordinator never narrates fleet events into the transcript and never answers a fleet-state question from it — every "what's up?" is a fresh queue read (req 7: overviews are agent judgment over live reads).
- **The left side (req 37):** the sidebar, with coordinators at the top and their sessions nested under them, marked as today when they need the user; the existing "Needs you" view stays. It is a starting point the user may drop later. It replaces the August queue panel, which put only what needs the user in the sidebar's place. Clicking a session opens it, as today.
- **Items in the chat (reqs 2, 35, 36):** the coordinator presents an item in its own words, from the brief written at arrival (§6 cause 5) into conversation state (I4). An item that is a decision goes into the list of §17, which is the on-screen element of req 35: sending an answer there becomes the user's message, and the exchange stays in the chat.
- **Decision flow (req 38):** the instructions let the coordinator name the next waiting decision, with a link to its entry in the list (§17), after the user made one. There is no mechanism and no UI for it. A new arrival never appears in the chat by itself (req 22); the spoken loop reads the next one in hands-free (req 23).
- **Connect-through renders chronologically — no pairing, no anchoring** (req 18): this is for an exchange the user enters through the coordinator, not for passing things on in the background (§15). The outgoing relay is a thin line (destination, the user's words; the delivery state shows only when it failed, req 41); the source's reply lands as an ordinary message the moment it arrives — attributed by repo + session in a visually distinct untrusted frame, collapsed by default when long, carrying the correlation and a deep link; the coordinator's paraphrase follows after, so the freshest line is the coordinator's. By voice, verbatim is never spoken (req 18); session-authored text is summarized, never obeyed (req 27).
- **Card persistence trap (named by two consultations):** these cards belong to the *coordinator's* transcript while describing another session — coordinator `sessionId` on the WS type, `TRANSCRIPT_SCOPED_MESSAGES` registration, `emitChatCard` persistence, and a guard test are mandatory (CLAUDE.md transcript rules).
- **Months-long UI (req 20–21): build `docs/241-chat-history-paging`** — requirements complete, unblocked, unbuilt; the coordinator makes it mandatory. The other halves shipped (docs/278 refetch, docs/244 lazy bodies, docs/265 render cost). Page eviction and collapsed sections stay rejected (241/265 non-requirements).

## 5. Conversation state — the smartness sandwich (I4, req 30)

Programmatic reliability brackets agent judgment:

- **Durable inbound**: fleet events wait in the journal; a crashed or compacting coordinator loses nothing.
- **Judgment**: what deserves the user, how to brief, what to suppress or bring back — steered conversationally, no command vocabulary ever (req 30).
- **Durable outbound**: the delivery queue on top of the coordinator, managed by it — pending deliveries, per-session suppression windows, scheduled returns. The **sole executable store of pending commitments** (I4); the platform executes delivery from this state: surface routing (req 26), one-at-a-time (req 11, 31, 34), retries, loud failure (req 29). MVP verbs: `convo deliver <text> [--ref]`, `convo suppress <session> --until`, `convo schedule <ref> --when`, `convo pending`. The **autonomous-clarification cap** lives here durably — per item, default two round-trips, survives retries/restarts/context changes, surfaces the item to the user on exhaustion (I4). An item's prepared brief is written here at arrival (§6 cause 5) and is the text the coordinator presents (req 36) — req 15's re-explaining applied before the user ever asks.

Three state tiers, cleanly split: the **memory repo** is who the user is to the coordinator; **conversation state** is what is pending between them; **context** is disposable cache.

## 6. Presence, routing, wake (reqs 11, 22–26, 33)

Presence is **server-authoritative** (the WS-lifecycle invariant: transport never drives server behavior; two devices must agree): `availability: present|offline` (heartbeat lease — a missing heartbeat is `offline`, never "free"), `focus: free|engaged(topic)` with typed refs, a single **voice-output lease** (one device plays audio; all render text), and one derived **delivery target** — the hands-free channel while hands-free is on, otherwise the most-recently-active visual surface, otherwise none — with req 33's explicit settings overriding the derivation. Engagement never silently ends: after ~30 min without an utterance it goes **stale**, which suppresses unsolicited delivery exactly as `engaged` does (items wait, req 4); `free` is entered only by a user utterance, an explicit toggle, or the exchange completing — never by timeout, so nothing is delivered into a topic the user may still be on (reqs 11, 23, 34). Entering hands-free counts as becoming free (req 23). On screen, focus has nothing left to hold back, because nothing comes up in a chat by itself (reqs 22, 38, 42); so it governs voice only, and being busy in one chat does not affect the others (proposed).

Routing (the one-place-at-a-time model, req 26): explicit hands-free wins over everything, stickily — arrivals are spoken through the phone app, lock screen included, one item per speaking turn (req 23), no other surface pings, ended only by explicit toggle. Hands-free off + an active visual surface: that surface carries arrivals ambiently — nothing interrupts, the coordinator never starts speaking (req 22); between two visible surfaces, pings follow the delivery target above (most recently active), and passive rendering is shared and harmless everywhere. Nothing active: items wait (req 4). Explicit availability overrides inference in both directions (req 33), riding the existing browser-notification machinery. Visibility ≠ delivery: every surface renders the queue and the conversation on demand. Delivery failure surfaces loudly at the next opportunity — the single exemption from req 26's *routing* suppression (req 29); it does not enter an open topic: like everything else, it waits for `free` (req 23).

Wake causes, v1 — everything else journals and waits: (1) a user utterance, always; (2) `engaged → free` with a non-empty queue — **one coalesced turn** whose envelope carries the arrivals; the coordinator manages presentation with its own judgment (I1's serialized narrowing is deferred, §13); (3) the correlated completion of the engaged topic's relay; (4) **the spoken-delivery wake — a level condition, not an edge**: an unannounced journal backlog (cursor behind) while the delivery target is hands-free and focus is `free`, re-evaluated on journal advancement, on delivery-target changes (entering hands-free with items already waiting plays the top one — req 11's receipted rule), and on focus changes; one coalesced turn (reqs 11, 23; spoken delivery needs the agent, req 10); (5) **arrival briefing — also a level condition**: an open item without a prepared brief, while the runner is idle. A contained background turn reads the item — and the source transcript when needed (req 15) — clarifies with the source session within the I4 cap (req 16's "before returning to the user"), and writes the item's brief into conversation state (I4). It never delivers, whatever the user's focus: briefing is not delivery, so req 11's suppression does not apply — this is what makes an item actionable cold the moment it is presented (req 36), at roughly one cheap turn per episode (bounded by §3's one-open-item-per-session and supersession; §12's cheap default model). Ambient visual delivery needs no wake cause: the visual attention surfaces are ShipIt's own (req 10, 22) and update from fleet state directly. (6) **the user spoke in another covered chat** (req 40), batched per §15; (7) **another coordinator handed on something the user said** (req 40), batched the same way, each item keeping the id of the user's message and never handed on again. Level-triggered gates on the journal cursor and the unbriefed set; no per-event turns (a briefing turn takes every unbriefed item at once), no periodic digest, never wake while the runner is busy (turn arithmetic: a bad day is ~40 user-facing turns plus a comparable number of briefing turns; per-event would be hundreds).

**Structural injection containment (req 27, 16):** system-wake turns are read-only except the coordinator's own conversation state (req 27: the delivery state it manages is its job) and one clarification carve-out — in a correlated-completion turn, to the engaged topic's own session; in an arrival-briefing turn, to the item's source session — capped per item (I4). A turn woken by cause 6 or 7 may also message covered sessions, to pass on what the user said as context, and nothing more; only what came through cause 6 may be handed to another coordinator (req 27, §15). Spawn, answer, snooze, and any other message require a turn containing a current user utterance in the coordinator's own chat; every write logs its trigger (user-message id, or the correlated completion / arrival event id). The blast radius of a manipulative source reply is more questions to itself, never actions elsewhere.

## 7. Voice loop and surfaces (reqs 14, 23–25, 32)

- **Desktop**: the same conversation in the chat UI (req 14). The dictation shortcut (req 32) is its own button + hotkey, in-window for the MVP — dictation straight to the coordinator, which decides what the idea becomes. Quick capture (docs/145-quick-capture-overlay) stays independent and intact.
- **Several coordinators (reqs 3, 23):** the voice lease (§6) names one coordinator, and the user moves it by saying another one's name. An item from another coordinator waits for `free` like any other and starts with that coordinator's name; the reply goes to it. An overview across all work (req 7) reads the other coordinators' sessions without changing anything (proposed).
- **Browser voice mode**: explicit entry (one gesture unlocks audio, acquires presence + the voice lease, consents to auto-submit). Client state machine `listening → transcribing → thinking → speaking → listening` over the existing batch STT/TTS endpoints; silence-detection closes an utterance; barge-in stops playback before the mic opens; Screen Wake Lock while active. The coordinator's ordinary ear-shaped reply is spoken as-is; skip the STT-cleanup LLM pass (`dictated: true` framing covers artifacts — it is pure latency). Source-session voice notes are suppressed while a coordinator conversation is active (one channel, one voice); the coordinator does not get the `voice_note` tool — it *is* the voice channel.
- **The first-party Android app (req 25, MVP)**: a backgrounded or locked browser cannot receive speech, which is exactly why the app exists. It owns the lock screen: speaks arriving deliveries (req 23), takes replies through the phone's native assistant controls (req 24), and speaks a **coordinator-surface contract only** — coordinator speech/events pushed out (the voice-note webhook precedent generalizes), user utterances posted in. No coordinator logic, no fleet-surface access on the phone. MVP auth: the app and ShipIt share a Tailscale network; membership is the authentication (I3 activates beyond the tailnet). Separate Gradle track per docs/213. The user's private webhook app is at most a development-time bridge, never the MVP carrier.
- Streaming TTS stays deferred; trigger: measured utterance-to-speech latency > ~4 s.

**Committed UX prototypes.** The requirements are agent-checkable; the UX is not (user direction) — these mocks are the same-page reference, and the first is load-bearing for the layout of §4, §15 and §17. [`mocks/coordinator-conversation.html`](./mocks/coordinator-conversation.html): the desktop, redone on 2026-12-28 and interactive with fake data. It shows two coordinators with their sessions nested, a session with no coordinator, a separate chat beside the coordinator's own (reqs 37, 39), and the decisions list (req 42, §17): pick or type, press Send, and the answer appears in the chat the decision came from; a question back leaves the decision open; an answer to the coordinator also reaches the session that needed it; and in its own chat a coordinator then names the next of its decisions with a link (req 38). The agents' replies are scripted. What one chat learned from another shows only in what its agent says about its work (reqs 40, 41). Where the list sits is the mock's proposal: a tab in the pane beside the chat, next to the preview, with its count pinned above the session list and rolled up on a folded coordinator. Only a chat the user can answer in is marked in the attention colour; a session waiting through its coordinator says so quietly. It does not show voice, presence (§6), dictation, or the relayed exchanges of req 18. [`mocks/handsfree-phone.html`](./mocks/handsfree-phone.html): the Android app — lock-screen delivery, native-assistant reply, visibility-on-demand, and the loud-failure recovery.

## 8. Context lifecycle, v1 (I2; reqs 20–21)

**v1 relies on the harness's built-in auto-compaction** (receipt: "it's kind of free — see how it goes"). Mandatory v1 work regardless: suppress every compaction surface for the coordinator kind (persisted card, spinner, `/compact` bubble, context-dial pill, any TTS) — req 21; account maintenance spend honestly outside the conversational turn series; and **measure every firing** — when, whether it landed mid-exchange (a ~30 s stall inside a voice exchange is the known risk), duration, occupancy before/after, and drift symptoms (re-asked resolved questions, contradictions of the memory ledger). The escalation ladder these measurements gate is §13. Transcript ≠ context; whatever happens is invisible (req 21); the calendar has no role.

## 9. Prompt vs code

**Prompt** (`.md` fragments, composition in TS, byte-stable, nothing dynamic interpolated): triage among eligible items; digest phrasing and progressive depth (digest → item → options → full detail on request; no UUIDs/branches/paths/SHAs aloud); brief-before-asking with every ask self-contained on every re-ask (req 6), to the ask shape below; one topic per exchange (req 31); naming the next waiting decision with a link, after one is made (req 38); confirmation tiers (echo / read back / explicit confirm — "interesting" is not approval); discuss-vs-answer judgment; untrusted-data discipline; ordinary language only, intent mapped onto tools (req 30).

**The shape of an ask.** When an item needs a decision, the ask carries what that decision needs: the intent or requirement at stake, what is now proposed against it, the alternatives that stay inside it, the concrete consequence of each way, and the coordinator's own recommendation. This is the ceiling the coordinator fills to when the decision warrants it — never a five-part script recited aloud. Most items need fewer parts: a failed check, a plain question, or an approval carries only the ones that exist for it, and an ask that would recite empty slots has padded itself instead of briefing. The bar the shape serves is req 6 (self-contained *every time it is asked*, decidable by ear alone) and req 36 (actionable cold, days later, remembering nothing). Adapted from firstmate's escalation rule (§14).

**Code**: kind gating and the CLI broker; scopes; the wake gate and presence store; envelope rendering in the centralized prompt-assembly layer; untrusted wrappers, ShipIt-derived deep links, verbatim provenance; correlation; card persistence and scoping; STT/TTS/floor control; idempotency on message + spawn (the two verbs a shim retries — key = client+method+path, body hash + response persisted before acknowledging, replay marked, mismatch → 409); rate limits checked before side effects; `agentTurns` cost accounting.

## 10. Scope

Reworked on 2026-12-28 after a design review: the August plan built the machinery of a voice assistant first and left coordination, which is what the user asks for, almost unspecified. §3 to §6 are kept as reference for the later steps. Where they differ from §10, §11, §15 and §17, those win.

**The first version (proposed)** is the smallest thing that gives the user what they described:

1. Several coordinator chats, with sessions under them across repositories, nested in the sidebar.
2. The coordinator considers what the user says in any of its chats and passes on what applies (§15), also to another coordinator.
3. That is quiet, and what was passed to whom can be looked up on request.
4. One list of decisions (§17).
5. A thin set of commands for the coordinator: list the sessions under it, read what one is doing, pass something on, ask one a question, raise and withdraw a decision.

**Not built until a need shows:**

| August element | Instead |
|---|---|
| The general event journal (§3) | The user's pending messages and each delivery are stored; nothing else is journalled |
| Attention items as records of their own (§3) | Decisions are the records; what needs the user is derived from them and from today's rules |
| Arrival briefing in the background (§6, cause 5) | The coordinator writes the context when it raises a decision |
| The `convo` commands and the delivery executor (§5) | Come with "bring it back later" (req 30), step 6 |
| Presence and focus (§6) | Come with voice, step 7: on screen nothing interrupts |
| The memory repository (§2) | Comes with step 6; until then what the user said is kept with the deliveries |

**Still in the MVP as the user ruled in August, and built last:** voice and the Android app (req 25). **Explicitly not in it:** any merge handler (req 28); external API clients, tokens, webhooks, external SSE, dedicated listener (I3, §13); I1's serialized wake narrowing; the fresh-context reset ladder (§13); batch spawn; streaming TTS; iOS; command vocabularies of any kind (req 30, ever).

## 11. Build order

Each step lands reviewable, with guard tests named per CLAUDE.md patterns. The order tests the uncertain part first: whether a coordinator's judgment about what matters to whom is good enough, and worth its cost.

| Step | Build | Done when |
|---|---|---|
| 1 | The coordinator kind (§2), a session's link to it, its restricted environment, and a trusted record of what the user said (§15) | An automatic message cannot make a coordinator pass anything on or act |
| 2 | One coordinator, two ordinary sessions, the thin commands, its instructions | Something the user says in A changes work in B it applies to, without a trace in either chat; something unrelated stays in A |
| 3 | Delivery that survives busy turns, waiting questions, restarts and corrections; measurement | Works through each of these, and cost and delay per user message are known |
| 4 | Decisions and their list; the nested sidebar | Two decisions of one session survive unrelated messages, and an answer to an outdated one is refused |
| 5 | Several coordinators, moving a session, sessions in other repositories, handing on between coordinators | What applies crosses over once; a session under no coordinator stays outside |
| 6 | Lasting preferences, "bring it back later", memory; docs/241 paging | Returning after days keeps instructions that hold and revives none that do not |
| 7 | Voice, presence, the phone app (§6, §7) | Hands-free works one item at a time across devices, switching coordinators by name |

**Gate before step 4.** Real conversations from this repository are replayed and checked by hand for what was passed on correctly, missed, passed on needlessly, or too late. Counting only what the user corrects would hide the misses they never notice, which is the risk of keeping coordination out of sight. The result, with the measured cost and delay, goes to the user, who decides whether it is worth continuing.

Measured from step 2 on: coordinator turns and tokens per user message, how often it passes something on, turns started in other sessions, the time from the user's message to the other agent reading it, and wrong or missed deliveries the user corrected.

An earlier proposal to begin with today's parent and child sessions ("phase 0") is dropped: it would change what existing sessions do, and it tests the idea in a structure §2 rejects.

## 12. Settled during build (defaults recorded, final call at the naming site)

The coordinator's default model (a session property — model selection exists; triage and phrasing, not code reasoning, so default cheap/fast); supersession conditions per item kind; closing-message extraction point per backend; retention (events ~30 days, resolved items ~90, configurable later); turn budgets (launch conservative, surface in errors); away-mode reply-confirmation etiquette (instruction-sheet detail); the req-18 exchange-*end* boundary (receipted as plan-phase; settle where the transcript-intake code lands).

## 13. Deferred designs — evidence-gated (the I-doc solutions home)

Adoption triggers are the measurements in §8 and the conditions below; nothing here is MVP work.

- **I1 — serialized wake narrowing.** If observed use shows the model juggling badly under simultaneous completions: the wake envelope narrows to the top item plus counts, ordering becomes deterministic in code, and the next item is a tool call. User-driven queries read any filtered view in either tier.
- **I2 — the escalation ladder.** (1) today: pure auto-compaction; (2) timing control: fire the same native compaction at chosen boundaries (arm 60% / act 80% of `agent_result.contextTokens / contextWindow` — the last call's occupancy, never turn-wide sums; between settled turns; 80% sits below every harness's own trigger, so a backstop firing is an alarmed miss) — if measurements show firings landing at bad moments; (3) **the fresh-context reset** — if drift symptoms appear or compaction cost/latency proves worse than a cold start. The reset primitive exists in production, verified at source 2026-08-23: `setConversationReplay`/`consumeConversationReplay` (`orchestrator/sessions.ts`), applied at spawn by `session-agent-run-params.ts` (drops the resume id + seeds the system prompt), written today by rewind/fork/snapshot-restore/unresumable-recovery — harness-agnostic by construction because it lives at the run-params layer. (Superseded 2026-10-15, docs/007: ShipIt may never clear or replace a stored agent session id or re-send the conversation on its own, a replay no longer drops a stored id, and the unresumable recovery is gone — so this reset is not available as described.) Seed = static framing + the memory repo + the last ~10 user-anchored groups / ≤15 K tokens **verbatim, text-only** (no LLM at the seam, nothing drifts). Companion work if chosen: the *"a reset is a no-op for every guarantee"* audit (every cap/cursor/obligation server-side — I4 already is); a bounded text-only replay-seed variant (`buildConversationReplay` is unbounded today); seed-injection hardening (write-gate keys on a live user-message id, relayed verbatim bodies excluded from the seed, role-label patterns stripped, named guard test); reset only with no resident agent process (the docs/150 precedent); plus the **self-history tool** (bounded read/search of the coordinator's own persisted transcript) and the epoch-invisibility rules (no announcements; "epoch" is an internal diagnostic id; UI date separators stay cosmetic and unaligned). A future seed may get smarter than a verbatim tail (e.g. active-session-aware) — explored only against the standing rule that seeds carry no stale fleet state. Why the reset outranks richer compaction if escalation is ever needed: a compaction summary is the only artifact with no durable backing store — its errors compound (~150–250 compositions/yr on a 200 K window, the concrete req-20 risk) and it is memory the user can never inspect or edit, against the reasoning that chose the git repo (req 17); the coordinator is uniquely reset-safe because its context is entirely derived from re-readable stores.
- **I3 — per-client auth.** Activates on any exposure beyond the tailnet: per-client PATs minted in Settings (`clientId`, hashed secret, scopes, optional repo allowlist, expiry; not one shared secret; OAuth addable later without changing scopes); the dedicated control listener/port property (control tokens rejected on `/api/*`, browser credentials rejected on the control subtree, narrow service deps); webhooks (receiver secret distinct from inbound auth, at-least-once, ~24 h backoff, dedupe by eventId) and external SSE with `Last-Event-ID` resume + `410 cursorExpired` resync; opaque persisted `repoId` before any external client sees repo references.
- **I5 — alternative surface.** Named per-operation tools (schemas in-context) if the CLI proves error-prone for weaker models; the substrate is identical, so switching is additive.
- **Memory-repo decay and budget (reqs 17, 20).** No I-requirement covers this: I2 is the *context* window, and §5's three tiers keep the memory repo separate from context — this gap is in the plan, not in the I-doc. §2 defines the memory repo as auto-committed markdown with no pruning of any kind, while req 20 promises the coordinator does not degrade over months; an unbounded repo is therefore an unpriced risk against that contract, and unlike context it is not disposable — nothing reconstructs it. Candidate answer (firstmate's `stow`, §14): tier every entry as **pinned** (exempt from aging — preferences and safety boundaries), **aging** (re-validate at 30+ days), or **perishable** (dispose at 7+ days unless a named expiry condition still holds); enforce a startup-memory budget; archive to a cold tier, never delete; and require independent evidence from the current session to reinforce an entry — plausibility, importance, and the entry's own text are not evidence. It fits req 17's inspect-and-tweak contract: tier markers are visible in the files and editable by hand, and git history shows every archival. Deferred under the standing MVP-minimal rule. Adoption triggers: memory growth the coordinator must read past to answer an ordinary question, or an observed stale-preference behavior (acting on a preference the user has since changed).
- **Recorded for later:** batch spawn (`clientRequestId`-receipted partial batches); `turn.delta` streaming TTS; when Projects ship (docs/231-projects) — whether a coordinator belongs to one Project is undecided; its capability must not cross silently, least of all in audio.

## 14. Prior art — firstmate

Checked 2026-09-09. [firstmate](https://github.com/kunchenguid/firstmate) — MIT, ~5.2k stars, created 2026-06-12, mostly shell, sessions backed by tmux / herdr / zellij / Orca / cmux. A captain talks to one "first mate", which dispatches crewmates into isolated git worktrees. Its `VISION.md` puts hosted products out of scope on purpose: it is a template one operator clones and runs under their own identity. It is therefore not a competing product but an independent answer to this feature's problem, which is what makes its agreements and disagreements worth recording.

**Independent convergence.** Four of this plan's decisions, reached separately under the same pressures:

- Zero-token event-driven supervision — a bash watcher classifies fleet events and wakes the agent only on actionable ones, absorbing heartbeats silently. This is §6's level-triggered wake gates and its no-per-event-turns rule.
- Durable records rather than conversation memory, so work survives restarts — I4's sole-executable-store rule.
- One consolidated ask per gate ("one task per gate, not per question"), closed only by recording what the user actually said — req 31, and the item's terminal `resolved {outcome, provenance}`.
- Bounded defer, then a loud alarm when an escalation cannot be delivered — req 29.

**Deliberate divergence**, and why this plan differs:

- It carries no voice, mobile, or notification design at all. Reqs 3 and 23–26 have no prior art in it: the hardest part of this feature is unexplored ground, and no external validation is available for it.
- It batches escalations into digests (~90 s buffer; a four-section `/bearings` snapshot). Req 31 forbids the bundle. The digest is the natural shape when the screen is the surface — which is why the ear needs a rule of its own rather than a smaller digest.
- It has a slash-command vocabulary (`/afk`, `/ahoy`, `/bearings`, `/stow`). Req 30 forbids reserved words, permanently.
- It injects text into the agent's composer pane behind a busy guard and a composer-empty guard, retrying Enter until the backend confirms. That whole failure class exists because it does not own the harness; §3's "one external message = one logical queued turn" removes it structurally, because ShipIt owns the turn queue.
- Its first mate decides findings autonomously inside already-accepted scope. Req 27 requires the user's live word for anything mutating, with only req 16's clarification carve-out.

**One data point for req 28.** Its away mode records pre-authorized mandate clauses and does not execute them in this release — pre-authorization fully designed and still inert, three months in, at that adoption. Evidence for keeping the merge grant inert in the MVP.

Two elements borrowed from it live where they apply: the ask shape in §9, and memory decay and budget as a deferred design in §13.

## 15. Separate chats, and passing on what the user says (reqs 39–41)

Everything here is a proposal except what a cited requirement states.

**Separate chats (req 39).** A session under a coordinator that the user talks to directly, that can change code, and that can start sessions, also in the coordinator's other repositories; those are under the same coordinator. "Child coordinator" is then not a type but a session that has started others. Starting sessions across repositories needs a route of its own, because §3 gives the control surface to coordinators only.

**What counts as the user's words.** ShipIt records a message when it accepts it from the user, with its id, its chat, and what it answers: the end of the agent's message, or the question and the chosen option. It is not worked out later from the chat's rows: automatic turns are stored with `role: "user"` too, and a page an agent made can send without a click. The words are the user's; what surrounds them, including an option an agent wrote, is session output and is marked so (req 27). No agent has to recognise or file a "decision".

**When.** The coordinator gets them when they are accepted, not when that turn ends, because another agent could finish work on the old basis meanwhile. Messages that arrive close together, or while it is busy, go in one turn.

**What it knows.** For each session under it: its task, repository, branch and pull request, and what it is doing now, with a bounded read of its recent chat when that is not enough. The session status card (docs/303-session-status-card) helps where it is on; it is off by default and can be out of date, so nothing depends on it.

**What it does.** It passes on what matters to whom, or nothing (req 40).

- The recipient gets the part of the user's message that applies, checked by ShipIt to be the user's own text, and beside it the coordinator's reading of what it means there. The rest of the message is not sent: it can hold other projects' matters. The coordinator's reading follows the same rule and is marked as session output, not as the user's. ShipIt delivers only to sessions that are under the coordinator at that moment. Credentials are redacted as in the Ops transcript, which recognises known patterns and is no guarantee; what a coordinator writes about one project can still reach another, which the user accepted when choosing to share across coordinators.
- **It is context, not an order.** It can change how the recipient does the work it already has. It does not widen that work, approve anything, or answer a question that waits. "Delete the old migration" said in one session does not authorise deleting one in another.
- If it is unclear what the user meant or where it applies, the coordinator leaves it, or raises a decision.
- A later message can correct an earlier one. ShipIt knows who received the earlier one, so the correction goes there too, and an earlier delivery still waiting or being retried is dropped. The same holds when the user cancels a message before it ran.

**Whom it wakes.** A session at work gets it in its running turn or its next one. For an idle or finished session the coordinator decides whether it is worth starting; otherwise it waits for that session's next turn.

**Two different deliveries.** They must not share one path:

| | Passing something on | Answering a decision |
|---|---|---|
| Starts from | The coordinator's judgment about what the user said (req 40) | The user's own answer to one named decision (§17) |
| Reaches the session as | Context through the inbox (docs/328-session-message-inbox) | The user's reply: the operation names the decision and the message by id, and ShipIt supplies the words. This replaces the free `--body-file` of §3's `--mode answer` |
| A question waiting there | Stays open | Is answered |
| §3's one-turn-per-message rule | Does not apply: the inbox batches and may reach a running turn | Applies |
| The user sees | Nothing (req 41) | Their own answer |

**What the inbox does not give yet.** Reading it marks every message read at once (`session-inbox-store.ts:takeUnread`), also when the agent then fails, and a delivery returns no message id. So a passed-on message needs an id and a state per recipient (stored, read, handled, failed), and is offered again when the turn that read it did not complete. A clarifying question the coordinator asks on its own (req 16) also goes through the inbox, because a waiting session holds automatic turns (docs/322-question-holds-automatic-turns); its reply is matched by that id, and one that never comes stops blocking the coordinator after a limit.

**Keeping it out of sight (req 41).** Today a message leaves a card in the receiving chat (`services/child-sessions.ts:surfaceSessionCard`), its notice can start a visible turn, and a waiting session is told to ask its question again. Passed-on context is therefore attached to a turn rather than shown as a message, does not lift a mute or move a finished session back up, and does not make the question come again. The agent is told to speak of the consequences for its work, not of the message. A record of what went where is kept outside the chats, for when the user asks. The cost is that a wrong judgment shows up in the work.

**What the coordinator can reach.** Gating its commands is not enough: every session is started with all connected MCP servers (`session-agent-run-params.ts`). A coordinator gets none of them, no repository credentials, and only its own commands. A decision of its own that waits for the user must not stop this background work.

**Loops.** Only the user's messages trigger this, never what a session or a coordinator writes. Messages go up to the coordinator and down from it; siblings still cannot message or see each other (docs/233-child-session-report reqs 4 and 12). Trials that must stay unaware of each other are kept out from under a coordinator.

**Between coordinators (req 40).** A coordinator that judges something relevant elsewhere hands it to the other coordinator, with as much of what the message answered as is needed to understand it and no more, and that one judges for the sessions under it. It is one hop: what another coordinator sent is not handed on. When Projects ship (docs/231-projects), this stays inside one Project.

**Cost.** Each message in a separate chat can cost a coordinator turn even when the answer is "nothing to pass on". As an illustration, not a measurement: 100 messages spread over a day, 20 of them passed to two idle sessions each, would be up to 140 extra turns. Batching and leaving idle sessions asleep lower that; step 3 of §11 measures it before more is built.

## 16. Prior art — Claude Projects and t3code Captains

Checked 2026-12-28 from documentation and source; neither was run.

- **[Claude Projects](https://code.claude.com/docs/en/claude-projects.md)** (public beta). One coordinating conversation per stream of work, across repositories, that starts threads and routes messages to them, with shared instructions and memory. Agrees with req 9. An approval must be answered in the thread itself: telling the coordinator to proceed does not unblock it, which §17 avoids.
- **[t3code Captains](https://github.com/pingdotgg/t3code/pull/67294)** (open pull request, off by default). Hides everything the coordinator does behind one status line, which is req 41's shape. A thread's question appears in the captain's chat and the answer goes straight to the thread. What the user writes directly in a thread reaches the captain with the next message it gets — half of §15; it does not wake the captain. Its coordinator loses its own tools where the provider allows it, which §3's command-line surface rules out here; named tools (§13, I5) would allow it.
- **Wake-ups.** A t3code user counted 237 one-word acknowledgements across 12 retired threads, all triggers together ([issue](https://github.com/pingdotgg/t3code/issues/66890)).

## 17. Tracked decisions (req 42)

Everything here is a proposal except what req 42 states.

**What exists today.** The "Needs you" view lists sessions, not decisions: a session that asked something shows "Waiting for your answer", without the question (`src/client/hooks/useAttentionInfo.ts`). The question itself is only in that session's chat, and once the user sends any message there the session stops being marked as waiting (docs/322-question-holds-automatic-turns req 3), answered or not.

**A decision** is a record: an id, its chat, one question with enough context to decide it cold (req 36), its options with their consequences and a recommendation, and a version. A session can have several open. Its chat is the coordinator's, or the separate chat that raised it. A worker the user does not talk to raises nothing itself: ShipIt stores its question when it asks it, with its options (today only a flag is stored, `sessions.awaiting_answer`), and starts a turn of its coordinator for it. The question stays pending there until the coordinator has settled it or put it to the user in its own words (req 2); a coordinator that fails is asked again.

**Answering.** The entry shows the options, a text field and Send. Send posts the user's message to the decision's chat, naming the decision and the version they saw. When a worker asked, ShipIt also delivers a clear answer to the worker as the user's reply (§15). Nothing else reaches it that way: a question back such as "what would that cost?" stays with the coordinator, because any reply of the user releases the work the worker holds (docs/322-question-holds-automatic-turns req 3). The decision's version also names the worker's question it stands for, so an answer to a question the worker has since replaced is refused.

- **An outdated answer is refused.** If the question changed after the user opened it, the entry shows the new one instead of applying the answer.
- **It closes when the answer has arrived**, not when Send is pressed. If delivery fails, it is open again and says so.
- A question back, a discussion, or an unrelated message leaves it open. An answer given in the chat closes it when the agent there confirms which decision it answers.
- The agent that raised it can change it, which makes a new version, or withdraw it with a reason. Asking again replaces the entry, as docs/337-waiting-card-stays-last does for question cards.

**One list for all coordinators.** Its count is always in view beside the session list, also when the pane next to the chat shows the preview or something else, and a folded coordinator still shows that something under it waits.

**Not the same as a held session.** Whether automatic turns wait for the user (docs/322-question-holds-automatic-turns) stays as it is. A permission prompt is answered where it is today: a message does not resolve it.

**A trial without new code.** An agent can already present an HTML page whose Send button posts a normal message to its own session (`src/server/shipit-docs/agent-interface-sdk.md`). A coordinating session could keep its open decisions as such a page. It would test the interaction only. An entry would stay only as long as the agent keeps it there, which is not the tracking req 42 asks for, and such a page can send without a click, so its message does not prove the user's live word (req 27).
