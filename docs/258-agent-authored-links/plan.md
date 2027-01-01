---
issue: planning#334
title: Agent-authored links into the Preview and the Present tab
description: A markdown link the agent writes that opens a place in the user's own app or presented artifact, and tells that page about the click.
---

# Agent-authored links — design

Implements [`requirements.md`](./requirements.md). Requirements are cited as
`(req N)`.

## The gap

An app the user built can already talk *to* the agent: the Agent Interface SDK
(docs/242) injects `window.shipit` into the active Preview page and the active
rendered Present artifact, and page JavaScript sends a composed instruction back.
The return direction has no affordance at all. The agent can say "requirement 7
needs attention" but cannot make "requirement 7" a thing you click (req 1).

Two link pipelines already exist in chat and neither fits: `remarkLinkifyPaths`
addresses repo files and `remarkLinkifyIssues` addresses tracker issues. Both
point at ShipIt-owned destinations. Nothing points into the user's own app
(req 6).

## Shape

Two URL schemes, written as ordinary markdown links (req 7):

```markdown
[requirement 7](shipit-preview://web/requirements/7?highlight=7)
[REQ-7](shipit-present:/persist/requirements.html?item=7#req-7)
```

- **`shipit-preview://<service>/<path>`** — the authority is the **Compose
  service name**, never a port (req 8). ShipIt resolves the name against the
  session's *declared* services and finds the port itself; whether that service
  happens to be running is a separate question (req 12).
- **`shipit-present:<file path>`** — the file path is already the artifact's
  identity in the Present carousel, so it needs no new identifier.

Both accept a query string and a fragment:

- The **fragment** names the place inside the destination (req 9).
- In the Preview, the **whole address** becomes the URL the page is navigated
  to, so the query and fragment are what the page reads to react (req 11).

Both are optional. A pointer with neither addresses the destination as a whole,
which req 5 explicitly permits.

That is the whole syntax. No new tool, no new card, no new persisted message
type — a pointer is text in an existing assistant message, so it survives
history reload for free.

### Why the address is the whole payload

Req 9 and req 11 could each have grown their own mechanism — a fragment for
scrolling, a separate structured payload for page JS. They collapse into one:
the address the agent wrote *is* the payload. A page that only wants the anchor
uses the fragment; a page that wants to react reads the same values off its own
`location`. One thing for the agent to author, one thing to document, and no
API surface to keep working forever.

### Choosing the rendered form (req 1)

One reserved query parameter, `shipit-render=link|badge|button`, defaulting to
`link`:

```markdown
Two need attention: [REQ-7](shipit-present:/persist/reqs.html#req-7) and
[REQ-9](shipit-present:/persist/reqs.html#req-9).

[Open the failing one](shipit-present:/persist/reqs.html?shipit-render=button#req-7)
```

It is stripped from the URL the page is navigated to, so a page never sees
ShipIt's own presentation knob among its parameters. The `shipit-` prefix is what makes
that strip safe to state as a rule rather than a special case.

Markdown gives no other place to put this. The link *title* is a tooltip and
already used; a scheme variant (`shipit-present+button:`) multiplies the schemes;
and a distinct markdown syntax would not survive the existing remark pipeline.
A reserved parameter costs one line in the parser and reads acceptably in raw
markdown, which is what the agent authors.

**Badge and button are presentation only.** All three forms parse, resolve and
click identically; the form selects a component in `MarkdownLink` and nothing
else. A button renders as a block-level affordance, a badge as an inline pill
matching `IssueBadge`'s line-box discipline (`text-[0.85em]`, `leading-none`, no
vertical padding — a badge must not push prose lines apart), and a link as
ordinary prose link styling.

## Flow

### Resolve first, then reveal

The click resolves the destination **before** touching the user's panel, and
reveals only once there is something actionable to show. Revealing first would
mean a malformed pointer or a missing artifact replaces whatever the user was
looking at and *then* apologises with a toast.

Revealing means: select the right tab, flip the mobile layout to the workspace
column, close the mobile sidebar. `PresentToolChip` already performs exactly
that three-call sequence (`message-tools.tsx:436`); this extracts a
`revealWorkspaceTab(tab)` helper both use rather than duplicating three store
calls.

The two panels differ in a way that matters for delivery timing: `PreviewFrame`
is **always mounted** and merely hidden via CSS (`App.tsx:1665`), while
`PresentPane` is **conditionally mounted** (`App.tsx:1819`) — it does not exist
until its tab is selected. So a Present pointer must reveal before it can expect
any frame or DOM to deliver into.

A stopped-but-valid service is actionable, so it reveals *before* the start is
sent — that is how the user sees the service booting instead of a blank pause.

### Preview (req 2)

1. `parseShipitLink` resolves the href to `{ service, target }` — `target` being
   the path, query and fragment with `shipit-render` removed.
2. The service name is matched exactly against `preview-store.services`. No
   declared service by that name, or one with no declared port → req 10 toast.
3. The click records an **intent** (below) and selects the port.
4. A live slot is navigated by **handing the destination URL to the injected
   preview script** (`navigate` command) — unless the page is already there.
5. A service that is not running is started first (req 12), below.

**"Already there" is decided against the path the page REPORTED, not the slot's
entry URL.** `previewPaths` is written by the injected script on load and on
every history change, so it tracks client-side routing; the slot URL is only
where the page started. Comparing against the entry URL breaks both directions —
a slot created at `/x` whose app has since routed to `/y` refuses to go back, and
a slot created at `/` reloads the app on every repeat click. The decision is
`resolvePointerNavigation`, split out of `PreviewFrame` because the component
around it (iframe pool, health poller, postMessage bridge) is not testable in
isolation while the comparison is.

There is no delivery step. The page's reaction (req 11) is the URL it is now
at — `location.search`, `location.hash`, `hashchange` — so navigating *is* the
delivery. This is why the Preview needs nothing from the Agent Interface SDK.

#### The intent, and why it is not `previewPaths`

An earlier draft wrote the destination straight into
`previewPaths[sessionId:port]`, reusing the map the iframe pool reads when it
creates a slot. That map is the wrong home: it means *"the last path this page
reported about itself"*, and a live page writes to it at any time through the
injected `path` message (`PreviewFrame.tsx:295`). A document still on screen
during a pending start or navigation can therefore overwrite the destination
before it is ever used — the queued destination and the observed location are
two different facts and must not share a slot.

So a click records:

```ts
{ sessionId, service, port, slotKey, targetPath, clickId, phase, startedAt }
```

- **`sessionId`** — the intent is cancelled on a session switch. It describes a
  destination in one session and means nothing in another.
- **`clickId`** — every click gets a fresh one, and **last click wins**. Two
  rapid pointers, especially to different services, resolve to the most recent;
  an earlier intent that has not completed is dropped, not queued.
- **`phase`** — `pending` | `starting` | `navigating`. `starting` means a start
  is already in flight, so a click arriving during a boot waits rather than
  sending a second one. (An earlier draft had a `delivering` phase; it went with
  the SDK channel, since navigating *is* the delivery.)
- **`startedAt`** — an intent that never resolves is dropped after a TTL. Not a
  failure detector: without it a service that never starts would leave the
  destination armed, and selecting that port by hand much later would yank the
  user somewhere they no longer remember asking for.
- There is no `payload` field. Once the SDK channel was cut, the parsed query
  and fragment had no destination other than the URL itself — so `targetPath`
  carries them and nothing needs to survive alongside it.
- There is no `phase` field either. The one durable fact the flow needs is
  *"have we asked this service to start?"*, and it lives in a **ref inside
  `usePreviewLinkIntent`**, not on the intent. Writing it to the store would
  re-run the effect with the service status unchanged — still `stopped`, because
  the server has not answered yet — and the "did the start take?" branch would
  fire against its own write every time. Keyed by service name, it also survives
  a second click replacing the intent, which is what stops two rapid clicks on
  one stopped service from sending two starts.

**Re-clicking the same pointer.** A repeat click re-runs whatever is cheap and
idempotent — focusing an artifact, scrolling a markdown heading — and never
reloads or rebuilds a page to do it. A Preview page already at the destination
is left alone, and a rendered HTML artifact already showing the fragment is not
remounted. Both would mean discarding state the user's own scripts hold in order
to repeat something the requirements already say produces nothing (see
"the page-facing contract" in `requirements.md`).

The desired path is used when creating the slot; the reported path is committed
to `previewPaths` only after the new document loads, which keeps that map's
existing meaning intact.

**Stale service messages.** `service_list` and `service_status` handlers ignore
their `sessionId` today (`service-list.ts:5`, `service-status.ts:5`), so an
intent must check the session itself rather than trusting that a status belongs
to the session it is waiting on.

**On step 4, and why it is not a `src` assignment (req 13).** It was one, on the
reasoning that the parent *can* navigate a cross-origin iframe — true, but it
navigates it the only way a parent can, by loading a document. So a pointer at a
place inside the page the user was already on tore the app down and rebuilt it:
a visible blink and every bit of in-page state gone, which is precisely what a
pointer *into* a page must not do. The injected script is on the other side of
the boundary, where the live `location` is readable, so it can tell the cases
apart:

- **Same path, only the fragment differs** → `location.hash = …`, the platform's
  own same-document path. No request, no reload; it fires `hashchange` and
  scrolls, so nothing has to be synthesized. This is the reaction channel req 11
  already promises the page.
- **Same path, anything else** (the query moved, or the fragment was removed)
  → no browser-provided same-document route exists: a query change is
  cross-document by default, and the navigation algorithm takes its fragment
  path only for a *non-null* destination fragment, so even dropping a `#` would
  otherwise reload the app. So the entry is rewritten with `pushState` — the
  wrapped one, so the parent's path report follows — and then what the browser
  would have fired is fired: `popstate` when the query moved, `hashchange` when
  the fragment did.
- **A different path** → a real navigation, which loads. Through
  `navigation.navigate()` where the Navigation API exists, so an app that routes
  on it can intercept and stay same-document; falls back to `location.assign`.
- **No injected script** (a non-proxied local preview, a 502, an auth-gated
  response — the slot never reported `loaded`) → the `src` assignment, as
  before. A document load, but it arrives.

**The boundary is the path**, and the requirement is what puts it there: same
path means *the page the user is already on*, so everything left — the query,
the fragment — is that page's own state. A different path is plausibly a
different document, where a rewrite would leave stale content under a new URL.

**`popstate` is a bet, taken deliberately.** It is what every mainstream
client-side router listens on, so the rewrite re-renders the app in place. A page
that reads `location.search` once at load and never routes hears nothing and
keeps its old content under the new URL — silent, with no error anywhere. The
requester accepted that on the grounds that these previews are debug tools the
agent itself built and therefore manage history properly (receipt in
`requirements.md`, 2026-08-10), and explicitly did *not* want it gated on
detecting that the page had registered a `popstate` listener.

The command travels the same unauthenticated channel as `back`/`forward`/
`reload`, which the first draft counted against it. That listener now checks
`event.source === window.parent`, and `go` refuses any URL off the preview's own
origin — so the widening is a command that only the embedder can send and that
cannot leave the origin.

**The message is posted to the slot's origin, never `"*"`.** Unlike `reload`, it
carries the agent-authored URL. `reloadableWindowsRef` records a *capability*
and is deliberately not cleared on refresh, but a `WindowProxy` keeps its
identity across document and origin changes — so a frame the previewed app has
since navigated somewhere else still matches the gate. An explicit target origin
is what stops that URL reaching a foreign page; the browser drops the message
instead, which leaves the click doing nothing — the accepted best-effort class
(req 10), not a leak.

**A rejected `navigation.navigate()` is swallowed, not recovered from.** Its
causes are an interceptor deliberately aborting (an unsaved-changes guard) and a
superseding navigation; forcing `location.assign` would override the app in the
first case and fight it in the second. Reporting it instead would need the
correlated request/result protocol req 10 explicitly declines.

### Present (req 3)

1. `parseShipitLink` resolves the href to `{ filePath, fragment }`.
2. `present-store.ts:focusByPath` prefers an exact path match, then compares both
   paths with the `/workspace/` prefix and a leading `./` removed (req 15).
   Exact matches preserve selection when legacy registrations have separate
   IDs for non-canonical absolute paths. Other absolute paths remain
   distinct. The lookup uses only the active session's presented entries. No
   such artifact → req 10 toast naming the path.
3. The fragment is honoured — by a different mechanism per artifact kind, below.

Focusing has to do more than move the carousel index, because three pane states
can leave a pointer pointing at nothing on screen:

- **The gallery.** `focusById` does not close it today (`present-store.ts:240`),
  and with the grid open there is no rendered artifact at all — no SDK frame, no
  markdown DOM. `focusByPath` closes the gallery.
- **Source view.** `viewMode` is local `PresentPane` state that resets only when
  `activePresentId` changes (`PresentPane.tsx:130`), so re-clicking a pointer to
  the *already-active* artifact would leave it showing source and deliver
  nothing. A pointer addresses a place in the **rendered** artifact, so
  delivering one switches to rendered mode. This is a deliberate choice over
  preserving the user's source view: the pointer's whole meaning is "look at
  this thing", and honouring the view mode would silently drop the request.
- **Content not fetched yet.** Bytes load lazily (`PresentPane.tsx:183`), and a
  pointer commonly *is* what first shows the artifact. Delivery waits for the
  content and the matching DOM/frame; a fetch failure is a req 10 outcome.

### Starting a stopped service (req 12)

**A stopped service already knows its port.** Services are seeded from the
compose file with the port extracted and `status: "stopped"`
(`service-manager.ts:915`), and `service_list` carries that port to the client
verbatim (`compose-attach-replay.ts:56`). The port is a *declared* value, not a
runtime discovery. Every resolution step above therefore works unchanged on a
stopped service: the slot key `sessionId:port` is computable at click time, and
`previewPaths` can be written before anything is running.

So req 12 adds exactly one thing to the flow: when the resolved service's status
is not `running` or `starting`, send `{ type: "start_service", name }`.

**`error` counts as "not running".** A service sitting in `error` from some
earlier attempt of its own is not this pointer's failure, and refusing it would
leave the user holding a link that can never work again — so it is started like
any other stopped service. What makes an `error` a req 10 failure is reaching it
*after* our own start request, which is exactly the distinction the
start-requested ref draws. A return to `stopped` is deliberately not reported:
it is also what the service reads as in the moment before the server answers,
and telling the two apart is the undetectable class req 10 is best-effort about.

`start_service` is a **WebSocket** message and the socket is held by `App`, which
threads `send` down as props (`PreviewServicesDrawer.tsx:526`). A markdown link
click handler is nowhere near it, and a module-level `send` singleton would be a
new global for one call site — so `App`, which already owns both the socket and
the store, sends it off the stored intent.

Status handling is three-way and the middle case matters: `stopped`/`error` →
send `start_service`; `starting` → wait without re-sending (a click arriving
during a boot must not queue a second start); `running` → navigate now.

**The intent must reselect its own port when the target reaches `running`.**
This is the part that does not fall out for free. Starting a service emits a
`preview_status` carrying only the ports currently running
(`container-session-runner.ts:704`), and the client's handler clears
`selectedPort` when the selected one isn't among them
(`preview-status.ts:22`). In a session where service A is already running and
the pointer targets stopped service B, the panel therefore stays on A after B
starts, unless Compose ordering happens to put B first. So the intent watches
for *its* service reaching `running` and selects that port explicitly —
`selectedPort` is a view of the present, never durable pending state.

Guard test: A running, click a pointer to stopped B, B starts, B becomes the
active slot at the authored path.

Once the port is selected the rest follows: the health poller creates the slot,
and the slot URL is built from the intent's `targetPath`. The destination
survives the wait because the click recorded a *destination*, not a navigation
to perform at click time — the same property that makes a not-yet-open preview
work. The user watches it boot on the Preview tab, revealed before the start
was sent.

### Present delivery — two mechanisms, by artifact kind

Only *rendered HTML* runs inside a frame with the SDK (`PresentPane.tsx:80`).
Markdown takes a different path entirely, and that is what makes req 9's
markdown support cheap:

- **Markdown** renders in ShipIt's **own DOM** (`MarkdownReviewView` →
  `MarkdownSelectionComments`), not in an iframe. So the pane scrolls to the
  fragment itself: query a Present-only container ref for `h1`–`h6`, slug each
  heading's text, scroll the match into view. No SDK, no postMessage, no
  handshake timing. Req 11 does not apply — a markdown artifact has no scripts.

  No ref is exposed through that stack today, so this adds one — a dedicated
  Present container ref, not a reach into `MarkdownSelectionComments`' internals.

  **The slug algorithm is a contract, not an implementation detail**, because the
  agent has to author fragments that match it. One tested function: take the
  heading's rendered `textContent` (so inline code and emphasis contribute their
  text), lowercase, strip anything that is not alphanumeric/space/hyphen,
  collapse whitespace runs to single hyphens, trim leading and trailing hyphens.
  No de-duplication suffixes — **duplicate headings resolve to the first match**,
  which is stated in the agent-facing docs rather than left to be discovered.
  The fragment is percent-decoded before matching. No match is a req 10 outcome,
  never a silent success.

  This deliberately does **not** add `id` attributes in the markdown renderer.
  That renderer is shared with chat, PR bodies and docs, so slugging headings
  there would change every markdown surface in the app to serve one pane. Text
  matching at click time is confined to the Present pane and needs no new
  dependency (`rehype-slug` would be one, and the dependency policy makes that a
  deliberate act rather than a convenience).

- **Rendered HTML** gets a **scroll script injected into the `srcDoc`**, the way
  the CSP meta already is (`RenderedFrame.tsx:56`). The artifact is mounted from
  `srcDoc` with `sandbox="allow-scripts allow-forms"` and no `allow-same-origin`
  (`RenderedFrame.tsx:88`), so its document URL is `about:srcdoc` on an opaque
  origin: there is no `location.hash` to set and no fragment the parent can
  navigate it to. With no API (req 11) there is also no channel to send one
  over — so the fragment is baked in when the frame is built:

  ```html
  <script>addEventListener("DOMContentLoaded",function(){
    var el=document.getElementById(FRAGMENT); if(el)el.scrollIntoView();
  })</script>
  ```

  The fragment is JSON-encoded into that string, never concatenated raw. A
  changed fragment re-renders the `srcDoc`, which remounts the frame — acceptable
  because a pointer click is a deliberate "show me this", and it keeps the whole
  mechanism to one injected script with no message passing, no handshake, and no
  public surface.

- **Everything else** — SVG, images — is focused and nothing more. There is no
  place inside an image to address. This is a design consequence of req 9
  naming HTML and markdown, not a requirement of its own: the human answered
  "also markdown", and nobody asked what an anchor into a PNG would mean.

## No SDK changes

An earlier design added `window.shipit.links` — a subscribe/replay channel
delivering `{ params, hash }` to both surfaces. It is **cut entirely**; the Agent
Interface SDK is untouched by this feature.

The reasoning that removed it is worth keeping, because it is what makes the
rest small. The Preview never needed it: a pointer navigates the page to the
authored URL, so `location` already carries the payload, and a page reacting to
`hashchange` is using the platform rather than a ShipIt API. That left presented
HTML as the channel's only justification — and the requester judged that a
single presented page reacting in script is the wrong shape for the capability
anyway ("that should be in a more permanent preview service").

What went with it: the deliver-on-handshake machinery in the Preview flow, the
replay semantics, the opaque-origin `postMessage` delivery and its
confidentiality caveat, a public API surface to document and never break, and
the `bootstrap.ts` changes. What survives is one injected scroll script.

The cost is stated in `requirements.md`: a repeat click on an identical pointer
changes no URL and therefore produces no event, and presented artifacts cannot
react in script at all.

**The scroll cannot fire on receipt**, though. The script is injected into
`<head>`, so for a Present artifact — where the click is what mounts the frame —
it runs before the document has parsed and `getElementById` returns null. The
promised no-JavaScript anchor would silently do nothing, which is the whole point
for a page with no script. So it defers to `DOMContentLoaded`, running
immediately only when `readyState` is already past loading. Both orderings need a
test; the early one is the default case.

## Pointers the artifact itself carries (req 14)

A pointer was only ever live in **chat**, so a link the agent wrote *into* an
artifact it presented was dead on click: the artifact is mounted from `srcDoc`
on an opaque origin, and `shipit-preview://` is a scheme that frame can do
nothing with, so the click was swallowed with no error anywhere. Req 14 makes
the artifact a surface the schemes are live on, alongside chat.

Nothing about resolution changes. Both kinds end at `openShipitLink`, which is
the same function a chat pointer calls, so starting a stopped service (req 12),
the toasts (req 10) and the same-path navigation (req 13) are inherited rather
than re-implemented. What differs is only how the href gets there:

- **Markdown artifacts** render in ShipIt's own DOM, so this is the existing
  opt-in renderer capability switched on one surface further down:
  `FileContentView` → `MarkdownReviewView` → `MarkdownSelectionComments` →
  `MarkdownBlock`, which then selects `shipitLinkComponents` and the
  scheme-preserving `urlTransform`. A prop, not a context, because the flag has
  to stay a primitive over module-level component maps for the memo to hold —
  and because an ambient switch would silently enable every markdown surface
  that happens to render inside a pane.
- **Rendered HTML artifacts** get a second injected script beside the scroll
  one. It intercepts a click on any `shipit-*` href in the **capture** phase,
  `preventDefault`s it and posts `{ type: "link_click", href }` to the parent,
  which parses it exactly as `MarkdownLink` would. Capture, because a page that
  calls `stopPropagation` on its own links would otherwise keep the click from
  ever arriving. `preventDefault` runs for the auxiliary buttons too but only a
  primary click opens: a middle-click on a custom-protocol href is what hands it
  to the OS protocol handler, which is the same reason a chat pointer carries no
  real `href`.

  Two details are the difference between "matches the demo" and "matches the
  platform", and both were review findings. The anchor comes from
  **`composedPath()`**, not a `parentNode` walk from `event.target`: inside a web
  component the target is retargeted to the host, so a walk finds nothing and a
  link in an open shadow root stays dead. And the href is **trimmed**, because
  the HTML URL parser strips surrounding whitespace — so ` shipit-preview://…`
  is a pointer the browser resolves and an untrimmed match would skip, while a
  trailing space forwarded verbatim addresses a path that has a space in it.
  That is agreement with the platform, not the repair the parser refuses to do:
  everything between the first and last non-whitespace character is still passed
  through byte-for-byte.

**This widens no trust boundary, and that is not an assumption — it is the same
gate the SDK already passes.** A presented HTML artifact already runs its own
scripts and can already send a composed instruction to the agent
(`handleAgentInterfaceRequest`), which is a strictly stronger capability than
naming a destination.

**A click is not what the receiver can verify, so visibility is what it gates
on.** `link_click` is an ordinary `postMessage` and a frame can send one with no
click behind it — the first cut of this said a pointer "needs a user click",
which was a claim about the *artifact's* behaviour dressed up as a check, and
the review caught it. So the receiver applies the condition the SDK channel
already applies to the same frame: the Present tab honours a pointer only when
that artifact is the rendered thing on the selected tab (`agentInterfaceActive`),
and an inline card only while it is on screen. An artifact scrolled far up the
transcript cannot start a service or take over the workspace, which is the
outcome that mattered; a *visible* artifact posting one without a click is
within what it can already do.

The rest of the boundary is unchanged and enforced the same
way: the flag is **default off**, and the file-preview dialog — which renders
repository files ShipIt did not author — does not set it. `RenderedFrame` is
shared with that dialog, the diff media view and the gallery thumbnails, so the
injection is a prop those three never pass.

**Scoping follows the surface.** An inline present card sits in the deferred
transcript, so it reads `ShipitPointerSessionContext` and refuses a click that
belongs to the outgoing session, exactly as `ShipitPointer` does. The Present
tab renders the active session's own store and is unscoped.

**SVG artifacts are deliberately left out**, as they are for fragments: only the
two kinds req 9 names can be addressed *into*, and an SVG's own `<a>` stays the
browser's business.

**Requirement provenance.** Req 14 names `shipit-preview://`, which is what the
requester asked for. `shipit-present:` rides along as a design consequence and
not as a second requirement: resolution is one parser and one `openShipitLink`,
so honouring one scheme and dropping the other would be an extra branch whose
only effect is a dead link between two artifacts.

## Pointers in a previewed service page (req 16)

A service page is the project's own document, served through the preview
proxy, so a `shipit-preview://` href there was handed to the browser, which can
do nothing with an unregistered scheme: the click was dead. The fix has the same
shape as req 14 — the page reports the href and ShipIt resolves it through
`openShipitLinkHref` — and only the transport differs.

- **The page side** rides in the script the proxy already injects into every
  previewed HTML document that has services to resolve against: the embed
  resolver (`shared/preview-embed/bootstrap.ts`, docs/313-embedded-preview-services).
  That script is injected whenever the session declares a service with a port,
  and a link can only open such a service, so no new injection, CSP hash or
  marker is added. A page with its own CSP keeps working because the proxy adds
  the script's hash to `script-src`, and to `script-src-elem` when the page
  sets one. The listener copies
  req 14's rules: capture phase, the anchor from `composedPath()`, a trimmed
  href, `preventDefault` on every button but a report only for a primary click.
  It forwards only `shipit-preview:` hrefs, and posts nothing when the page is
  not framed.
- **The ShipIt side** is `PreviewFrame`, which honours `link_click` under the
  same gate it already applies to `embed_start_service`: the message must come
  from the **active slot's** window, from that slot's **origin**, while the pane
  is **visible**. A page can post without a click, so this is the check that
  holds, exactly as req 14's reasoning says.

**Only the preview scheme.** Unlike req 14, `shipit-present:` does not ride
along: a service page is the project's content, not the agent's, and nikzlabs/shipit#3416 asked
for the preview scheme only. `PreviewFrame` refuses any other scheme itself, so
the page's filter is not the boundary.

**Why this widens no boundary that matters.** The page is not agent-authored,
which is why the schemes stay off for repository text. But a previewed page
already runs its own scripts, already reaches the agent through
`window.shipit` (docs/242), and already starts a sibling service by naming it
in an embed (docs/313-embedded-preview-services req 5, under this same gate).
Opening a declared service of the same session at a path is no more than that.

**A link inside an embed opens nothing.** An embed's parent is the embedding
page, not ShipIt, so its report goes nowhere — the same dead end an embed's
start request has, and docs/313-embedded-preview-services req 7 says an embed
is not the active surface.

## Unopenable pointers (req 10)

Req 10 is **best effort**: this table is the set of failures ShipIt can
determine locally, and it is a design decision — it may grow without the
requirement changing.

A pointer always renders and always accepts a click; one that cannot be opened
explains itself in a toast (`ui-store.setToast`, `variant: "error"`) rather than
silently doing nothing:

| Cause | What the toast names |
|---|---|
| Malformed pointer (fails the parser's gate) | that the address is not valid |
| No declared service by that name | the service name |
| Declared service with no port to preview | the service name |
| `start_service` refused — `send()` returned false on a closed socket (`useWebSocket.ts:151`) | that the session is not connected |
| The service reached `error` after a start | the service name |
| No artifact presented from that path | the path |
| The artifact's content fetch failed | the path |
| No markdown heading matched the fragment | the fragment |
| The service reached `error` after ShipIt asked it to start | the service name |
| The resolved destination is not on the preview's origin | that it points outside the preview |

Each names the missing thing, because "couldn't open that" gives the user
nothing to act on. A *stopped* service is not a failure — it is req 12.

Two rows an earlier draft listed are deliberately absent. A **missing element in
a rendered HTML artifact** is not observable: the frame is opaque-origin and this
feature adds no channel back from it, so the injected script's `getElementById`
miss is invisible to ShipIt. And **a host that cannot carry a preview
subdomain** (a raw IP) is already explained, better than a toast could, by the
Preview panel's own empty state — which the click has just revealed.

**What this deliberately does not cover.** A route that loads and shows the app's
own "not found" screen is indistinguishable from a route that opened correctly;
so is a service that stays `starting` forever, or a `send()` that returns true
and is lost before the server receives it. Detecting those needs a correlated
request/result protocol, acknowledgements and proxy correlation — a subsystem
built to preserve a phrase. Req 10 is best effort precisely so that subsystem
never gets built: a pointer that appears to open is treated as having opened.

A server-side start failure currently comes back as a generic WS error that
renders as a transcript error bubble (`service-handlers.ts:26`, `error.ts:5`);
the intent notices its service reaching `error` and raises the toast. The
services drawer keeps showing what it always showed — this adds the toast the
click promised, it does not move compose diagnostics.

This is deliberately *unlike* `IssueBadge`, which degrades to plain text. That
gate exists because issue references are pattern-matched out of ordinary prose
and may not be references at all. Here the agent wrote the pointer on purpose,
so hiding it would misreport the agent's intent as a rendering decision.

## Where the schemes are live — an opt-in renderer capability

**The schemes must not be enabled globally.** `MarkdownContent` and its
`urlTransform` are shared far beyond assistant chat: PR descriptions and
comments, issue descriptions and comments, plan approvals, reviews, subagent
reports (`message-markdown.tsx:293`, `IssueDetail.tsx:342`,
`PrConversationSection.tsx:46`). Every one of those renders text ShipIt did not
author — a PR comment from a stranger, an issue description, a README quoted
into a review. Enabling the schemes there would let repository- or
tracker-authored markdown present a button that **starts a Compose service**
when clicked (req 12), which is exactly the untrusted-input boundary ShipIt
treats as sacred: ingested content is data, not instructions.

So ShipIt links are an explicit **renderer capability, default off**, switched on
only where the content is agent-authored — assistant chat messages
(`MessageList.tsx:316`) and presented artifacts (req 14, below). Everywhere else
the href falls through to the existing branches and renders as it does today.
The one surface outside this rule is the previewed service page (req 16), which
is not rendered through markdown at all; see "Pointers in a previewed service
page" for why it is allowed.

Mechanically this is a second **module-level** components map, selected by a
`shipitLinks` prop that defaults to off. It must stay module-level, because
`MarkdownContent` is memoised on the premise that its plugins and components are
stable module constants; building one per render would silently reinstate the
O(messages × tokens) re-parse that memo exists to prevent.

`urlTransform` is **not** paired, though an earlier draft assumed it would be.
It passes both schemes through everywhere, and `MarkdownLink` renders a pointer
as **plain text** on any surface that did not opt in. Recognising the scheme in
the transform is what lets that branch tell a pointer apart from an ordinary
broken link at all — react-markdown's default sanitiser rewrites an unknown
scheme to `""`, which would have left an untrusted-surface pointer rendering as
an anchor to nowhere. Passing it through is not what enables it: without the
opt-in the scheme never reaches the DOM, so there is no href and no handler.

That pass-through is restricted to the **`href`** property, which is the only one
`MarkdownLink` guards. Unrestricted, `![x](shipit-present:…)` emits a literal
`<img src="shipit-present:…">` on every surface — inert, but a direct
contradiction of the invariant above and the sort of gap that grows into a real
one later.

**A pointer is also scoped to the transcript that rendered it.** `MessageList`
paints a `useDeferredValue` of the messages, so during a session switch React can
keep the OUTGOING transcript on screen for a frame or more after the stores have
moved to the incoming session — and every resolution above reads those stores, so
a click landing in that window could start a same-named service in a session the
user never pointed at. The messages and their session id are deferred as one
value and the id is published through a context that `ShipitPointer` reads;
a mismatch is ignored silently, because the user clicked a message on its way off
screen. Context rather than a prop: the components map has to stay a module-level
constant for the memo to hold.

This is the one finding of the review that is a genuine security hole rather
than a gap, and it was invisible from the requirements: "the agent can write a
link" says nothing about who else renders markdown through the same component.

## Links to another session (req 17)

`shipit-session:<session id>` is a third scheme through the same parser, the
same three rendered forms and the same opt-in. The id is the one that
`shipit session create`, `list` and `whoami` print, so the agent needs no new
command. `shipit-session://<id>` is accepted too, because the other two schemes
differ on the slashes. Anything after the id except `shipit-render` is malformed.

- **Any session of this install opens, not only a child or the parent.** A
  `--detached` session has no recorded link to the session that started it, so a
  check on the relation would refuse a session the agent did start. The click is
  the user's, and it only moves them between their own sessions.
- **The sidebar's list is not the list of sessions.** It leaves out archived
  sessions and, past a cap, finished ones (`sessions.ts:filterVisibleInSidebar`).
  A child whose pull request merged is such a session, so an id that is not in
  the list is looked up in `GET /api/sessions/all` before the link is called dead.
- **An archived session gets a toast** that names it and points at All sessions.
  Restoring it is the user's decision, not a side effect of a link.
- **The click goes through `ui-store.sessionLinkTarget`**, which
  `useSessionLinkTarget` in `App` consumes. `openShipitLink` is a plain function
  that the transcript, the status card and the Present tab share, so none of
  them has to pass a navigate callback down. Only the latest click counts when a
  lookup is still running.
- **A frame cannot open a session.** `openShipitLinkHref` ignores this scheme,
  because a script in a presented page can report a click that nobody made. In a
  presented **markdown** file the link works, since ShipIt renders it itself.

## Parsing and the origin contract

The href is agent-authored and becomes both an iframe navigation and data
crossing into a frame, so the parser is a gate, not a formatter:

- **Reject, never repair.** `sanitizePreviewPath` truncates an overlong value
  (`preview-store.ts:296`), which is right for a path a page *reported* about
  itself and wrong for a destination someone authored — a truncated destination
  is a different destination. A pointer that fails any rule is unopenable and
  gets the req 10 toast.
- Exact scheme match; strict length caps; no credentials and no port in the
  preview authority (the authority is a service name — req 8 says a port is
  never part of the address, so one appearing there is a malformed pointer).
- A preview path begins with **exactly one** `/`. Backslashes and tab/CR/LF are
  rejected *before* URL resolution, not after: WHATWG parsing folds `\` into `/`
  and strips tab/CR/LF anywhere in the input, so `/\evil.example/x` resolves to
  a foreign host while passing a naive "starts with one slash" test. This is the
  same trap `sanitizePreviewPath` documents (`preview-store.ts:296`).
- **The service authority is read from the raw href, not `URL.hostname`**, which
  lowercases and canonicalises — that would quietly conflict with "exact
  declared service name" for any service whose compose name has uppercase.
  Matched exactly against the declared list; no prefix or fuzzy matching.
- A Present path is percent-decoded once and compared to the artifact's
  `filePath` with the workspace prefix and leading `./` normalized on both
  sides by `focusByPath`. Registration already derives the ID from the session
  and resolved path (`session-worker.ts:registerPresentEndpoints`), so changing
  between relative and absolute workspace forms still updates one entry.
  Matching only ever selects an **already-presented** entry; a pointer never causes a read of an arbitrary
  path from disk.
- Repeated query keys are **last-wins**, matching `URLSearchParams` iteration, so
  the parse has no case the agent can author that behaves unpredictably. A
  repeated `shipit-render` is a malformed pointer rather than last-wins, since
  it is ShipIt's own parameter and ambiguity there is a bug in the author.
- `hash` is stored **without** its leading `#` and percent-decoded once before
  `getElementById` / heading matching.
- The same validated string is what gets stored and what gets navigated to.
  Validating one and using the other is how these bugs happen.
- `shipit-render` is allowlisted to `link|badge|button` and stripped from the
  navigation URL itself, which is the only thing the page can read. The rest of
  the query survives byte-for-byte: rebuilding it through `URLSearchParams`
  would re-encode it (`%7E` → `~`, space → `+`) and hand the page a different
  string than the agent wrote, so the strip is textual.
- **It is read on either side of the `#`** (`resolveRender`). Authors write
  `#req-7?shipit-render=button` — a URL puts the query first, so read only in
  the canonical position that failed silently twice at once: the requested form
  was lost, *and* the parameter stayed in the fragment, so a Present pointer
  scrolled to a heading that cannot exist and a Preview pointer handed the page
  ShipIt's own knob in `location.hash` — which req 11 forbids in the query and
  means equally in the hash. Being ShipIt's reserved name is the whole
  justification: it is honoured and removed wherever it appears. This is
  extraction, not the repair the parser refuses to do — a fragment's own `?`
  stays untouched, since `#/items?focus=7` is a hash router's URL and belongs to
  the page. The parameter in **both** positions is the same malformed pointer a
  repeat within one query is.
- The fragment is JSON-encoded into the injected scroll script, never
  concatenated into it. That script is the only place a pointer's data enters a
  document ShipIt assembles.

**No pointer data is posted *into* a frame.** Cutting the SDK channel removed
the whole outbound-delivery question with it: nothing is posted into an
opaque-origin artifact frame, and the Preview's `navigate` command goes to the
slot's own origin (above), never `"*"`.

The **inbound** direction changed with req 14 and the claim that it did not has
been corrected here: an artifact's `link_click` carries an href, so this feature
*does* rely on the existing inbound checks — the message must come from the
artifact's own `contentWindow` at `origin === "null"`, the opaque origin a
sandboxed `srcDoc` frame has. Those checks are unmodified, and a test now pins
them, since a receiver that stopped applying them would accept a destination
from any window on the page.

## Branch order in `MarkdownLink`

The ShipIt-scheme branch must run **before** the repo-file branch
(`message-markdown.tsx:187`): `shipit-present:/persist/x.html` has no `://`, so
`parseRepoFileLink` would happily read it as a repo path and open a file preview
(`repo-file-link.ts:38`). Same class of collision as the tracker-URL branch,
which is ordered ahead of repo files for exactly this reason.

All three rendered forms follow the repo-file branch's pattern of carrying **no
real `href`**. A custom-protocol href would put `shipit-present:...` in the
status bar on hover and hand it to the OS protocol handler on middle-click or
"open in new tab". The click handler is the whole behaviour; `role="button"` and
`tabIndex` restore the keyboard affordance.

## Key files

| File | Role |
|---|---|
| `src/client/utils/shipit-link.ts` | Scheme constants + `parseShipitLink` |
| `src/client/utils/open-shipit-link.ts` | The click action: resolve, reveal, record the intent / focus, toast |
| `src/client/hooks/useSessionLinkTarget.ts` | Opens the session that a clicked link names (req 17) |
| `src/client/hooks/usePreviewLinkIntent.ts` | Starts a stopped service and selects its port (req 12) |
| `src/client/utils/reveal-workspace-tab.ts` | Select the tab + flip the mobile panel + close the mobile sidebar |
| `src/client/components/message-markdown.tsx` | The opt-in renderer capability: scheme-enabled components + `urlTransform`, the `MarkdownLink` branch, its three forms |
| `src/client/components/MessageList/MessageList.tsx` | Turns the capability on for assistant messages — and nowhere else |
| `src/client/stores/preview-store.ts` | The navigation intent (session, service, port, slot, path, clickId, startedAt) |
| `src/client/utils/preview-link-navigation.ts` | Navigate / already-there / outside-preview, against the page's reported path |
| `src/client/App.tsx` | Sends `start_service` for an intent whose service is stopped (req 12) |
| `src/client/stores/present-store.ts` | `focusByPath` (closes the gallery), `linkTarget` |
| `src/client/components/PreviewFrame/PreviewFrame.tsx` | Hand the destination to the live slot's injected script (falling back to `src`); open a pointer the previewed page reports (req 16) |
| `src/server/shared/preview-embed/bootstrap.ts` | Injected into a previewed page: reports a click on a `shipit-preview://` link (req 16) |
| `src/server/orchestrator/preview-proxy.ts` | The injected script's `navigate` command: same-document hash change vs. a real navigation (req 13) |
| `src/client/components/PresentPane.tsx` | Scroll a markdown artifact; pass the fragment to the rendered frame; open a pointer the frame reports (req 14) |
| `src/client/components/PresentInlineCard.tsx` | The same, for an inline artifact — scoped to its transcript's session |
| `src/client/components/FileContentView/RenderedFrame.tsx` | Inject the scroll script, and the click interceptor, into an HTML artifact's `srcDoc` |
| `src/client/components/MarkdownSelectionComments/MarkdownBlock.tsx` | Selects the scheme-enabled components for a presented markdown artifact |
| `src/server/shipit-docs/chat-links.md` | Agent-facing reference |

## Non-goals

- Auto-linkifying bare prose. Both schemes are explicit; there is no pattern to
  guess and no false-positive gate to build.
- Making a pointer to a *different path* same-document as well, or detecting
  whether the page is client-routed before rewriting its entry; see "On step 4".
- Addressing a place inside SVG, image or source-view artifacts (req 9).
