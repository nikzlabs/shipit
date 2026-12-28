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
| **The app** | Issues, requirements and decisions as the user sees them; the chats as the user reads them |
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

**The app shows the questions that agents already ask.** When an agent needs the user, it asks with a question card:
the question, its context and the options. ShipIt marks the session as waiting (`awaitingAnswer` in the session list)
and keeps the question in the chat's record. The app collects these questions from all the sessions it follows into
one list. The user picks an option or types, and presses Send. The app sends that to the session as the user's
answer, and the discussion goes on in the chat.

So decisions need no store of their own, and no way for an agent to reach the app.

- **Double sends.** The app's server handles one answer per question at a time, and reads the record and the
  session's queue of waiting messages again before it sends. The answer carries the question's id, as on ShipIt's page (`src/client/utils/question-answers.ts`), so the record
  shows that it arrived. ShipIt itself does not refuse a repeat.
- **An answer in the record is not proof that the agent acted on it.** The agent's turn can still fail to start. The app
  keeps the decision visible until that turn has ended, and shows a failure on it.
- **When the user writes something else,** ShipIt stops waiting, but the question has no answer in the record. The app
  keeps showing it until the user answers or dismisses it. Once the session asks something newer, the old question can
  no longer be answered, as in ShipIt.
- **Limit: a session waits on one question card at a time,** which can hold several questions. While it waits, ShipIt also
  holds back automatic work in that session, except the short turn that tells it about messages from other sessions. A coordinator that must keep working should leave a question to the
  session it came from. If that is too tight in use, decisions need a store of their own.

## 4. Issues and planning data

The data is in the app's own database, on the user's private network (req 4). Agents must read and write it too, and **a
session cannot reach private networks or the tailnet** (`docker/egress-sidecar/init-firewall.sh`). So ShipIt has to
pass the calls on.

| Way | Covers | Cost in ShipIt |
|---|---|---|
| **A. ShipIt passes tool calls on to one registered app** (proposed) | Issues now, any other planning data later, without another change in ShipIt | A relay and one setting |
| **B. The app becomes a third kind of issue tracker, beside GitHub and Linear** | Issues only; keeps `shipit issue` and the Issues panel working | Code in every place that knows the tracker kinds, about a dozen files, and again for each new kind of data |
| **C. The app connects to ShipIt and waits there for calls** | The same as A | The relay of A, plus a lasting connection to manage. ShipIt never has to call a private address |

### The relay (A)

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

The relay is a feature of ShipIt with its own design and pull request.

### What moves with the issues

ShipIt's Issues panel, `shipit issue`, issue links on documents and rules on issue comments work with GitHub and Linear
only. The app takes over what matters:

- It starts the session for an issue, with the issue in the first message.
- It closes the issue when the pull request that finishes it merges. The agent names that pull request on the issue, so an
  intermediate one closes nothing. ShipIt's events can be missed while the app is down, so the app also asks for the state
  of the pull requests it waits for when it starts.
- When the user comments on an issue, it sends the comment to the session that works on it.

Requirements stay as files in each repository in the first version, and the app does not show them. Moving them is a
later decision, because agents read them next to the code.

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

Chats, decisions, previews and issues. Sessions appear under the coordinator that started them, which ShipIt already
records.

| Step | Needs from ShipIt |
|---|---|
| 1. One page that embeds one preview, for the untested points in §5 | Nothing new |
| 2. One chat, read and write | Nothing new |
| 3. Decisions from all sessions under coordinators | Nothing new |
| 4. Issues that the user edits | Nothing new |
| 5. Issues that agents read and write | The relay (§4) |

Each step can be used on its own. The relay can be built beside steps 1–4.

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
- **Requirements in the app (part of reqs 1 and 5), and merging.** The user still opens ShipIt to merge, so req 2 is not fully met.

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
