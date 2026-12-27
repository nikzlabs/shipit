---
title: Keep preview running
description: Reserve a session runtime so an early-stage private preview stays available without a separate deployment.
---

# 241 — Keep preview running

## Goal

Let a user opt one session into an always-on preview inside ShipIt. Its session
container and `x-shipit-preview: auto` services remain available without an
attached viewer or agent turn, including after an orchestrator restart.

This is for prototypes that need a stable, private URL but do not yet justify a
deployment or application-level authentication.

## Requirement provenance

The requested experience is narrowly: “this preview should not randomly stop.”
It does not require changing what a sidebar pin means, introducing a general job
scheduler, or turning every Compose service into a deployment target.

## User experience

- A session overflow action toggles **Keep preview running**. The item shows a
  checkmark when enabled.
- The reserved session's sidebar row carries a small broadcast marker, and the
  refusal message names the session holding the slot. This reverses the original
  "no additional persistent-runtime status UI" decision, on user instruction
  (2026-08-11): with a cap of one, a user who is refused needs to find the
  holder, and a checkmark inside one row's overflow menu cannot be found without
  opening every menu. The marker states which row; it reports no runtime health.
- Enabling starts the session and its auto-preview services immediately. Disabling
  returns it to ordinary idle cleanup; it does not stop it immediately.
- The preview remains behind ShipIt's existing access boundary. This feature does
  not make the app public and does not add application authentication.
- If ShipIt cannot honor the reservation (start failure, crash loop, or exhausted
  host capacity), it uses the existing session, service-error, and Logs surfaces
  to explain the failure rather than adding another status indicator.

## Design

Persist an explicit per-session `keepPreviewRunning` flag. Do not derive it from
`pinnedAt`: pins are unlimited and currently guarantee sidebar/workspace
persistence, while a runtime reservation consumes RAM and CPU continuously.

The flag affects three lifecycle paths:

1. **Idle enforcement:** `idle-enforcer.ts` excludes reserved sessions from the
   normal idle candidate set. The existing `agentBusy` and viewer protections
   remain unchanged for all sessions.
2. **Startup reconciliation:** after session/container rediscovery, the
   orchestrator activates every reserved session without a running container.
   Normal runner creation and Compose reconciliation then start services marked
   `x-shipit-preview: auto`; no second service-start mechanism is introduced.
3. **Unexpected exit:** a reserved session container that exits is recreated with
   bounded exponential backoff. After the retry budget is exhausted, its durable
   reservation remains enabled, but the failure is exposed through the existing
   session and service-error surfaces rather than looping forever.

The deployment config sets a maximum number of always-on previews (default: 1).
Enabling beyond that limit fails before mutating the session. Resource admission
uses the session's configured limit plus declared Compose-service limits where
available; the cap remains the hard safety boundary when Compose limits are not
declared.

Normal memory-pressure eviction must not select a reserved session, because that
would contradict the user-facing guarantee. If reserved workloads alone exceed
safe host capacity, ShipIt reports the capacity fault prominently and refuses new
reservations. An operator can still stop ShipIt or its containers explicitly.

## Data and API

- Add a persisted session flag. It survives restarts; actual container and service
  state continues to come from the existing Docker reconciliation paths.
- Add a session-scoped HTTP mutation for enabling/disabling the reservation and
  include its state in `SessionInfo`/the canonical session list.
- Keep preview URLs and proxy routing unchanged.

## Main touchpoints

- `src/server/shared/types/domain-types/session.ts` and `database.ts`
- `src/server/orchestrator/sessions.ts`, `idle-enforcer.ts`, and
  `app-lifecycle.ts`
- `src/server/orchestrator/session-container.ts` for bounded restart supervision
- Session API/service validation and the checked session-menu action
- Idle-enforcer, restart, startup-reconciliation, API, and client component tests

## Non-goals

- Replacing production hosting or providing public availability/SLA guarantees.
- Keeping all pinned sessions warm.
- Keeping arbitrary shell background processes alive; durable processes still
  belong in `docker-compose.yml`.
- Adding authentication to the previewed application itself.

## Verified existing guarantees

- `idle-enforcer.ts:createIdleEnforcer` is the normal and pressure-driven
  container eviction chokepoint.
- `app-lifecycle.ts:buildRunnerFactory` recreates a missing session container,
  and the existing Compose reconciliation starts auto-preview services.
- `docs/110-pinned-sessions/plan.md` explicitly defines pinning as data/list
  persistence, not an always-warm container guarantee.

## Implementation notes

- `SessionInfo.keepPreviewRunning` is stored in the SQLite sessions row by
  migration and serialized only when true, matching other optional boolean
  session flags. It remains independent from `pinnedAt`.
- `PUT /api/sessions/:id/keep-preview-running` validates a boolean body, rejects
  archived/warm/sandbox sessions, performs default-1 admission before mutation,
  and broadcasts the canonical `sessionManager.list()` snapshot. Operators can
  override the hard cap with `MAX_KEEP_PREVIEW_RUNNING`.
- Enabling calls `SessionRunnerRegistry.getOrCreate`; its existing
  `onRunnerCreated` contract wires install and `ServiceManager` reconciliation,
  so `x-shipit-preview: auto` remains the only automatic service-start path.
  Disabling changes only persisted admission state.
- `idle-enforcer.ts` checks the durable flag both while selecting candidates and
  at the TOCTOU disposal guard, covering ordinary idle and pressure eviction.
- The sidebar marker is a Phosphor `BroadcastIcon` at `ICON_SIZE.XS` in
  `--color-success`, rendered on the metadata row beside the pin
  (`SessionItem.tsx`); `buildReservationFullMessage` composes the refusal, which
  names one holder, lists several when an operator raised the cap, and explains
  a cap of `0` rather than naming nobody.
- **A reservation is released when its session is archived**, and `archive()`
  clearing the flag is the durable fix. But a row archived *before* that fix
  still carries it, so every consumer reads one predicate,
  `holdsActiveReservation` (`sessions.ts`), rather than the raw flag: admission,
  the idle enforcer (both the candidate scan and the TOCTOU guard), the
  disk-tier ladder, and the sidebar marker. Splitting them is what let a stale
  row be ignored by the cap while its surviving container stayed exempt from
  eviction — two reservations' worth of host, one on the books. `unarchive()`
  clears the flag for the same reason: restore runs no admission check, so a
  legacy row could otherwise come back as a second reservation behind the cap.
  Startup restore was already safe — `activateReservedPreview` refuses an
  archived session — and a test now pins that.
- A reserved session is **exempt from the merged-view cap**, like a pin. It
  holds the deployment's capped slot, and its row is where the user is told so;
  a reservation that pays for the slot while dropping out of the sidebar
  recreates the problem this work fixed.
- `keep-preview-running.ts` restores missing reserved runtimes after Docker
  rediscovery and supervises unexpected exits with three bounded attempts. A
  successful `container_started` cancels the remaining timers; exhaustion keeps
  the reservation enabled and writes to the existing Logs surface, two minutes
  after the last attempt, because an attempt only begins a start.

## Implemented touchpoints

- Persistence/types: `shared/database.ts`, `domain-types/session.ts`,
  `orchestrator/sessions.ts`
- Lifecycle: `idle-enforcer.ts`, `keep-preview-running.ts`,
  `startup-monitors.ts`, `startup-tasks.ts`, `bootstrap-managers.ts`
- API/client: `services/session.ts`, `api-routes-session-crud.ts`,
  `session-store.ts`, `SessionSidebar/SessionItem.tsx`
- Deployment/docs: `deployment/vps/docker-compose.yml`, agent-facing
  `environment.md` and `preview.md`
