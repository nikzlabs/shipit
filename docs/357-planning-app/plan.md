---
issue: planning#731
title: Planning app on top of ShipIt — design
description: What the app does, what ShipIt keeps, which parts of ShipIt's API exist today, and what is missing.
---

# Planning app on top of ShipIt — design

Implements [requirements.md](./requirements.md). Nothing is built. Statements about ShipIt's code were read in
the source on 2026-12-28 and not run, unless a line says otherwise.

**Goal and measure.** The user does their daily work in the app, on data that is the same everywhere (reqs 2, 5).
The measure is how often they still open ShipIt, and for what. A feature moves into the app when the user has
repeatedly had to open ShipIt for it, not before.

## 1. Who does what

| | Owns |
|---|---|
| **The app** | Issues, decisions and other planning data; the chats as the user reads them |
| **ShipIt** | Sessions, code, containers, previews, pull requests, merging |
| **The harness** | All judgment. A coordinator is an ordinary ShipIt session whose instructions make it one (req 9) |

The app calls no model. It shows data, and sends what the user typed or picked.

The app shows a chat from ShipIt's own record of it and leaves out tool calls and messages from other sessions
(req 8), except a question to the user. The record marks both kinds. One gap: the turn that ShipIt starts to tell an
agent about waiting messages does not carry the mark, so some of these may still show at first.

## 2. The app talking to ShipIt

| Need | Today |
|---|---|
| List sessions, with their state | `GET /api/sessions/all` |
| Be told when something changes | `GET /api/events`, a stream of session, attention and pull request changes |
| Start a session | `POST /api/sessions/headless`; under a coordinator `POST /api/sessions/:id/spawn`, because only a session that another one started can report to it |
| Read a chat | `GET /api/sessions/:id/history` |
| Send the user's message; wakes a sleeping session | `POST /api/sessions/:id/agent/dispatch` |
| Answer a question | The session's WebSocket, `/ws/sessions/:id`. A plain message would also count as the reply (`docs/322-question-holds-automatic-turns req 3`), but can take the session out of plan mode. The app sends the mode with the answer, as ShipIt's page does |
| Read a pull request, merge it | `GET` and `POST` routes under `/api/sessions/:id/pr/` |
| Know if a preview runs | `GET /api/sessions/:id/preview-status` and `/services` |

So a prototype may need no change in ShipIt. These routes serve ShipIt's own page, though, and can change in any
release. After the prototype, what it really used becomes the official API (req 6), with these additions:

1. The preview's address, ready to embed, and a way to start a sleeping session's preview.
2. Sending a message or an answer over HTTP, where a repeat with the same id is ignored and the reply says what became of it: started, waiting, or refused.
3. A key per app that allows only these operations. Today ShipIt has no sign-in: whatever can reach it can do
   everything. On a private network that is the user's present position; it must not go further than that.

**The app's server makes the calls, not its page.** ShipIt refuses browser calls from other addresses
(`api-origin-guard.ts`). `SHIPIT_ALLOWED_ORIGINS` can admit one, which would give every script on the app's page
full control of ShipIt.

**The app runs outside ShipIt's sessions.** ShipIt refuses API calls from session and Compose containers
(`api-container-guard.ts`). A development copy of the app in a ShipIt preview therefore works on recorded data;
only a deployed copy reaches the real ShipIt.

**The app refuses requests from other sites, as ShipIt does.** The user's browser can reach the app, and so can every
page in that browser, embedded previews included. Without this rule such a page could use the app to control ShipIt.

## 3. Decisions

### What the two reference apps show

The user made two planning apps for earlier projects: an older one that keeps its items as files in the repository, and a
newer one that shows items from Linear. Both were read and run on 2026-12-28. They agree on this:

- **A decision is a record of its own, not a question in a chat.** It holds the facts, options with what each costs, a
  recommendation where a choice is asked, and links to the work it holds up. The older one tells agents not to ask with
  a question card.
- **Many are open at once, and the user answers several in one go,** later, with a last look before sending.
- **A decision does not have to stop the work.** For a choice that is easy to change, the agent builds its
  recommendation, says so on the decision, and goes on. A different answer later becomes new work. Choices that are
  hard to undo wait for the user, in different ways in the two apps.
- **What waits for the user comes first on the screen.** Beside it stands the whole project: what is being built, what
  comes after what, and what is done.
- **Unsent answers are kept.** The newer one also holds an answer back when the question has changed since, and has a
  way to put a decision off.
- **Free text matters as much as the options.**
- **Every decision has a link** that agents put in the chat, and that opens exactly there.

ShipIt's question cards cannot do this: a session waits on one card at a time and holds back its automatic work meanwhile.

### How it works here

An agent adds a decision with one of the app's tools (§4). The app accepts it only from a coordinator or a session under
one (req 14). The user starts coordinators in the app or marks a session as one, and the app keeps that list; ShipIt's
session list says which sessions were started under them. It refuses one that asks for a choice without a recommendation.

1. **The user answers a version.** When the question or its options change before Send, the app holds the answer back
   until the user has looked again. The message to the agent marks the user's own words apart from the quoted text of the question.
2. **Send stores the answers first,** in the app's database. Only the user's page can write an answer, an approval or
   "Build it". An agent's tools cannot.
3. **Then the app sends one message to each session that asked,** as the user's message, with the session's permission
   mode. The discussion goes on there.
4. **The agent takes the answer before it acts on it.** Only one turn can take a version of an answer, so a message that
   arrives twice leads to work once. When it is done, the agent marks the decision as handled. An answer that nobody took,
   or that was taken and not finished when the session stopped working, is shown under "Needs repair" with a button to send it again. The new message says that work may have begun, so the agent looks at what exists first.
5. **When the session is archived,** ShipIt accepts no message for it. The app says so and lets the user choose: bring the
   session back, or give the answer to another one. It never redirects an answer by itself.

A question card that an agent still uses is shown and answered in its chat, over the session's WebSocket (§2). Any message
from the user ends the wait of such a card, so when one is open in that session, the app shows it before it sends an answer to
something else.

**Answering a question is not the word to build.** The two are separate acts in the app, as in the older reference app.

### What becomes simpler than in the reference apps

The newer app only reads Linear, so agents follow a long set of written rules: marks at the start of comments, comments
that claim an item, and copying the user's answers. With its own database the app does these itself. Taking an item is one
step that only one session can win. The rules that remain are short and come with the tools, so a new repository needs only
a few lines that say to use them (req 5).

What the newer app's design says against an own database holds here too: it needs its own backups. The app
writes a daily copy that can be read without the app. Where that copy is kept is decided when the app is set up.

## 4. The planning data, and how agents reach it

Decisions, issues and requirements are kinds of the same record: a title, a text, a state, links to other records, a history, and the
sessions that work on it. Another kind can be added without a new store.

The data is in the app's own database, on the user's private network (req 4). Agents must read and write it too, and **a
session cannot reach private networks or the tailnet** (`docker/egress-sidecar/init-firewall.sh`). So ShipIt has to
pass the calls on.

Proposed: **a relay.** ShipIt passes tool calls on to one registered app. It covers every kind of planning data with one
change in ShipIt. The alternative, making the app a third issue tracker beside GitHub and Linear, would keep `shipit issue`
and the Issues panel working, but covers issues only, and each further kind of data needs new code in ShipIt again.

### The relay

The app offers its tools as an MCP server, the common way to give tools to an agent. ShipIt gives every session a small
stand-in for it. A call goes from the stand-in to ShipIt, and ShipIt calls the app. Two parts exist to build on: the
stand-in that ShipIt uses for tools on a project's own services (`mcp-service-proxy.ts`), and the voice webhook, where
ShipIt already calls an address that the user has set (`voice-note-router.ts`). Whether ShipIt's container reaches an app
on the tailnet is not tested.

What each boundary must stop:

- **A session must reach this one app and nothing else on the private network.** The user sets the address in ShipIt's
  settings. A repository or an agent cannot, and ShipIt follows no redirect from the app.
- **A session must not pose as another.** ShipIt adds the session's id and repository to each call itself, with a key
  that the session never sees.
- **An agent must not control ShipIt through the app.** The app can do everything in ShipIt (§2). Its tools for agents
  read and write planning data only. Sending as the user, answering, starting sessions and merging happen only from the
  user's own page. Text from an agent is shown as text and never run.
- **Not stopped: a session that was led astray can read and change the planning data of every project.** The first version
  accepts this. Because ShipIt names the session and repository on each call, the app can limit it later. The app keeps the history of each item, so a change can be seen and undone.

The relay is a feature of ShipIt with its own design and pull request. While it is being built, the app's tools can be tried
in the app's own repository: ShipIt already gives a project's sessions the tools of one of its own services (`mcp` in
`shipit.yaml`).

### What moves with the issues

ShipIt's Issues panel, `shipit issue`, issue links on documents and rules on issue comments work with GitHub and Linear
only. The app takes over what matters:

- It starts the session for an issue, with the issue in the first message.
- It closes the issue when the pull request that finishes it merges. The agent names that pull request on the issue, so an
  intermediate one closes nothing. ShipIt's events can be missed while the app is down, so the app also asks for the state
  of the pull requests it waits for when it starts.
- When the user comments on a record, it sends the comment to the session that works on it.

### Requirements

Requirements are records in the app from the first version (req 15). A requirement holds its text, the user's approval and links
to the work that serves it. Only the user's page can approve one, and a change of the text needs a new approval. The
evidence of how far each is met comes later.

## 5. Previews

ShipIt starts the services, routes to them, reloads on edits and shows its "connecting" page. The app embeds the
address `{sessionId}--{port}.<ShipIt host>`, as ShipIt's own page does (req 7). ShipIt refuses to be embedded itself
but exempts preview addresses (`frame-guard.ts`). For the same reason the app cannot embed ShipIt's own panels, such
as the diff.

Left out at first: phone-size frames, switching between services, and pages that send a message to the chat. Such a page
is written by an agent and can send without a click, so ShipIt marks its messages as not the user's own. The app must
keep that mark before it passes them on; until then those buttons do nothing.

A sleeping session has no preview (`preview-status` answers `known: false`), and loading the address does not wake it.
Opening the session's WebSocket does, so the app opens it for the session that the user looks at, as ShipIt's page does.
That starts the services marked to start by themselves; one marked manual needs a start command on the same WebSocket.

The address needs a host name that also covers names in front of it; a bare IP address does not work. On a Tailscale
name (`.ts.net`) ShipIt's page switches to another host over http (`preview-host.ts`). The app must do the same until the
API returns the address.

Not tested, and the first thing to try:

- Embedding a preview in a page on another address.
- The same when ShipIt is behind a sign-in such as Cloudflare Access. Browsers may block that sign-in's cookie inside another site's frame.
- An https app can embed only an https preview.

## 6. First version

Chats, decisions, previews, issues and requirements. Sessions appear under the coordinator that started them, which ShipIt already
records.

| Step | Needs from ShipIt |
|---|---|
| 1. One page that embeds one preview, for the untested points in §5 | Nothing new |
| 2. One chat, read and write | Nothing new |
| 3. Decisions, issues and requirements: agents add them, the user answers and edits | The relay (§4), for every repository except the app's own |
| 4. The project at a glance: what waits for the user, what is being built and by which session, what comes after what, what is done | Nothing new |

The relay is needed for step 3, so it is built beside steps 1 and 2. The first real use is one new project. Existing issues in
GitHub and Linear stay where they are.

**When agents may build (req 16)** is a setting of each coordinator, and it holds for the sessions under it:

| Setting | An agent may take an item |
|---|---|
| **After "Build it"** (proposed as the default) | When the user has switched on "Build it" for it |
| **At once** | When the user asked for it. An agent's own proposal needs a yes first |

Each item belongs to one coordinator. Only sessions under it can take the item, and its setting applies. The app checks this
when a session takes an item, so it does not depend on an agent remembering the rule. Only the user can change the setting or
move an item to another coordinator. A change holds for items that nobody has taken yet.

Proposed, taken from the older reference app and not confirmed for this one: under both settings, fixes and follow-ups of an
item that was allowed start by themselves, and what the user tells a session to do in its chat needs no item and no switch.

**Limit:** whether an item is the user's request, an agent's proposal, a fix or a follow-up is what the agent says. The app shows it
beside the item, and the user can correct it. This guards against mistakes, not against an agent that states it wrongly.

**Passing on what the user said (reqs 12, 13)** uses what sessions have today, driven by their instructions: a separate
chat reports to its coordinator what reaches beyond its own work (`shipit session report`), and the coordinator messages
the sessions it started (`shipit session message`). The app shows neither. How reliably agents do this is the main thing
to learn from the first version.

Not in the first version:

- **Passing on between coordinators, and moving a session under a coordinator (parts of reqs 11 and 12).** ShipIt has no
  way for one session to message another that it did not start, except through a card that the user clicks.
- **Coordinators across repositories (req 10).** ShipIt lets a session start and message its own child sessions only in
  its own repository. Showing other sessions under a coordinator in the app would change what the user sees, not what
  the coordinator can reach.
- **Merging.** The user still opens ShipIt to merge, so req 2 is not fully met.

## 7. Where the code lives

In a repository of its own. A change to both the API and the app is then two pull requests. This folder holds the design
until that repository exists. After that, the app's design moves there, and what ShipIt offers (§2, the relay) stays here.

## 8. Where this conflicts with existing decisions

| Existing | This design |
|---|---|
| `docs/280-fleet-coordination req 13`: the coordinator is built into ShipIt and needs no external assistant | The coordinator still runs in ShipIt, but its interface is outside |
| `docs/280-fleet-coordination req 37`: coordinators and sessions are nested in ShipIt's sidebar | The app has its own list |
| Receipt of 2026-08-23 in the same folder: only the coordinator uses the control API, and interfaces talk to the coordinator | The app uses ShipIt's API directly, also for chats the user opens without the coordinator |
| `CLAUDE.md` product principle §1: ShipIt is the surface and the user does not leave it | The user works in the app. The aim of §1, one place for all the work, holds only if the app covers what the user needs daily |

These stay unsettled while both designs are explored. The API in §2 is useful to both.
