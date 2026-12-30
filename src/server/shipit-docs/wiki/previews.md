# Previews

The preview is the user's own app, running, beside the conversation that is
building it. Most "why can't I see it" questions are one of the states at the
bottom of this page, and almost all of them are yours to fix rather than theirs.

When a step here is something **you** can do, do it — write the compose file,
start the service, read the log. When it is a control in the pane, name the
control and stop.

## What a preview actually is

Not a sandbox and not a screenshot service. Each session runs **its own instance
of the whole stack**: the project's Compose services as real Docker containers,
next to the session's agent container, started for that session alone. Six
sessions on one repository means six dev servers and six databases, which is
what makes six parallel agents safe.

Three consequences worth stating when they come up:

- **The pane shows one service at a time.** A stack can declare many; the
  toolbar's first control picks which one is on screen. One service's *page*
  can still hold another service inline — a style guide with a live component in
  it — by naming that service in an iframe; build it for them with
  `/shipit-docs/chat-links.md` → "Embedding a service instead of linking to it",
  and a service a page embeds is started when the reader scrolls to it.
- **Each preview is served at an origin of its own** — `{session}--{port}` as a
  subdomain of the host ShipIt is reached on — so the app sits at the root of
  that origin and absolute paths like `/assets/app.js` resolve normally. This is
  also why a raw-IP host has no preview at all; see the blank-preview list.
  (Reaching ShipIt over a Tailscale MagicDNS name is the one exception: previews
  are then routed through a separate host the server advertises.)
- **It is a development instance, not a deployment.** There is no separate login
  on a preview origin — whoever can reach this ShipIt's host can reach it — so
  "is it safe to share this URL" is a question about how the installation is
  exposed ([installing-and-updating.md](installing-and-updating.md)), and "put
  this in front of real users" is a question about deploys
  (`/shipit-docs/deployment.md`).

Switching to another tab does not reload the preview — its document stays
mounted behind the other tabs, so coming back is instant rather than a fresh
load.

Whether a source edit **hot-reloads** is the app's business, not ShipIt's.
ShipIt rewrites the dev server's hot-reload WebSocket URL so it survives the
proxy, but it supplies no watcher of its own: reloading needs a service that
mounts the source and runs a dev server that watches it. The dev server
watches the workspace from **another container**, and the framework's default
watcher handles that: the two containers share one volume, so the watcher hears
the agent's edits. A project needs no polling setting (`server.watch.usePolling` for
Vite, `WATCHPACK_POLLING` for Next.js) — one that has it burns CPU for nothing
and can drop it. `/shipit-docs/compose.md` has the detail and the two cases
where polling is still the answer.

## An app that is already hosted

The pane can also show an app that runs somewhere else: a planning board, an
admin tool. The project lists its address in `shipit.yaml`, ShipIt starts nothing,
and every session shows the same app with the same data. It sits in the same menu
as the services, marked with a globe. The app can send messages to you, as a
service's page can, once it includes ShipIt's small script. **Trust this
repository** covers it; there is no other prompt.

When the user asks for one, add it yourself: `/shipit-docs/shipit-yaml.md` →
`hosted-previews`, and `/shipit-docs/agent-interface-sdk.md` → Hosted previews for
what the app needs. Chat links and page embeds (`shipit-preview://`) reach only
Compose services, not a hosted app.

Much of the rest of this page describes services. For a hosted app these differ:

- It needs no preview subdomain, so it works when ShipIt is open on a raw IP.
- There is no address bar, and Back is off. Refresh and Home load the listed address
  again, and so does a page reload: ShipIt does not know the app's current route.
- It never gets the camera, microphone or screen capture, whatever the switches say.
- Its errors do not reach the Errors panel or Auto-fix.

## Which sessions have a preview at all

The **Preview** tab is in the right-hand panel of an ordinary repository-backed
session. It is **absent**, not empty, in three cases, and saying so is better
than sending the user looking:

| Where | What is there instead |
|---|---|
| An Ops session | A **Host** tab. Ops sessions have no Preview tab |
| A sandbox session | No Preview tab; the panel opens on Files |
| A ShipIt running in local mode | No Preview tab and no Terminal tab |

On a phone there is no side-by-side: the panel is the **Workspace** tab in the
bottom bar, and it swaps with Chat rather than sitting next to it.

## What the project has to declare — and that part is yours

A session has services because the repository declares them, in two files:

- **`docker-compose.yml`** (any path) — the services themselves.
- **`shipit.yaml`** — a `compose:` key naming that file.

**ShipIt does not go looking for a compose file.** A `docker-compose.yml` that
`shipit.yaml` does not name is never read, and the project contributes no
services at all — nor declared-secret rows in Project Settings → Secrets for
its `x-shipit-secrets`. So "there's a docker-compose.yml, why is there no
preview" has a real answer, and adding the `compose:` key is your job, not
something to explain. (A project can also get services from a **plugin** it uses, with no
`compose:` key of its own — see `/shipit-docs/plugins.md`. `shipit service list`
shows everything either way.)

When a project declares nothing, the pane shows an invitation — *"Your app can
run here"*, with an **Ask the agent to set it up** button that sends you a
message. Do not wait for that button. If the user asks for a preview, write the
two files; `/shipit-docs/compose.md` is the full reference. The two mistakes
that most often stop a first preview working are a server bound to `127.0.0.1`
instead of `0.0.0.0`, which the proxy cannot reach, and a dependency install
duplicated into a service's `command` when it already lives in `agent.install`
(Python is the documented exception — its preview service owns its own install).

### `auto` and `manual`, in the user's terms

Every service is one or the other, and the drawer badges it:

| Mode | Badge | Behaviour |
|---|---|---|
| `auto` | **Preview** | Started by ShipIt when the session starts. The default for a service that declares `ports` |
| `manual` | **Manual** | Not started by ShipIt; brought up on demand. The default for a service with no `ports` |

The badge says who starts it, not what can be previewed: a `manual` service that
is running and has a port can be shown in the pane like any other. And a
`manual` service still comes up on its own if an `auto` service names it under
`depends_on` — Compose starts a service's dependencies with it.

An `auto` service also **waits for `agent.install` to finish** before its first
start, unless it opts out. So a service that has not come up yet while
dependencies are still installing is behaving correctly, not stalling — and if
the install *fails*, the service is marked crashed with the real cause,
`agent.install failed — dependent service not started`, rather than a misleading
downstream symptom.

A service is `manual` because it is not needed on every boot — a database, a
cache, a queue worker, an emulator — **not** because starting it is a decision
for the user. When the work needs one, start it yourself:

```bash
shipit service list
shipit service start db
shipit service logs db --lines 200
```

Never answer "click Start in the Services drawer". A first start may pull a
large image and take minutes; a `start` that times out is still running, so
re-check with `list` rather than starting again. During the build the
service's log ends with the build output so far. What is above the last
`Start requested` line is from an earlier container.

## The controls in the pane

Each of these appears under a condition. The condition is part of the answer.

| Control | When it is there | Does |
|---|---|---|
| Service picker (dot + name) | When there is another target to choose: a second running service, or a hosted app (globe); otherwise a plain status dot and label | Chooses which service or hosted app the pane shows. While a hosted app is on screen and no service runs, **Services** goes back to their state or error. Stopped services are started from the drawer, not here |
| Device selector | While the preview is running | Phone and tablet viewports — see below |
| Rotate | Only while a device viewport is chosen | Portrait ↔ landscape; on a freeform size it swaps width and height |
| Home | While the preview is running | Back to the app's root |
| Address bar | Once the page has reported its location | The path and query the preview is on — never the generated host, which says nothing. Clicking it copies the full absolute URL |
| Back | Always; disabled when the page has nowhere to go back to | Steps the preview's own history, never ShipIt's |
| Refresh | Always | Reloads the preview |
| Open in a new tab | Always, except in a very narrow pane that shows the cookie warning sign, which then holds this link; disabled until there is a URL | The page the preview is currently on, in a browser tab — not the app's root |
| Maximize / Restore | Always | The pane covers the whole browser window, toolbar included, and the same control puts it back. Escape also restores it, but only while the keyboard focus is outside the previewed page. The page does not reload either way |
| Errors, with a count | Only when the page has *reported* errors to ShipIt — see "Errors" for why that is narrower than it sounds | Opens the error panel |
| Auto-fix switch | Always | See "Errors", below |

The pane also remembers where it was. The path the user was last on is restored
when the frame is rebuilt — after a reload, after switching sessions and back —
so they do not land back on the app's front page each time.

You can also send the user straight to a place in their app with a
`shipit-preview://` link — ShipIt opens the Preview on that path and **starts
the service first if it is stopped**. It works from chat, from inside an
artifact you presented, and as an `<a href>` in a page the project's own
service shows in the Preview — so one service's page can link to another
service. `/shipit-docs/chat-links.md` has the form.

## Live video, audio and data channels (WebRTC)

A preview can carry them, also to a browser on another computer, when the
project's media server is a Compose service with the mark
`x-shipit-webrtc: true`. Adding the mark is yours; `/shipit-docs/compose.md` →
"`x-shipit-webrtc`" has it, with the one setting LiveKit needs. ShipIt then runs
a relay for the browser's media, on one extra port of the machine.

Whether it reaches the user depends on how they open ShipIt:

| ShipIt opened through | Live video and data channels |
|---|---|
| `localhost` | Yes |
| Tailscale | Yes. Sending camera or microphone needs https, which a server gets with `tailnet-https.sh` ([installing-and-updating.md](installing-and-updating.md)) |
| Cloudflare, on a device that is also on the installation's tailnet | Yes, over the tailnet |
| Cloudflare only | **No.** A tunnel carries web traffic only |
| An SSH tunnel | Only when it also forwards the relay's port, 4125 unless the installation changed it |

It also needs a machine that can run ShipIt's firewall (rootless Docker cannot).
Tested so far: LiveKit with Chrome on the machine that runs ShipIt, and LiveKit
video on another device of the installation's tailnet, with ShipIt opened over
plain http. Data channels there, a Tailscale setup with an own https domain, the
Cloudflare and SSH rows, sending camera or microphone, Safari, and a Mac or
Windows host follow from the design; say so when the user asks.

A project without the mark gets no relay and no extra port. When there is no
picture, read the media service's log first: `[shipit] Live video …` says whether
the relay runs.

## Phone and tablet viewports — the user's control

This one is theirs. The device selector is in the preview toolbar, and offers:

- **Responsive** — the default; the app fills the pane.
- **Six presets** — four phones and two tablets, each listed with its size.
- **Freeform** — a typed width × height, from 100 to 2560 px, or dragging the
  edges and corner of the surface. Dragging a preset's edge turns it into a
  freeform size.

A viewport larger than the pane is scaled to fit, and the toolbar shows the
dimensions with that percentage beside them. The choice is remembered per
session, in that browser.

Your own equivalent is not this control: to check a layout at a phone width
yourself, resize your browser (`browser_resize`) and take a snapshot. Do that
after any responsive change rather than asking the user to go and look.

## VR, camera, microphone and other browser features

A preview is a frame inside ShipIt, and a browser gives a frame less than a tab.
What an app can use in the pane:

| Feature | In the pane |
|---|---|
| VR and AR (WebXR), fullscreen, sound that starts by itself, copying to the clipboard | Always |
| Camera, microphone, screen capture | After the user agrees, once per repository and separately for each |
| Anything else a browser withholds from frames — reading the clipboard, geolocation, USB, Bluetooth | Never. **Open in a new tab** is the way |

"Always" means as much as in a tab: the browser's own rules still apply, such as
no sound before the user has clicked somewhere.

When an app tries to use one of the middle three without consent, a bar above the
page names what it wants and the repository, with **Allow** and **Not now**.
It asks for one at a time, so an app that wants the camera and the microphone asks
twice. Allow reloads the preview, on the path it was on, and the user then repeats
what they did in the app. Not now is quiet about that one until the page loads again. The app
itself usually sees `NotAllowedError`.

The switches are in **Project Settings → Preview**, where the user also takes a
permission away; that ends a recording that is running and reloads the
repository's previews, a hidden one when the user returns to it. Only the user can agree. Read the state with `shipit settings get
project.previewCamera` (`project.previewMicrophone`,
`project.previewScreenCapture`), and propose one with `shipit settings propose`
when an app needs it.

**"The switch is on and it still fails"** — look at the address ShipIt is open on.
Browsers offer the camera, microphone, screen capture, VR and the clipboard only
over **https** or on **localhost**. On plain http, which the usual Tailscale
address is, `navigator.mediaDevices` and `navigator.xr` do not exist, no bar
appears, and a new tab does not help either. A server can get an https address
over Tailscale ([installing-and-updating.md](installing-and-updating.md)). On https, the browser's own
permission for ShipIt's address is the next thing to check. The bar also does not appear for speech
recognition or for a service embedded in another service's page; the switch works
there, and an embed also needs `allow="camera"` on its own `<iframe>`.

**"Signing in to my app fails in the preview, but works in a new tab"** — look
whether the preview toolbar shows a **warning sign**, "Cookies do not work in this pane".
It appears when ShipIt is open at a plain http Tailscale name (`http://….ts.net`) and the
service's preview comes from `sslip.io`, the usual pair on a server with Tailscale. Those
are two sites, so the browser keeps **no cookies** for the pane, and changing the app does
not help. A click on the sign links the two ways out: the preview in its own tab, or
ShipIt itself at its `sslip.io` address, where the pane keeps cookies (the user may have
to select the service again there).
The https address for a server ends it as well
([installing-and-updating.md](installing-and-updating.md)).

## The Services drawer

Along the bottom of the Preview tab, when the project declares at least one
service. It opens itself whenever **no preview is running** — that is the moment
it is worth seeing. Collapsing it by hand holds until a preview comes up; if the
preview later stops, it opens again. The header reads "N of M running", and the
drawer can be dragged taller.

What is on it, and when:

- **Start** on a service that is stopped or crashed; **Stop** on one that is
  running or starting; **Restart** on one that is running. A stopped service stays
  stopped when the Compose file changes, until someone starts it or a service that
  depends on it starts.
- **Logs** — a live log view. With one service the log is in the card itself;
  with several, the terminal icon on a row drills into that service, which
  replaces the header's bulk controls until you come back out.
- **Send to Agent** — sends you the tail of that service's log as a message.
- **Open in a new tab** — on a running service that has a port.
- **Start all / Stop all / Restart all** — only with more than one service, and
  each on its own condition: Restart all needs something running, Stop all
  something running or starting, and **Start all only when nothing is running at
  all** — so a half-started stack offers Stop all rather than Start all, and the
  remaining service is started from its own row.
- A crashed service shows its error in place with **Ask the agent to fix →**,
  which also comes to you as a message. One that its `restart:` policy keeps starting
  again is not *Crashed*: its row shows the last exit code and the number of restarts.
- In the multi-service list, a container killed for running out of memory is
  badged **OOM**, and clicking a running service's name puts it in the pane.
  The single-service card has neither: it shows the error text instead.

Clicking a running service's `:port` puts it in the preview pane, in both views.

Everything in that list you can also do, and usually should:
`shipit service list`, `start`, `stop`, `restart`, `logs`. For what this project
declares and whether it is up right now, run `shipit service list` — it is never
written down anywhere, because it changes.

## Errors

The Errors button in the toolbar, with its count, collects errors the previewed
page **reports to ShipIt itself**, over a `postMessage` channel. Know the limit
before you lean on it: ShipIt injects only its hot-reload and navigation
scripts — it installs no error handler and intercepts no console — so a page
that does not opt into that channel produces nothing here. **An empty Errors
panel is not evidence that the app is healthy.** To find out for yourself, open
the service's URL in your own browser and read its console
(`browser_console_messages`), and read `shipit service logs <name>`.

What the panel does offer is a route into the conversation: **Send to Agent**
for all of the collected errors, and **Fix** on a single one. Both arrive as a
message to you.

**Auto-fix** is the switch beside it, **off** until the user turns it on. While
it is on, newly reported errors are sent to you without the user asking — but
not unconditionally: errors that arrive while you are already working are
skipped rather than queued, and there is a short cooldown between sends. While
a question or plan card of yours waits, a send is held until the user replies. It
compares the whole collected set against the previous send, and after three
rounds that come back the same it turns itself off. So "it stopped trying" has
more than one cause; check whether the switch is still on before assuming the
three-round limit, and either way the next step is a real diagnosis rather than
a fourth identical round.

Three other failures surface in their own place, not in that panel:

- **The stack would not come up** — a Docker Compose error fills the pane, with
  the raw message, a hint for the common causes (a port already in use, no disk
  space, a network-pool exhaustion, an image that could not be pulled), and a
  **Send to agent** button.
- **A service crashed** — its row in the drawer says *Crashed* and carries the
  stderr.
- **Missing secrets** — a warning row above the preview when the compose file
  declares a required secret with no value, with a **Configure** button that
  opens Project Settings → Secrets for that repository. Only the user can enter
  the values. (Project Settings is also on the repository's overflow menu in the
  sidebar.) A session with no repository has nowhere to store them, so the row
  says so and has no button. See `/shipit-docs/secrets.md` for declaring them.

## "Why is the preview blank?"

Work down this list in order. The first eight are states ShipIt is reporting
about itself and each says so in the pane; only the last two are the app.

1. **There is no Preview tab.** An Ops session, a sandbox session, or local
   mode. Nothing is broken — see the table above.
2. **The repository is not trusted yet.** A fresh remote is untrusted until the
   user accepts it once: ShipIt clones it and lets them read everything, but
   runs none of its declared commands, so install and `auto` services do not
   start. The preview shows the consent card with **Trust this repository**.
   Messages to you are blocked too, so the same consent also appears above the
   composer. It is one-time and per-repository; only the user can give it.
3. **The session is still starting.** The pane lists the startup steps —
   fetching changes, installing dependencies, starting the dev server — with
   timings and live log lines. Read them before calling anything broken.
4. **The project declares no services and no hosted app.** The *"Your app can run here"* invite.
   Write the compose file and name it in `shipit.yaml`'s `compose:` key.
5. **The stack failed to come up.** The Docker Compose error card, above.
6. **The service the pane is parked on is not running.** The preview remembers
   its service by name and waits for it rather than jumping to something else,
   so this survives a restart. Start it: `shipit service start <name>`.
7. **The host cannot carry preview subdomains.** Previews need a hostname with
   wildcard DNS, and a raw IP address cannot have one — you cannot make
   `{session}--3000.192.168.1.5` resolve. When ShipIt itself is open on an IP
   literal, the client refuses to build a preview URL at all and says so in the
   pane — naming a host that would work, where it can suggest one. `localhost`
   and loopback addresses are fine, and so is Tailscale, where ShipIt routes
   previews through a host it advertises for the purpose. The fix is the address
   ShipIt itself is opened on — a domain with a `*` record, or a tailnet name —
   and nothing in the project changes it.
   [installing-and-updating.md](installing-and-updating.md) covers the access
   options.
8. **A reverse proxy in front of ShipIt is asking the preview origin to
   authenticate.** The pane says so and offers **Open in new tab**, which is
   where that proxy's login can happen; once per session.
9. **The dev server is not listening yet.** The frame shows ShipIt's own
   connecting page, which retries by itself and loads the app the moment it
   answers. After about thirty seconds it adds the last connection error. If it
   never clears, the usual cause is a server bound to `127.0.0.1` instead of
   `0.0.0.0`, so the proxy cannot reach it.
10. **The app is serving a blank page.** Now it is ordinary debugging — and it
    is yours. Read `shipit service logs <name>`, then open the service's own
    container URL from `shipit service list` in your browser and read its
    console. Do not use the `{session}--{port}` origin for that: it is the
    user's pane, and it does not resolve from inside your container. The Errors
    panel is worth a glance but proves nothing when empty — see "Errors".

A **hosted app** (globe in the menu) has its own two causes. *"refused to connect"*
means the app does not allow ShipIt to frame it; *"can't be shown here"* means its
address is `http` while ShipIt is open over `https`.

## When nobody is watching

A preview does not stop just because the session went idle — ShipIt keeps idle
previews running while it is inside its memory budget, and when it must reclaim,
a session gives up its agent container first and its preview only if that was
not enough. **Keep preview running**, on the session's overflow menu, is the
stronger promise: that session is exempt from reclaim. Both are covered in
[sessions.md](sessions.md), along with what else idle reclaim takes.

One thing that never survives: a server started by hand in the terminal. It is
not a Compose service, so nothing restarts it and nothing keeps it. Long-running
processes belong in `docker-compose.yml`; one-time setup belongs in
`agent.install`.

## Who does what

| The user does | You do |
|---|---|
| Picks the device viewport, and rotates or resizes it | Check your own layouts with `browser_resize` and a snapshot |
| Trusts the repository, once | Say plainly that it is blocking install and the preview |
| Enters secret values in Project Settings → Secrets | Declare which ones the services need |
| Turns Auto-fix on, or off | Fix the errors |
| Chooses which service is on screen | Write the compose file, start the services, read the logs |
