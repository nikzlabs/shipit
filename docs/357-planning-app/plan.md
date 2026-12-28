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
| **The app** | Issues, requirements and decisions as the user sees them; the chats as the user reads them; which sessions belong to which coordinator |
| **ShipIt** | Sessions, code, containers, previews, pull requests, merging |
| **The harness** | All judgment. A coordinator is an ordinary ShipIt session whose instructions make it one (req 9) |

The app calls no model. It shows data, and sends what the user typed or picked.

The app shows a chat from ShipIt's own record of it and leaves out tool calls and messages from other sessions
(req 8). ShipIt needs no change for that.

This design assumes that coordinators behave as the user described in `docs/280-fleet-coordination reqs 9, 39–42`.
The user said that about the other design and has not confirmed it for this one.

## 2. The app talking to ShipIt

| Need | Today |
|---|---|
| List sessions, with their state | `GET /api/sessions/all` |
| Be told when something changes | `GET /api/events`, a stream of session, attention and pull request changes |
| Start a session | `POST /api/sessions/headless` |
| Read a chat | `GET /api/sessions/:id/history` |
| Send the user's message, or their answer to a question | Only over the session's WebSocket, `/ws/sessions/:id` |
| Wake a sleeping session | Happens when that WebSocket opens |
| Read a pull request, merge it | `GET` and `POST` routes under `/api/sessions/:id/pr/` |
| Know if a preview runs | `GET /api/sessions/:id/preview-status` and `/services` |

So a prototype may need no change in ShipIt. These routes serve ShipIt's own page, though, and can change in any
release. After the prototype, what it really used becomes the official API (req 6), with three additions:

1. A plain HTTP route to send the user's message or answer.
2. The preview's address, ready to embed.
3. A key per app that allows only these operations. Today ShipIt has no sign-in: whatever can reach it can do
   everything. On a private network that is the user's present position; it must not go further than that.

**The app's server makes the calls, not its page.** ShipIt refuses browser calls from other addresses
(`api-origin-guard.ts`). `SHIPIT_ALLOWED_ORIGINS` can admit one, which would give every script on the app's page
full control of ShipIt.

**The app runs outside ShipIt's sessions.** ShipIt refuses API calls from session and Compose containers
(`api-container-guard.ts`). A development copy of the app in a ShipIt preview therefore works on recorded data;
only a deployed copy reaches the real ShipIt.

## 3. The coordinator talking to the app

This is the hardest part. A session cannot reach private networks or the tailnet
(`docker/egress-sidecar/init-firewall.sh`). An app that is only on the user's Tailscale network is out of its reach.

| Way | Works today | Cost |
|---|---|---|
| **A. Through the tracker.** The coordinator writes decisions as issues with `shipit issue`; the app reads and shows them | Yes, with Linear and GitHub | A decision's options are text in an issue that the app must read out. The app sees a new one only when it asks the tracker, or gets told by it |
| **B. The app is on the public internet**, with a sign-in, and is added to ShipIt as an MCP server (a set of tools for the agent) | Yes | An app that controls ShipIt is exposed to the internet |
| **C. ShipIt passes the calls on** to an app on the private network | No | New ShipIt code, and an opening in the wall between sessions and the private network |

**Proposed: A for the first version.** It needs nothing new from ShipIt and exposes nothing. It also gives every
session in every repository the same data (req 5), because each one can already use `shipit issue` on a tracker its
repository declares. Move to B or C if text in issues proves too limited.

This settles the storage question in the same way: with A, the tracker is the store. The app keeps only what the
tracker has no place for, such as which session belongs to which coordinator.

## 4. Decisions

A decision is an issue: the question is its title; the context and the options are its text; a label marks it. It
carries a link to the session that asked. The user picks an option or types an answer in the app and presses Send.
The app sends it to that session as the user's message, and closes the issue only after ShipIt has accepted the
message, so a failed send leaves the decision open.

## 5. Previews

ShipIt starts the services, routes to them, reloads on edits and shows its "connecting" page. The app embeds the
address `{sessionId}--{port}.<ShipIt host>`, as ShipIt's own page does (req 7). ShipIt refuses to be embedded itself
but exempts preview addresses (`frame-guard.ts`). For the same reason the app cannot embed ShipIt's own panels, such
as the diff.

Left out at first: phone-size frames, and switching between services. A page that sends a message to the chat hands it
to whatever embeds it, so the app must pass it on; until then those buttons do nothing.

Not tested, and the first thing to try:

- Embedding a preview in a page on another address.
- The same when ShipIt is behind a sign-in such as Cloudflare Access. Browsers may block that sign-in's cookie inside another site's frame.
- An https app can embed only an https preview.

## 6. First version

Proposed: the coordinator's chat, the list of decisions, and the preview beside the chat. Issues stay in the tracker's
own interface, and merging stays in ShipIt. Both are expected reasons to open another tool, and the measure above says
which comes next.

Order: (1) one page that embeds one preview, for the untested points in §5; (2) one coordinator's chat, read and
write; (3) decisions.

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
