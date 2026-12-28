---
issue: planning#731
title: Planning app on top of ShipIt
description: A separate app for planning, issues, decisions and coordination, where the user works most of the time, with ShipIt running the sessions behind it.
---

# Planning app on top of ShipIt

Requirements as stated by the user on 2026-12-28. This is an alternative to `docs/280-fleet-coordination`,
which puts coordinators inside ShipIt. The user keeps both on purpose; neither replaces the other yet.

1. There is a separate app that brings together planning, an issue tracker and the running of the work. ShipIt does the running.
2. The app is the main place the user works. They rarely need to open ShipIt.
3. The app's user interface is completely independent of ShipIt's. It leaves out the parts of ShipIt's interface that this way of working does not need.
4. Issues and planning are handled in the app and stored in the app's own database. The app is on the user's private network, not on the public internet.
5. Planning data is consistent across sessions. The user does not rebuild a planning app (decisions, requirements) for each repository.
6. ShipIt offers session coordination as an API, and the app uses it.
7. The user can see and use a session's preview inside the app. ShipIt keeps running the preview.
8. Messages between sessions and tool calls do not clutter the chats the user reads.
9. As much as possible, harness work is done by an existing harness (Claude Code, Codex and so on), not by ShipIt. ShipIt does itself what no existing harness can.
10. The user can have several coordinators, for different projects. A coordinator is not limited to one repository.
11. Most work goes through a coordinator. A topic that needs a lot of back and forth can have its own chat, and several can run in parallel. Such a chat can write code itself and start sessions, also in the coordinator's other repositories; the user does not choose a type of chat up front. A coordinator covers the sessions started under it and those moved to it.
12. What the user says in one chat is taken into account by the other agents it applies to, also those under another coordinator, without the user repeating it. Whether to pass it on, to whom and how is the coordinator's judgment.
13. Coordination takes none of the user's attention while there is no problem: no receipts and no similar boilerplate.
14. A decision that waits for the user is tracked apart from the chats. The user picks an option or types, and presses send; that goes to the chat it came from, where further discussion happens. Only decisions from coordinators and the sessions under them are tracked.
15. Requirements are in the app from the first version.
16. When agents may start to build is a setting of each coordinator: only after the user marks an item "Build it", or at once for what the user asked for.

## Open questions

None.

## Resolved questions

- 2026-12-28 — **What is wrong with using ordinary sessions as coordinators today?** "I already asked sessions to work as coordinators, so this works, but it has a few problems. First, for decisions, for every repository I have to rebuild a plan app, like decision management, requirements management, all that stuff. The second issue is that messages from child sessions and between sessions are shown in the chat, and tool calls are also shown in the chat, which pollutes the logs." (reqs 5, 8)
- 2026-12-28 — **Is a plugin with one list per session enough?** No. "Well, this already bothers me, so in one project I created a wrapper around Linear to have this data consistent across sessions." (req 5)
- 2026-12-28 — **May ShipIt call a model itself to coordinate?** No. "I don't want harness work to be on the ship-it side as much as possible. Of course, if something is not doable through an existing harness, we need to do it ourselves." (req 9)
- 2026-12-28 — **Is this a part of ShipIt or something separate?** Separate: "Something like a merge between planning, a tracker, like an issue tracker, and an execution engine. […] handling issues and planning would be stored within that app, or it could use some backend. So what about supporting session coordination from ShipIt as an API? Then the UI would be in a separate folder, completely independent, or maybe even in a separate repository. A lot of complexity from Ship It UI would not necessarily be needed in this UI." (reqs 1, 3, 4, 6)
- 2026-12-28 — **Does it replace `docs/280-fleet-coordination`?** Not now. "I would keep this design as is, so I plan to merge it. But then we have a separate design that is kind of in conflict with this one. But that's fine because we may have different things to explore."
- 2026-12-28 — **How often would the user still open ShipIt?** "With this new model, this other app becomes the main work app for a person. So I expect that I would rarely visit ShipIt if I had this new app." (req 2)
- 2026-12-28 — **Must the app build its own preview?** No. "Previews could still be managed by ShipIt, and that app would only embed them, similar to how ShipIt itself does it." (req 7)
- 2026-12-28 — **Where are issues and planning data stored?** "Own database, private app", chosen over Linear or GitHub (recommended) and over an app on the public internet. The cost was stated with the option: ShipIt needs new code to let agents through. (req 4)
- 2026-12-28 — **Where does the code live?** "Its own repository".
- 2026-12-28 — **What does the first version contain?** Chats, decisions, previews and issues: "The same plus issues", chosen over leaving issues out (recommended).
- 2026-12-28 — **Do coordinators behave as described for the other design?** "Yes, the same", with the part that spans repositories after the first version. Reqs 10–14 repeat `docs/280-fleet-coordination reqs 9, 39–42` for this app.
- 2026-12-28 — **What happens to the issues that are in GitHub and Linear today?** Not decided, and not needed for the first version, which is used in a new project: "well I'll probably first try the new system in a new project".
- 2026-12-28 — **What should the app be modelled on?** The user named two planning apps that they made for earlier projects as the reference, an older and a newer one. What they have in common is in [plan.md](./plan.md) §3.
- 2026-12-28 — **Are requirements part of the first version?** "Yes", as recommended: their text, the user's approval and the linked work, not yet the evidence of how far each is met. (req 15)
- 2026-12-28 — **When may agents start to build?** Neither rule for everything: "configurable in the coordinator settings". (req 16)
