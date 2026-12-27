---
issue: planning#729
title: Hosted previews
description: Show an app that is already hosted at a web address in the Preview pane, with the ShipIt page API, without starting it per session.
---

# Hosted previews — design

Implements [requirements.md](./requirements.md).

## Shape

```yaml
hosted-previews:
  planning:
    url: https://planning.example.com/
```

`shipit.yaml` → `parseHostedPreviews` → WS `hosted_previews` → preview store → one more kind of
slot in the pane's iframe pool. Nothing runs on the server (req 2).

- **List (req 5).** Setup and every `shipit.yaml` change emit the whole list. A viewer that attaches
  gets it from the file (`hosted-previews.ts`), so there is no server state to keep. The message is
  dropped by the client when it names another session.
- **Trust (req 6).** An untrusted repository's list is sent as empty. A project without a remote
  counts as trusted, as everywhere in ShipIt, and Ops and sandbox sessions get no list because they
  have no Preview tab. The server's dispatch gate
  (docs/243-agent-messaging-trust-gate) refuses its messages separately.
- **Selection.** Remembered per session, apart from the service target, because that one is
  keyed by port. `activeHostedPreview` derives what is shown: the remembered app, or the first one
  when the project has no Compose. Picking a service clears it.
- **Slot (req 4).** The key is `{sessionId}:hosted:{encoded url}`. A frame per session costs a load on the
  first visit, but it is what ties a message to its session: only the active frame can send.
- **Page API (req 3).** A hosted frame may send `ready` and `agent_message` only. The other
  messages on that channel belong to ShipIt's injected scripts and can start services or move the
  pane. The frame gets none of the repository's camera or microphone grants, and is sandboxed so it
  cannot navigate ShipIt itself; its popups are not sandboxed, because sign-in uses them. Its
  errors do not reach the error panel or Auto-fix, which would send them to whichever session is
  open. A refused message returns no reason, because the reason can name the session's provider.

## Loaded directly, not through the preview proxy

The proxy would inject `window.shipit` with no change to the app. It would also put the app on a
ShipIt origin, where its cookies, its OAuth redirect addresses and its CORS rules do not hold, and
make the orchestrator fetch addresses that a repository names. So the browser loads the app from its
own address, and the app includes the SDK as a script:
`shipit-docs/agent-interface-sdk.js`, generated from the same `bootstrap.ts` by
`scripts/build-page-sdk.ts`. A test fails when it is stale.

## Limits

- ShipIt cannot see that an app refuses framing: the browser reports nothing to the embedder.
- Refresh and Home rebuild the frame at the listed address. The app's current route is unknown.
- `shipit-preview://` links and embeds resolve Compose services only.
- A plugin cannot export a hosted preview.

## Key files

- `src/server/shared/shipit-config.ts` — `parseHostedPreviews`
- `src/server/orchestrator/hosted-previews.ts`, `service-manager-setup.ts`, `route-registry.ts`
- `src/client/stores/preview-store.ts`, `stores/hosted-preview-memory.ts`
- `src/client/hooks/useHostedPreviewSlot.ts`
- `src/client/components/PreviewFrame/PreviewFrame.tsx`, `PreviewToolbar.tsx`
- `scripts/build-page-sdk.ts`
