---
issue: nikzlabs/shipit#3480
title: Preview browser permissions — design
description: The preview frame carries an allow attribute built from fixed entries plus three browser-only grants stored on the repository, and a changed grant replaces the frame.
---

# Preview browser permissions — design

Implements [requirements.md](./requirements.md).

## The `allow` attribute

A preview is a frame of another origin, so the browser refuses these functions
unless the frame's `allow` attribute names them. `utils/preview-permissions.ts`
builds it:

- always: `xr-spatial-tracking; fullscreen; autoplay; clipboard-write` (req 1);
- per grant: `camera`, `microphone`, `display-capture` (req 2, 6).

An entry with no origin list means the origin of the frame's `src`, so a page that
navigates the frame to another site takes no permission there. A service embedded
in another service's page gets one only when that page's own `<iframe>` passes it
on, as on any website.

## Why the consent is ShipIt's own

The browser asks for the camera and the microphone on behalf of the **outer**
page's origin. Once the user has allowed them for ShipIt itself — voice input
asks for the microphone — a frame with the `allow` entry gets them with no
prompt. So the browser's question cannot stand in for a consent per repository.
Measured with Chromium 160 for the camera and the microphone.

## The grants

Three booleans on the `repos` row, one table in `shared/preview-media.ts`. A write
changes the row with that exact URL and no other. They are written through
`PATCH /api/repos/:url`, which a session container cannot reach, so neither the
agent nor the code in the preview can set one. Each is a declared setting
(`project.previewCamera`, `project.previewMicrophone`,
`project.previewScreenCapture`) on a **Preview** tab in Project Settings (req 5). The agent can propose one; the user's click applies it.

A session with no repository has nowhere to keep a grant, so it has none. Sandbox
and Ops sessions have no preview pane.

## A changed grant replaces the frame

Browsers read `allow` when a frame loads its page, so changing the attribute alone
neither gives nor takes a permission. Each slot in the iframe pool records the
`allow` it was made with. When the value its session's repository gives now is
different, the slot is dropped: the visible one is made
again at the path it was on, a hidden one when the user comes back to it (req 4, 5).
Dropping also ends a capture that is running, which is what makes withdrawal real.
It is checked before the pane's own "is the service up" gates, so a frame hidden
behind a stopped service loses the permission too.

The repository comes from the row of the **slot's** session, never the active one.
A session is in no list before its first message and can leave every list later, so
`sessionRepoUrls` keeps the latest known one: first the repository the session was
claimed for, then what the live list says.

## The question

ShipIt's injected script wraps `getUserMedia` and `getDisplayMedia` on
`MediaDevices.prototype`. A call posts `media_request` with what it asks for and
then runs unchanged. The pane accepts the message only from a slot's own window
and origin, and shows a bar above that slot's page for whatever is not granted.

The bar asks for one permission at a time, also when one call wants two (req 6).
Allow gives that one and reloads; the app then asks for the other.

- **Not now** is quiet for that permission until the page loads again.
- While the preview is fullscreen the bar waits, so the half second starts when the
  user can see it.
- A question belongs to the frame that asked. A replaced frame starts with none.
- The wrapper reads data properties of the constraints only, so it never runs a
  getter of the page before the browser does.
- The page decides when the bar appears, so it could place **Allow** under a click
  the user is already making. Allow ignores clicks in the first half second, and a
  bar whose contents change starts that again.

ShipIt cannot ask for a page its script did not reach, for speech recognition or
the old `navigator.webkitGetUserMedia`, for constraints that are not a plain
object, or for a service embedded in another page.
The switches work for all of them, except that an embed also needs the entry on
its `<iframe>`.

## Plain http

On an address that is neither https nor `localhost` — the usual Tailscale address
is one — browsers give no page `navigator.mediaDevices`, WebXR or
`navigator.clipboard`. Nothing here changes that. The Preview tab says so, because
that is where a user looks when a switch is on and the app still fails.

## Left out

Clipboard reading, geolocation, USB, Bluetooth, serial, MIDI, sensors and screen
wake lock were not asked for and stay refused.

## Key files

| File | Role |
|---|---|
| `src/server/shared/preview-media.ts` | the three kinds: repository field, column, policy name, setting key |
| `src/server/orchestrator/repo-store.ts` | `setPreviewMedia()` |
| `src/server/orchestrator/preview-proxy.ts` | the injected wrapper |
| `src/client/utils/preview-permissions.ts` | the `allow` value for a repository |
| `src/client/stores/repo-store.ts` | writes the grants, and shows a value only once the server has stored it; an HTTP read gives way to a newer `repo_list`, so nothing old can give back a permission |
| `src/client/hooks/useSlotPermissions.ts` | each slot's repository, and dropping a slot whose value changed |
| `src/client/components/PreviewFrame/MediaRequestBar.tsx` | the question |
| `src/client/components/PreviewMediaPermissions.tsx` | the switches |
