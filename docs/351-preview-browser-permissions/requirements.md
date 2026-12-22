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
3. When an app in the preview pane tries to use one of these three and the user
   has not agreed for the repository, ShipIt asks in the pane. The question says
   what the app wants and for which repository, and offers **Allow** and **Not
   now**.
4. Allow makes the permission work by reloading the preview.
5. A switch in Project Settings shows whether the user has agreed, and takes the
   permission away again.
6. The user agrees to the camera, the microphone and screen capture separately.
   Agreeing to one does not give an app another.

## Open questions

None.

## Resolved questions

- 2026-12-22 — Which functions work always, and which only after the user agrees?
  **Answer:** VR, fullscreen, sound and copying to the clipboard always work.
  Camera, microphone and screen capture work only after the user agrees, once per
  repository. (req 1, 2)
- 2026-12-22 — How does the user meet the question? Offered: ShipIt asks in the
  pane when an app tries, with a switch in Project Settings to take it away; only
  the switch; or a permanent button in the preview toolbar. **Answer: ShipIt asks
  in the pane.** The accepted limit: ShipIt cannot ask for a page that it could
  not add its script to, and the switch still works there. (req 3, 4, 5)
- 2026-12-22 — Does the user agree to all three together, or to each one
  separately? **Answer: each one separately.** The accepted cost: an app can ask
  more than once, and each new agreement reloads the preview. (req 6)
