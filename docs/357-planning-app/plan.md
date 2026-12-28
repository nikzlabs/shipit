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
| Start a session | `POST /api/sessions/headless` |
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
  holds back automatic work in that session. A coordinator that must keep working should leave a question to the
  session it came from. If that is too tight in use, decisions need a store of their own.

## 4. Issues, requirements and other planning data

Agents must read and write this data too, which limits where it can be. **A session cannot reach private networks or
the tailnet** (`docker/egress-sidecar/init-firewall.sh`), so an app that is only on the user's Tailscale network is out
of its reach.

| Store | Agents reach it | Cost |
|---|---|---|
| **A. A tracker, Linear or GitHub** (proposed) | Today, with `shipit issue` | Each repository must name the same tracker in `shipit.yaml`, once. The app needs its own access to the tracker. Data must fit the form of an issue |
| **B. The app's database, app on the public internet** | Today, with the app added to ShipIt once as an MCP server (a set of tools for the agent) | An app that controls ShipIt is exposed to the internet, behind its own sign-in |
| **C. The app's database, app on the private network** | Not today | ShipIt must pass the calls on: new code, and an opening in the wall between sessions and the private network |

A is proposed because it is consistent across sessions (req 5) with nothing new in ShipIt and nothing exposed. It
also keeps what ShipIt does with issues: sessions started from an issue, and issues closed on merge. The app still
keeps small data of its own, such as dismissed questions.

Requirements stay as files in each repository at first, and the app does not show them. Moving them is a later
decision, because agents read them next to the code.

## 5. Previews

ShipIt starts the services, routes to them, reloads on edits and shows its "connecting" page. The app embeds the
address `{sessionId}--{port}.<ShipIt host>`, as ShipIt's own page does (req 7). ShipIt refuses to be embedded itself
but exempts preview addresses (`frame-guard.ts`). For the same reason the app cannot embed ShipIt's own panels, such
as the diff.

Left out at first: phone-size frames, and switching between services. A page that sends a message to the chat hands it
to whatever embeds it, so the app must pass it on; until then those buttons do nothing.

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

Proposed: the chats, the list of decisions, and the preview beside the chat. Sessions
appear under the coordinator that started them, which ShipIt already records.

A coordinator across several repositories is not covered by that: ShipIt lets a session start and message its own child
sessions only in its own repository. Grouping other sessions in the app would change what the user sees, not what the
coordinator can reach. That part of the API has to be designed after the prototype.

This covers reqs 3 and 7–9, and req 6 within one repository. It does **not** yet cover issues and planning
(reqs 1, 4, 5) or merging, so req 2 is not met either: the user still opens the tracker and ShipIt for those. The measure
above says which comes next.

Order: (1) one page that embeds one preview, for the untested points in §5; (2) one chat, read and write;
(3) decisions.

## 7. Where the code lives

| Option | For | Against |
|---|---|---|
| **A repository of its own** (proposed) | Independent (req 3); its own rules and releases; can be private | A change to the API and to the app is two pull requests |
| The Linear wrapper's repository | Starts with code that already does part of this | Not seen from here. It may be tied to the project it was made for |
| A folder in the ShipIt repository | One pull request changes both sides; easy to try | Public code; ShipIt's checks and releases apply to the app |

## 8. Where this conflicts with existing decisions

| Existing | This design |
|---|---|
| `docs/280-fleet-coordination req 13`: the coordinator is built into ShipIt and needs no external assistant | The coordinator still runs in ShipIt, but its interface is outside |
| `docs/280-fleet-coordination req 37`: coordinators and sessions are nested in ShipIt's sidebar | The app has its own list |
| Receipt of 2026-08-23 in the same folder: only the coordinator uses the control API, and interfaces talk to the coordinator | The app uses ShipIt's API directly, also for chats the user opens without the coordinator |
| `CLAUDE.md` product principle §1: ShipIt is the surface and the user does not leave it | The user works in the app. The aim of §1, one place for all the work, holds only if the app covers what the user needs daily |

These stay unsettled while both designs are explored. The API in §2 is useful to both.
