---
issue: nikzlabs/shipit#3480
title: Preview browser permissions
description: Pages in the preview pane may use VR, fullscreen, sound and the clipboard as in a tab of their own, and the camera, microphone and screen capture after the user agrees once per repository.
---

# Preview browser permissions

A preview is shown in a frame with an origin of its own. Browsers refuse several
functions to such a frame unless the page around it passes them on, and ShipIt
passes on none. So an app that works in a browser tab can fail in the preview
pane.

## Requirements

1. In the preview pane, an app can always use VR (WebXR), fullscreen, sound that
   starts by itself (autoplay), and copying to the clipboard.
2. In the preview pane, an app can use the camera, the microphone and screen
   capture only after the user agrees, once per repository.

## Open questions

- How does the user meet the question: does ShipIt ask when an app tries to use
  the camera, the microphone or screen capture, or does the user turn it on in a
  setting?
- Does the user agree to the camera, the microphone and screen capture together,
  or to each one separately?

## Resolved questions

- 2026-12-22 — Which functions work always, and which only after the user agrees?
  **Answer:** VR, fullscreen, sound and copying to the clipboard always work.
  Camera, microphone and screen capture work only after the user agrees, once per
  repository. (req 1, 2)
