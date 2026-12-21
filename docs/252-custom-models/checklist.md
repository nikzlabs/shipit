---
issue: planning#321
title: Custom models — implementation checklist
description: Per-phase build steps for docs/252. All nine phases are done.
---

# 252 — Custom models: checklist

The design is [`plan.md`](./plan.md); the contract is
[`requirements.md`](./requirements.md). One section per phase in that plan's
table — a phase is checked off when its PR has merged.

## Phase 1 — Catalogue and identities

- [x] `shared/catalogue/` — types, harnesses, services, derived view
- [x] Launch rows for req 15's set, with real prices and context windows
- [x] `ModelSelection` triple through types, persistence and the picker's plumbing
- [x] Migrate the three persisted selections (session, `vibe-model-id`, sub-agent defaults)
- [x] Catalogue invariants under test
- [x] Add GPT-5.3-Codex-Spark as an OpenAI subscription-only model, with its
      provisional pricing basis recorded
- [x] Add GPT-6 Astra under both OpenAI billing modes, keep GPT-5.6 Sol as the
      access-safe default, and update the Codex CLI to the required 0.153.2

- [x] Add GPT-6 Sol and Luna under both OpenAI billing modes with published
      metadata and unchanged saved selections; validate Codex 0.155.1
- [x] Resolve the Codex 0.155.1 seven-day age gate with the user-approved
      exact-version exception, expiring 2026-09-26

- [x] Add Opus 5.5 under both Anthropic billing modes with published metadata
- [x] Update Claude Code to 2.1.280 with the approved exact-version age exception

- [x] Add GPT-6.1 Sol under both OpenAI billing modes with published metadata;
      validate the pinned Codex 0.155.1 with the new ID

- [x] Add Sonnet 5.5 under both Anthropic billing modes with published metadata
- [x] Update Claude Code to 2.1.284 with the approved exact-version age exception,
      so the CLI reports Sonnet 5.5 cost at list rates
- [x] Correct Sonnet 5's rates to Anthropic's standard $2/$10

- [x] Add Haiku 5.5 under both Anthropic billing modes with published metadata
- [x] Update Claude Code to 2.1.293 with the approved exact-version age exception,
      so the CLI reports Haiku 5.5 cost at list rates
- [x] Give Claude Code the Haiku 4.5 row's vendor id, since its `haiku` alias
      names Haiku 5.5 from 2.1.293
- [x] Let guarded mode run on Haiku 5.5, apply the Haiku limit to Claude only,
      and normalize a saved model id in its gate

- [x] Add Fable 5.2 beside Fable 5.1 under both Anthropic billing modes,
      OpenRouter, Vercel and OpenCode Zen, with published metadata
- [x] Update Claude Code to 2.1.321 with the approved exact-version age exception

- [x] Add GPT-6.3 Astra under both OpenAI billing modes with published metadata
      and long-prompt pricing; validate the pinned Codex 0.172.0 with the new ID

- [x] Make Opus 5.5 the default under both Anthropic billing modes
- [x] Add Opus 5.5 at OpenRouter, Vercel and OpenCode Zen with each gateway's
      listed metadata, first in each list

- [x] Add Opus 5.6 and Sonnet 5.6 under both Anthropic billing modes, OpenRouter,
      Vercel and OpenCode Zen, with published metadata; validate the pinned
      Claude Code 2.1.339 with both IDs
- [x] Make Opus 5.6 the default where Opus 5.5 led: both Anthropic billing
      modes, OpenRouter, Vercel and OpenCode Zen
- [x] Settle a Claude Code session with no saved model onto the first row
      instead of Claude Code's own default (`pinsCatalogueDefault`)

## Phase 2 — Credentials and Settings

- [x] `CredentialRoute` — credential storage keyed by `(service, billing mode)`
- [x] Several credential instances per string-delivered subscription (req 12)
- [x] Per-instance secret storage, with no secret on the returned record
- [x] `ProviderAccount` becomes a projection over routes (phase 3 deletes it)
- [x] Compile-time env-key name per `(service, billing mode)`, driving `ALLOWED_ENV_KEYS`
- [x] `/api/credential-routes` CRUD + reorder, with the catalogue's rules enforced server-side
- [x] Settings → Services add-flow (service → billing mode → credential)
- [x] Re-key `accountSelectionMode` / `failoverCutoffs` to `(service, mode)`
- [x] Close the compose delivery gap, and propagate a credential change to live sessions
- [x] One writer per credential — `setApiKey` and `set_agent_env` write through
- [x] Onboarding still connects a credential and reaches a runnable model
- [x] Cross-backend review, findings applied (see `plan.md`)
- [x] Re-key `AgentAuthManager` from `AgentId` to `LoginIntegrationId` — the map, the
      `ProviderAccountManager` lookups, the `agent_auth_*` wire payloads, and the client
      store/Settings key. Deferred out of phase 2 (the type was declared and unread); done
      now. The credential ROOT on disk stays harness-keyed on purpose, and a completed
      sign-in fans out via `refreshAuthForLogin` instead of naming one harness.
- [x] GLM's `zai-plan-usage` quota reader (**planning#339**). `ZaiLimitsProvider` is built,
      registered and under test, and `zai-plan-usage` has joined
      `IMPLEMENTED_QUOTA_INTEGRATIONS`, so GLM's rows carry a usage read-out, a refresh
      button, a plan tier and failover cutoffs. **Verified against a live coding-plan key**,
      which is what turned it from plausible to correct: every community-reported field name
      was wrong, and `usage` — read as a percentage — is the plan's ALLOWANCE, so the first
      draft would have reported a plan at 0.05% as fully spent. The fail-closed rule that an
      out-of-range value is a misread field rather than something to clamp is what caught it.
      Both windows carry a true `startedAt` derived from the payload's own `unit`/`number`:
      `unit: 3` is hours (measured), `unit: 6` is weeks (confirmed by the plan holder).
      Req 15 is now met on GLM's quota.

## Phase 5 — Credential-failure policy

- [x] `credential-failure-policy.ts` — req 12's branch, asked by every gate
- [x] The `auth_required` handler stops a key-authenticated turn instead of entering
      vendor re-auth: no token heal, no refresher nudge, no "sign in" copy
- [x] The same-turn quota retry gated on the billing mode, as account benching already was
- [x] Codex coverage established and closed — a `turn/start` quota rejection arrives as an
      adapter `error`, which neither the retry nor the exhaustion stamp watched
- [x] Benching widened to a string-delivered subscription credential; a metered key refused
- [x] Which of a subscription's string credentials a turn takes — order, selection mode,
      benched skipped, `all_exhausted` when none is left
- [x] An already-pinned session moves off a spent credential and the move is **persisted**
      (which phase 3's stale-route drop asserted and did not do)
- [x] Per-credential env delivery, so the credential a turn authenticates with is the one
      it is attributed to
- [x] Routing controls for a **string-backed** subscription group — the selection mode, on
      the card. Carried from phase 2.
- [x] Cross-backend review, findings applied (see `plan.md`)
- [x] **Failover cutoffs** for a string-backed subscription. A cutoff is a percentage of a
      reported quota, so this waited on the quota reader (**planning#339**) rather than on
      failover — and needed no code of its own when it landed. The control is gated on
      `modeReportsQuota` and the string-credential walk already applies cutoffs, so adding
      `zai-plan-usage` to the implemented set switched both on.

## Phase 3 — Spawn shaping and eligibility

- [x] Base URL + credential at both Claude spawn sites, after the scrub
- [x] Codex pointed at a service through a written `model_providers` block
- [x] The resolver as a callable component (`service-routing.ts`), for phase 7's second caller
- [x] Eligibility per `(service, billing mode)` credential, replacing `hasAnyAuthForProvider`
- [x] Turn routing scoped to the selected mode, closing the `sub` → `claude-api-key` leak
- [x] Resident spawn identity widened to the whole spawn-relevant tuple
- [x] `UsageRow` gains `service_id`, `billing_mode` and the four unit rates *(landed early — see `plan.md`)*
- [x] `cost_usd` written under its final rule from day one, by both producers
- [x] Sub-agent usage writer widened; Codex token semantics measured and normalized
- [x] Composer picker split into harness and model, model rows grouped by service
- [x] Delete `nativeModelIdsForHarness` and the hand-kept `METERED_MODELS` set
- [x] Cross-backend review — nine findings, eight fixed (see `plan.md`)
- [x] A stale pin stops naming with a notice; "nothing eligible" falls back to the pre-feature
      path instead, so an install whose CLI is authenticated outside ShipIt's credential store
      keeps naming its sessions
- [x] Delete the `ProviderAccount` projection. Closed as **planning#342**, on its own,
      because no phase needed it: each re-keyed what it *read*, not what the router is
      *built from*. The router's credential-row verbs now take a `serviceId`, the harness
      survives only where a credential root is the subject (the login flow re-keyed too —
      see the entry above), and
      `ProviderAccount` and both adapters are gone. See `plan.md` →
      *Retiring the `ProviderAccount` projection*.
- [x] Replace the first-credential delivery within one mode. Closed in **phase 5**: every
      stored credential is delivered under a name of its own and spawn shaping sources the
      pinned route's, so choosing a different one no longer means authenticating with the
      group's first.
- [x] The **sub-agent defaults** picker gains its service axis *(done in phase 4)*
- [x] The new-session picker reads the globally-active session for its **harness** display.
      Pre-existing (the combined picker did the same); found by review and recorded rather
      than fixed then, since untangling it is composer work with no bearing on billing.
      Closed after phase 9: both selectors take `seedFromHistory` — the shape
      `ReasoningSelector` already had — and with no session bound they display
      `newSessionAgentId`, the *same* rule that creates the session, rather than the ui
      store's `activeAgentId` (which `useConnectionSync` syncs to whichever session is
      connected). `hasActiveSession` turned out to be the wrong gate: the new-session route
      claims a warm session up front and talks to it, so it is `hasActiveSession: false`
      **and** bound at once, and must keep following that session. Cross-backend review then
      found the bug surviving in a narrower window — a claimed warm session is bound but
      **invisible** (`SessionManager.list` filters `warm = 0`), so the composer fell back to a
      stale `activeAgentId`; `useUiStore.reset()` now returns that field to the seed. A second
      finding with it: global `modelInfo` outranked the seed in Quick Capture whenever the
      background session ran the seeded harness.
- [x] `authConfigured` leaves `AgentInfo`. Its MEANING moved here — "this harness has at
      least one eligible model" — which is the part req 2 needed; the rename was deferred as
      churn. Taken after phase 9 as **`hasRunnableModels`**: an auth-shaped name describes
      the wrong axis once req 2 makes a harness runnable with no account at its own vendor.
      Pure rename, no shim — the field crosses the wire but nothing persists it, so every
      payload is recomputed on connect.

## Phase 6 — Usage, cost and attribution

- [x] Quota re-keyed to `(service, billing mode) → routeId → limits`, inner key preserved
- [x] A `key` mode reports no quota and renders no indicator at all (req 10)
- [x] `/api/limits/refresh` takes `(serviceId, billingMode)`, rejecting a mode with no quota
- [x] `UsageGroup` / `UsageTotals` — the split by `(service, mode)`, plus the legacy bucket
- [x] "At API rates" recomputes from persisted rates; "metered spend" sums `cost_usd`
- [x] Legacy rows excluded from BOTH dollar figures, with their own unqualified total
- [x] Volume in tokens: the group column, both headlines and the chart's third series
- [x] The chart's cost-vs-turns toggle becomes Metered / At API rates / Tokens
- [x] The inherited surfaces — dial trigger + popover, per-session cost, avg per turn,
      per-turn column, by-spend ranking — carry the split, with an explicit tiebreak
- [x] `SessionUsage.totalCostUsd` replaced by `totals` on every wire shape and reader
- [x] Labels: "Metered spend (est.)", `≈ … at API rates`, "earlier accounting"
- [x] Cross-backend review — five findings, all five fixed (see `plan.md`)

## Phase 4 — In-session switching

- [x] An explicit `(service, mode, model)` triple is honoured or **refused**, never
      re-resolved to a bare id (`model-switch.ts`)
- [x] A harness switch conforms the whole triple against the new harness's eligible set
- [x] One sentence reports everything a switch moved — model, billing group, reasoning effort
- [x] `model_selection_changed` — the server's authoritative selection, applied to the
      session store and toasted when the server moved or refused something
- [x] The composer's optimistic pick becomes the triple, so a same-id cross-service switch
      moves the checkmark and the disambiguating pill — and is dropped when the server
      answers, refusal included
- [x] The model a turn spawns with comes from the session row, not from a per-connection
      selection a second viewer can hold stale
- [x] A saved seed the displayed harness cannot run is dropped rather than shown
- [x] Sub-agent defaults picker gains the service axis; the triple is validated server-side
- [x] Co-located tests, plus an integration switch between two services on ONE model id
- [x] Driven in the real UI (the dogfood instance, OpenRouter ↔ Vercel on
      `anthropic/claude-opus-5`) — which is where two of the client defects were found
- [x] Cross-backend review — six findings, all fixed (see `plan.md`)

## Phase 7 — Non-turn work

- [x] `CredentialStore.nonTurnModel` — the stored `(service, billing mode, model)`. Phase 7
      kept **unset** as a distinct state rather than filling it in with the resolved answer;
      **2026-08-13 reversed that** — `seedNonTurnModel` writes the resolved answer the first
      time the install can run something, because the second state could not be named on
      screen. Unset now only describes an install before that first write.
- [x] `non-turn-model.ts` — the resolver: req 9's derived default (first service, first
      billing mode, first model), the derived harness (first installed harness offering it),
      and the credential route + spawn shaping for it
- [x] A retired pin resolves through its successor at read time (req 13), so one retirement
      cannot fire req 9's notice on every session forever
- [x] `applyServiceRouting` / `codexProviderArgs` moved to `shared/spawn-routing.ts` so the
      orchestrator's own CLI shell-out shapes a spawn from the same source as a turn
- [x] `session-namer.ts` takes the resolved target, forwards the model, shapes the
      environment, and returns telemetry instead of discarding it
- [x] `services/non-turn-work.ts` — the brokered generation over `runner.spawnSubAgent`,
      wired as the production `generateText` (an injected one still wins)
- [x] A blank PR-description generation normalizes into the generic fallback (req 9's
      *change*), with the rejection path and the blank-success path tested separately
- [x] Usage rows for both halves, with their own attribution, through `turn-attribution.ts`
- [x] The dismissible failure notice: typed card, `messages.non_turn_failure` column +
      migration, `emitChatCard`, `CARD_MESSAGE_FIELDS`, `TRANSCRIPT_SCOPED_MESSAGES`,
      dismiss endpoint, history round-trip test
- [x] Settings → Services → **Background work**: the visible setting, with the derived
      default labelled and the derived harness shown as a fact rather than a control
- [x] Cross-backend review — nine findings, eight fixed (see `plan.md`)
- [x] **Codex-harness non-turn work records its usage row** (planning#341). Closed by
      measurement, not by narrowing req 16: `codex exec --json`'s `turn.completed` carries the
      turn's `usage` (verified against codex-cli 0.146.0 on a local Responses recorder), so the
      naming shell-out parses it instead of discarding stdout's prose. `input_tokens` includes
      `cached_input_tokens` there as it does on the app server, so the subtraction moved to
      `shared/codex-token-usage.ts` and both boundaries read one rule. Codex still reports no
      dollar figure — `costReported` stays false and the rates apply, as for a Codex turn.
      Cross-backend review found two defects fixed with it: `cache_write_input_tokens` is a
      detail of the input total too, so leaving it inside `input` billed those tokens twice
      (pre-existing on the turn path since phase 3), and a present-but-empty usage block priced
      to $0 instead of counting as no telemetry. A third — naming that resolves **no** target at
      all reports tokens nobody records — is pre-existing, harness-independent and a
      requirements question; filed as `planning#343` rather than answered here.
- [x] **Naming that resolves no model records unattributed volume** (planning#343). Answered at
      the requirements level, not the implementation one: req 16's legacy group takes it, because
      the tokens are real and their attribution does not exist — a pre-feature turn's condition
      reached forward in time. The usage gate drops `target &&`; `recordNonTurnUsage` takes the
      harness that ran it plus an optional target and writes an all-null-attribution row, which
      the all-or-nothing `CHECK` already makes the only expressible unattributed shape, so no
      discriminator was invented and `BillingMode` was not widened. The row is **unpriced** — a
      hard zero rather than `resolveTurnCost`'s no-attribution default of the harness's own
      figure, which for Codex is nothing and would assert the run was free. Consequence
      honoured: the legacy group is no longer purely historical and no longer drains on its own,
      so `usage.ts`, `usage-types.ts`, the modal's group name and `mockup-usage.html` stop
      saying it does. Cross-backend review found two defects fixed with it — a legacy group
      holding only unpriced rows rendered `$0.00`, the free-work assertion arriving through the
      display rather than the write (it now reads "Unpriced / no rates recorded"), and the
      local-mode PR-description fallback spawns a real CLI and dropped its tokens the same way
      naming did, so `opts` is forwarded and app-di's generator records its own row.

## Phases 8 and 9

Both have landed; their notes are in [`plan.md`](./plan.md) rather than here, since each
landed ahead of this checklist's per-phase sections.

## UI audit follow-up

- [x] **One card component in Settings → Services, and no per-vendor tabs** (`ui-audit.md`
      D1, D2, D5, D7, D8, D9, and D16 by consequence). `ServiceCard` now owns the chrome for
      every `(service, billing mode)` alike; `ProviderAccountsCard` became `ProviderAccountRows`,
      a body rather than a card, with its "Add account" lifted into the card header. The
      Settings → Claude / Codex tabs are deleted, Services leads a flat sidebar and is the tab
      Settings opens on. Two duplicates went with them: a second selection-mode control that
      wrote the same `accountSelectionMode` key as the string-delivered one, and the "Use an API
      key instead" disclosure, which wrote through to the credential the Services add-flow
      writes. The status dot went rather than moved — it reported the *harness* having runnable
      models, so it read green above "No Claude subscription connected yet". Details in
      [`plan.md`](./plan.md) → *One card component — and no per-vendor tabs at all*.
- [x] **Name the primary path, and state the billing mode the same way everywhere**
      (`ui-audit.md` D4, D10, D11). The add-flow's step 3 is titled by the path being
      recommended rather than by whichever credential shape exists, so a mode accepting both
      an account and a string reads `3 · Sign in` with the key under its own `Or paste a key`
      sub-heading. The model menu's group header states the billing mode as the *same pill*
      the service card carries — a new `BillingModePill`, and a `ModelGroupHeader` shared by
      the composer's model menu and its settings menu, which held two copies of that markup.
      The harness row went to two lines, name over `N models available`.
- [x] **One way in: the sign-in is the add-flow's last step** (req 17). `AddServiceDialog`
      creates the account and starts its login itself, and renders the provider's challenge
      through the same `AccountChallenge` the account row renders. *Cancel* abandons what it
      created; dismissing the dialog leaves a live challenge to finish on the card. The card's
      "Add account" and "Add another" buttons, `ServiceCard`'s header-action slot and the
      `revealedServiceModes` store slice are all deleted — which is also the fix for a service
      the user chose, never connected, and could not remove.
- [x] **The panel lists credentials, not attempts** (req 17). `isUnconnectedAttempt` — never
      identified *and* still in a pre-connect status — is derived from the account itself
      rather than tracked beside it, so the Services list no longer flickers a card in and out
      around a sign-in that is starting or being abandoned. The add-service dialog adopts an
      existing attempt instead of creating a second, so nothing hidden can be stranded, and
      the one-login-per-provider guard is measured against the attempt the flow would adopt.
- [x] **Choosing an account-only mode starts its sign-in** (req 18). OpenAI → Subscription
      landed on one sentence and one button that only repeated the click just made, so the
      mode click starts the login and the user arrives at the provider's code.
      `signInIsTheWholeStep` reads the condition off the catalogue — accepts an account and
      nothing else — so Anthropic's subscription, which also takes a token, still asks. The
      harness-missing and one-login-per-provider guards are checked before the start, and the
      window before the code arrives says the sign-in is starting instead of that it stopped.
      Two review findings fixed with it: an account created after the user left is abandoned
      by whichever of `cancel`/`startSignIn` finishes last (a `left` ref), and the waiting
      state is the code's own box drawn as a pulse (`ChallengePlaceholder`, same shell, both
      98px, on screen from the step's first frame) with **no button beside it** — while the
      flow runs itself there is one control and it says Cancel, so a stray click cannot
      restart a live login.
- [x] **The Anthropic wait shows the Claude CLI's own output** (req 18 follow-up). Its sign-in
      is a wizard, not a code hand-over, so the wait runs ~6s and a pulse alone read as stuck.
      `AuthPanel` is one bordered box in every state, holding ShipIt's phase message and the
      collapsed `ClaudeAuthOutput` buffer — nothing about the sign-in renders outside it, and
      `ChallengePlaceholder` takes the `shape` of the box it stands in for. Two rejected cuts
      on the way: a live three-line tail below the box (the same output twice), then the
      collapsed buffer below the box (two places to look). The whole flow holds one height,
      measured live.

## Compact services panel (reqs 19-21)

- [x] `ServiceCard` compact: header line only, `N models` control top-right with the ids on hover
- [x] Drop the per-card description prose, the account empty-state box on a card that holds a credential, and the environment-variable sentence
- [x] Credential row = `label · quota · ⋯`; `SubscriptionLimitPill` reused with `label` optional
- [x] `⋯` menu: Rename / Reconnect / Disconnect (account), Rename / Replace secret / Remove (key)
- [x] Rename for a supplied key (the label patch endpoint already exists)
- [x] Drag-and-drop ordering replaces the carets, for both row types
- [x] Routing band: segmented control + inline cutoffs, with three existing strings kept verbatim in `WithTooltip`s (`label` widened to `ReactNode`); the band title survives only as the radiogroup's accessible name — no tooltip, it would have no trigger
- [x] Guard test: all four band strings are still reachable — three as tooltip content, the title as the accessible name
- [x] Delete `Make primary`: the button, both badges, `POST …/:id/primary`, `makePrimaryProviderAccount`, `ProviderAccountManager.makePrimary`
- [x] Reconnect opens the **same** `AddServiceDialog` on step 3 (`initialService` + `initialMode` + an existing `signInAccountId`); delete the row's inline challenge
- [x] Guard test: cancelling a reconnect leaves the account connected and in the same position
- [x] Guard test: exactly one `add-service-dialog` is mounted, however it was opened — no second dialog for reconnect
- [x] Adopt environment-delivered credentials into ordinary rows at boot (rotation, remembered deletion, reserved route ids)

Ten defects in all — four found by the work, six by the independent
cross-backend review (`shipit agent run --role reviewer`, run db1e8614). Recorded because each is a rule that was stated correctly and
implemented as a near-neighbour of itself:

- [x] **Cancelling a reconnect deleted the account.** `cancel` abandoned
      whatever `signInAccountId` named, which was right while every id the
      dialog held was one it had minted. `standDown` asks the ROW instead —
      `isUnconnectedAttempt`, the same predicate the panel uses to decide what
      to list — and cancels the login either way. Caught by the guard test
      above, before the code ran.
- [x] **`mixedDelivery` read "can hold both" for "holds both."** An
      account-capable mode with no account and two supplied credentials was
      treated as a mixed pair, so it offered no order between them and no
      routing band at all. Unreachable before adoption, because the second
      string credential was invisible; visible in the dogfood instance the
      first time it ran. Same correction for the routing pool and for the
      header count, which said "2 accounts" over two credentials on a card
      with no account.
- [x] **Adoption created a second API key**, which `createStringCredential`
      answers with a 409 — req 12 says keys never fail over. "Behave exactly as
      if I would add it manually" cuts both ways: an add that would be refused
      is an adoption that is refused, and the variable stays as shadowed as it
      already was.

### Found by the independent review

Requirements 19 and 21 were judged met; req 20 was judged **not fully met**, on
the first of these. All six are fixed.

- [x] **An adopted credential authenticated with the WRONG secret.** Adoption
      gives a stored row a legacy reserved id on purpose, and the test for "is
      this a stored route" was `startsWith("cred_")` — a faithful proxy only
      while every stored row had a minted id. Under it an adopted row was handed
      the mode's GROUP variable, which always carries the group's FIRST
      credential, so ordering or failover onto the adopted row authenticated as
      a different credential than the turn was attributed to. The question is
      now asked of the store, threaded through all four callers of
      `serviceRoutingForSelection` as a required parameter — a default would let
      a forgotten site fail silently, which is the failure being fixed.
- [x] **Cancelling a reconnect could still delete the account.**
      `isUnconnectedAttempt` is not sufficient on its own: a login whose identity
      cannot be read proceeds by design, so a connected account can have no
      `externalId`, and reconnect moves it to `authenticating` — both clauses,
      on a working credential. Only the dialog knows whether it MINTED the id
      (`mintedHere`), and that is now the gate.
- [x] **The reconnect's login outlived the dialog.** Running `cancel → start`
      from the click handler detached it from the dialog's `left` ref, so
      closing mid-flight let the start land afterwards — a login against a
      hidden row, which is the 409 nobody can clear. The dialog owns it now, via
      `startSignIn`, from a mount effect (mount IS the Reconnect click).
- [x] **Reconnect opened on the FAILURE screen.** With the start outside the
      dialog, `startingSignIn` stayed false, which satisfies `signInStalled` —
      "The sign-in stopped before the account connected." with a *Try again*,
      before the first request returned. Two fixes: the dialog owns the start,
      and `signInStalled` also waits for `reconnectLeftReady`, because the
      server's `authenticating` broadcast arrives after `startSignIn` resolves.
      A start that throws sets that flag, so a real failure still reaches its
      *Try again*.
- [x] **A stale challenge could mask the state.** `cancelAccountLogin` does not
      clear `providerAccountAuths`, so the code from a cancelled login rendered
      as the new one's — and suppressed `signInStalled`, leaving neither a
      completion nor a retry. The adopt path clears it.
- [x] **Two-write windows.** `CredentialStore.save()` swallows a write failure,
      so adoption's (row, provenance) and deletion's (route, removal marker)
      pairs each had a window whose ORDER decides how it fails. Both reordered
      so the survivable outcome is the one that happens: provenance before the
      row (self-heals next boot), marker before the delete (the row is still
      there and can be removed again, rather than being re-imported).
- [x] **Reconnect had no title of its own** — "Add a service — Anthropic",
      which reads as an add and names no account. Now "Reconnect — Anthropic ·
      Work", as the plan specified.

## Reported from the dogfood instance after reqs 19-21 shipped

- [x] **Failover cutoffs were missing** on a subscription whose credentials are
      supplied strings. "Quota" had been read as "account" in two places; it is
      a property of the MODE (`modeReportsQuota`), so an Anthropic plan token
      reports its windows whether it arrives as an account or a string.
- [x] **The quota read-out was missing from those rows too** — the header pill
      had always rendered one for the same routes.
- [x] **`stringSelectionFor` gained the account walk's quota tiers**, so the
      cutoff control is not a number that can never fire. planning#339 is
      untouched: GLM declares a reader that does not exist, reports no snapshot,
      and gets neither cutoffs nor a read-out.
- [x] **One token was listed as two credentials** — adoption imported a secret a
      stored row already held. It now compares by value, and withdraws a
      duplicate it created before the rule existed (narrowly: still its secret,
      still its generated label).
- [x] **Background work named a state no one could read.** "On the default" /
      "auto-configured" / "pinned" all needed a glossary, so the state went
      instead of the wording: `seedNonTurnModel` writes the setting the first
      time the install can run something, and only the user changes it after
      that. The menu's "ShipIt's default" row goes with it, the section drops to
      two rows (description over controls), and the line beneath the description
      carries only the derived harness. Seeding is narrow — a value is written
      only when there is none — so a chosen model whose credential goes away is
      reported, not replaced.
- [x] **Cross-backend review of that change — six findings, all fixed.** Adding the
      first service from an open Settings tab never seeded (the seed now also
      runs from `buildAgentListPayload`, which every credential mutation
      broadcasts through); the section kept a stale resolution after a
      credential change (the pair now rides `agent_list`, as the reviewer slots
      do); a half-finished sign-in could be frozen as the permanent setting
      (`requireReadyAccounts`); a harness only *assumed* installed could be too
      (the seed checks the probed registry); a failed disk write was reported as
      a successful one (`stampNonTurnModel` is atomic and rolls back); and a
      `null` over the wire left the removed state behind (it re-proposes).
- [x] **Second review round — two of those fixes missed a path, and one claim
      was wrong.** The harness guard *declined to write* where the probe and the
      install report disagreed, leaving no setting at all; it now steers the
      walk (`HarnessSearchOpts.isInstalled`) instead of rejecting its result.
      Cancelling a sign-in can reset a row to *ready* and announced only
      `provider_accounts`, so that install stayed unseeded — the route now emits
      `agent_list` too (producer census 10 → 11). And the claim that the new
      store method closes a check/PUT race is withdrawn: Node runs one request
      at a time and neither sequence yields, so the rollback is the reason the
      method exists, not atomicity. One residual is recorded in `plan.md` rather
      than fixed: a stale `agent_list` delivered after a newer PUT re-applies the
      older value in the browser until the next event.
- [x] **The single-credential card explained itself, and should say nothing.**
      "One account — nothing to route between yet. Add a second to choose an
      order and a strategy." came from the mock-up (audit cell D8) and was
      rejected on sight. The routing band now appears only when there is
      something to route between, which is what the code did before the audit
      pass; `NothingToRouteYet` is deleted and D8 is closed as **(d)**, the
      mock-up being wrong. Receipt dated 2026-08-13 in `requirements.md`.
- [x] **Step 1 says which harness can run each service (req 22).** The *Add a
      service* dialog carries a column per installed harness with a tick or a
      dash per service, so a pairing no harness here can run is visible before a
      key is bought rather than after it is pasted. The cell is
      `harnessSupportsService` — `eligibleEntriesForHarness` asked about a
      credential that does not exist yet — and a catalogue test pins that it
      agrees with eligibility for every `(service, mode, harness)`.
- [x] **Cross-backend review of that change — three findings taken, three
      answered.** The cell is existential over a service's modes and credential
      shapes, so a service that ever differs between them would be ticked and
      then offer nothing: a guard test now fails the build on that day, rather
      than a per-mode table built for a row that does not exist. Two holes the
      cell inherits from eligibility — a harness that cannot override its
      endpoint, and a `targetOverride` outrunning `harnessCanCarry` — are
      guarded at their source. The icon-only cell said its answer with an
      `aria-label` on a generic span, which is unreliable; it is `sr-only` text
      now, asserted by a test. Declined: a loading state for the window before
      the agent list arrives (recorded in `plan.md` as an accepted residual).
      The docs claimed a guarantee wider than the code holds and named two of
      the four agent-authored clauses; both are corrected.
- [x] **The table moved out of the rows and beside them.** The first cut put the
      ticks inside each service button and widened every row to fit them, which
      is not what was asked for: the rows are unchanged (measured 414.0px before
      and after) and the answers are a separate two-column table aligned to
      them, with the dialog wider by exactly that table and only on step 1. Two
      prototypes decided it; the enclosing panel lost because its own padding
      pushed the cells out of line with the rows.
- [x] **Harness chips in Settings → Services put on one line.** `InstalledHarnesses`
      stacked one per line; an install has two or three two-word chips, so the
      column spent three rows saying what fits in one, and a vertical stack read
      as a list with entries to act on — which is what these are not.
- [x] **Prototype for reqs 23–24: the supported-models dialog**
      (`mockup-models.html`, generated from the real catalogue so the harness
      answers are the picker's). Two variants decided the harness column: named
      chips per model lost to aligned tick columns. Columns are every harness
      ShipIt integrates, the ones this deployment lacks marked *not installed*;
      clicking a column head narrows every service to that harness.
- [x] **Built req 23's dialog** (`SupportedModelsDialog.tsx`), opened from the
      panel's header control and from a card's `N models`; rows are
      `(label, id, context, price, harness ticks)` per service and mode. The
      per-model harness answer is `eligibleEntriesForHarness` asked about a
      hypothetical credential of each shape the mode accepts — the same shape as
      `harnessSupportsMode` one level up, and never a second style join. Columns
      are every harness the catalogue declares, with the ones this deployment did
      not install marked and their ticks weakened.
- [x] **Retired the card's hover list of model ids.** `ModelsControl` opens the
      dialog at its service; the count stays, and the tooltip says what pressing
      it does instead of carrying a shorter copy of the answer.
- [x] **Req 24's narrowing**, from the harness column head, with a banner naming
      the harness and the row count and the same head clearing it. A service that
      keeps nothing says so in place; the nav fades it rather than dropping it.
- [x] **The landing scroll, found broken by driving the real app.** Measuring from
      the SECTION's ref callback ran while `paneRef.current` was still null —
      React attaches child refs before the parent's — so the dialog opened at the
      top of the catalogue however it was opened. It measures from the pane's own
      callback now, once, guarded so narrowing does not yank the pane back. The
      first test could not fail on it (every section exists in the DOM whatever
      `initialServiceId` says); the replacement stubs the geometry and was
      mutation-checked by breaking the component.
- [x] **Cross-backend review of reqs 23–24 — three findings taken.** The harness
      column head announced "Codex, toggle button" and kept its purpose in a
      `title` a screen reader skips, across up to 27 near-identical buttons: it
      carries an `aria-label` naming the action, the harness and the service+mode
      now, the legend says "choose" rather than "click" for a keyboard-operable
      control, and the heading's icon is `aria-hidden` like every other decorative
      one. The suite read harness answers off the FIRST matching row, so both
      gateways were pinned by nothing and skipping a whole service in
      `buildSupport` shipped green — answers are scoped to their `(service, mode)`
      table now, every service has written-out expectations, and the mutation was
      re-run to watch it fail. The price/context and banner-count assertions were
      shape-only (`/\$/`, `/\d+ of \d+ rows/`) and now pin the figures and the
      on-screen row count; the heading control had no test at all. **The "you have
      a credential" dot is removed** rather than kept: reqs 23–24 do not ask for
      it, and it made the one surface whose premise is readability *before* a
      credential depend on which credentials exist. Declined: nothing — the
      remaining note (no marks while the agent list is empty) is the documented
      "say nothing rather than claim" case. Not exercised by any test, and said
      here rather than left implied: the per-credential-shape union in
      `buildSupport`, since no shipped mode disagrees between its shapes today.
- [x] **Curation (reqs 6, 13): DeepSeek V4 Pro retired, 2026-09-10.** Removed from all five
      `(service, mode)` blocks that listed it, as a retirement rather than a deletion. The successor
      is whichever DeepSeek row is current on that service: V4.1 Flash at DeepSeek's own endpoint
      (where V4 Flash is itself retired), V4 Flash at the gateways and the two OpenCode products.
      The exception is **Vercel's `openai-responses`**, where Pro's third style is a measurement and
      Flash carries only two — that style takes `zai/glm-5.2`, the one cross-vendor successor here.
      The identity, vision and price entries went with it. Two of the five records were missed at
      first (Zen and Go kept `retired: []`), which no invariant test could see, since they iterate
      `mode.retired`; the guard added for it names the five pairs by hand.
- [x] **Req 26: one height for the whole sign-in, 2026-09-17.** One Anthropic sign-in
      moved the centred window three times unbidden (302 → 329 → 349px, then ~217 on
      connecting), and Antigravity's challenge is 389 — the placeholder and the challenge
      were two shapes maintained against each other, and had drifted 20px apart. Everything
      that varies while the step is open now lives in one box of fixed height
      (`SIGN_IN_STAGE_HEIGHT`, 17rem, `overflow-y-auto`, chips on its floor); a key-only
      step keeps its natural height and gets a two-line reserved slot for *Save*'s failure
      instead. Verified live: on the desktop dialog the window holds 409px across idle,
      waiting and challenge (it moved 302 → 329 → 349 before), and at 390px and 320px — where
      the dialog is fullscreen, so what is checked is that its content does not overflow the
      box — Antigravity's challenge still fits. Opening the CLI-output buffer (469px of
      content) now scrolls inside the box instead of growing the window by 200px. Guards walk
      the five states asserting a concrete fixed length on the box, the footer's one row of
      same-size buttons and byte-identical markup outside the box; each was proved red on its
      own defect first. The independent review found the remaining hole — a reconnect's title
      sits outside the box and a successful login renames the account to its email — and the
      title is frozen for the dialog's life.
- [x] **Req 26 extended to the whole dialog, 2026-09-17.** The first cut held the sign-in's
      states still and left the provider list (496px) and the billing-mode choice (246px) at
      their own heights, on the agent's reading of "the login screen"; the human took the
      follow-up and asked for one height across the flow. Every step's body is now
      `DIALOG_BODY_HEIGHT` (24rem = step 1's own height, the tallest, so the one screen with
      something to lose loses nothing), the sign-in's box fills it, and step 2 centres its two
      rows in the slack. Verified live: **498px at every step and every sign-in state**, top
      unmoved, step 1 still whole with no scroll. Below `md` the sheet is unchanged — its
      height is the viewport's — and the sign-in keeps its own 17rem box there, verified by
      the footer's top not moving through a sign-in at 390px. Both alternatives were mocked up
      in the dogfood first: unifying on the *shorter* height puts the provider list behind a
      scroll on the one screen meant for comparing providers, so white space won. Step 1's
      heads are now `sticky top-0` regardless, since the catalogue's tenth service will scroll
      that list whatever height it is given. Two further holes came from the independent
      review, reproduced in Chromium and both fixed: the title wrapping when it gains a long
      provider name (498 → 518px — now `h-10 line-clamp-2`), and the key step's reserved error
      line collapsing to 0px as a scrollable flex child (now `shrink-0`).
- [x] **Req 26 narrowed back to the step, 2026-09-17.** The human looked at the one height and
      asked for the two shorter steps back — *"a lot of empty space, especially on step 2"*,
      then *"step 3 is quite high, what is this height needed for?"* — so what must not move is
      now the step on screen, not the dialog, and the reserve is measured rather than rounded
      up. The fixed height is on the one thing that changes under the user: the sign-in's box
      (`SIGN_IN_STAGE_HEIGHT`), and it is the tallest state for **this provider at this width** —
      13rem / 12rem sheet / window, 15.5 / 14.5 where the provider's challenge carries
      Antigravity's deadline sentence, read from the same map that prints it. Measured, sheet /
      window: Anthropic 202 / 185, Antigravity 242 / 225. The model chips moved OUT of that box,
      being identical in every state and worth up to 65px of it. Step 1 keeps 24rem and steps 2
      and 3 carry no height class at all. Measured live: step 1 **518px**, step 2 **266**, the
      Anthropic sign-in **376** (518 before this round), held at top 262 through idle → waiting
      → challenge; key-only steps are their content (DeepSeek 295, OpenRouter 364, OpenCode sub
      409) and a refused key still lands in its reserved line without moving the window. On a
      360px sheet the box holds 208 for a challenge needing 202. The `shrink-0` on the key error
      slot went with the fixed body that made it necessary; the hazard is recorded at the
      constant. Guards inverted to match, each proved red on its own defect.
- [x] **The independent review's three P2s, 2026-09-17, all fixed in the same PR.** (1) A
      challenge arriving while the box was scrolled — ordinary, once the CLI log is open at
      385px in a box of 192 — left the authentication link and the code field above the visible
      area, with nothing moving to say so; the box now carries the challenge's URI as its React
      `key`, so each challenge is a new element with a fresh scroll position. (2) Step 1 under a
      `max-h` cap still grew 493 → 517px when the agent list arrived and carried the window's
      top up 12px: it is a fixed height again, which costs nothing while the catalogue fills it
      (382 of 384). (3) The guard for "steps 2 and 3 have no height" matched a list of classes,
      so restoring `md:h-(--add-service-body)` passed it; it now matches any
      `h-`/`min-h-`/`max-h-` at any breakpoint, and fails on exactly that edit. The review found
      no escape for missing-harness warnings, blocked sign-ins, server errors, reconnect labels
      or long provider names, and no regression in the rejected-key path.
