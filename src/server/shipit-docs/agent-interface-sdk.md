# Agent Interface SDK

ShipIt injects a small `window.shipit` API into HTML shown as the active service Preview or active rendered Present artifact. Use it when an interface you build should collect values and send a composed instruction back to the agent that owns the session.

```ts
await window.shipit?.ready;
await window.shipit.agent.sendMessage({ text: "Apply the settings selected in the form" });
```

The call may run from a click, form submission, load callback, timer, or other application logic. A recent user gesture is not required. Avoid accidental loops: do not send again merely because the page reloaded after the agent changed a file.

## Detection and visibility

Presence alone does not prove embedding. Wait for the parent handshake and feature-detect `embedded`. `visibility.current` is `null` until the first authoritative host message.

```ts
await window.shipit?.ready;
if (window.shipit?.embedded) {
  const unsubscribe = window.shipit.visibility.subscribe(async (visible) => {
    if (visible) await audioContext?.resume();
    else await audioContext?.suspend();
  });
}
```

Use visibility to pause audio, media, animation, polling, and expensive timers. The subscription immediately receives an already-known value and returns an unsubscribe function.

## Message behavior

- The page supplies only final `text`; it cannot select a session or spoof Preview/Present provenance.
- ShipIt shows a normal user bubble with a `Preview` or `Present` Agent Interface SDK badge.
- The agent receives ShipIt-authored context explaining that the instruction came through the SDK and may have been automatic.
- Dispatch follows normal behavior: start when idle, live-steer when enabled and supported, otherwise queue.
- After the session's pull request merges, the message obeys the composer's **Start from the latest base** and **Compact the context** tick boxes as a typed message does.
- The Promise resolves when ShipIt accepts the request, not when the agent finishes.
- Empty messages and messages over 50,000 characters are rejected.
- Repository-backed sessions require **Trust this repository**; the server enforces it.
- Only the active Preview or rendered Present HTML frame can send. Background and ordinary file/gallery/diff frames are rejected.
- A service **embedded inside another page** (`<iframe src="shipit-preview://…">`, see `chat-links.md`) is not that frame. Its handshake never completes, so `ready` rejects and `sendMessage` throws. Put the call in the embedding page.

## Hosted previews

An app listed under `hosted-previews` in `shipit.yaml`
([shipit-yaml.md](shipit-yaml.md)) loads from its own address, so ShipIt cannot
inject `window.shipit` into it. The app includes it:

1. Copy `/shipit-docs/agent-interface-sdk.js` into the app and serve it from there.
   It has no dependencies and no settings.
2. Load it before the page's own scripts:
   `<script src="/agent-interface-sdk.js"></script>`.
3. Let ShipIt frame the app: send no `X-Frame-Options`, and send
   `Content-Security-Policy: frame-ancestors https://<your ShipIt host>`. Without
   that header any site can frame the app, and the SDK answers whichever page does.
   When a header forbids ShipIt, the pane shows the browser's own "refused to
   connect" page.

The API is the one above, with the same limits. The app does **not** learn which
session, repository or branch it is shown in; a message goes to the session the
user has open. A refused message gives the app no reason; ShipIt shows the reason to
the user. Two more differences from a Compose preview:

- **Sign-in happens inside a frame on another site.** The app's session cookie
  needs `SameSite=None; Secure`, and some browsers block such cookies anyway.
  A login page that refuses to be framed must open in a popup.
- **Outside ShipIt, `ready` rejects.** The same app opened in an ordinary tab has
  `window.shipit.embedded === false`, so catch the rejection and hide the control.

The pane shows no path for the app, Back is off, and Refresh loads the listed
address again. The camera, microphone and other permissions the user gives a
repository's previews do not reach it.

## Form example

```html
<form id="setup"><input name="framework" required><button>Apply setup</button></form>
<output id="result"></output>
<script>
  setup.addEventListener("submit", async (event) => {
    event.preventDefault();
    const values = Object.fromEntries(new FormData(setup));
    try {
      await window.shipit.ready;
      await window.shipit.agent.sendMessage({
        text: `Apply this setup:\n${JSON.stringify(values, null, 2)}`,
      });
      result.textContent = "Sent to agent";
    } catch (error) {
      result.textContent = error instanceof Error ? error.message : "Send failed";
    }
  });
</script>
```

