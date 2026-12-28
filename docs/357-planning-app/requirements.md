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
4. Issues and planning are handled in the app. They are stored in the app or in a service behind it.
5. The same planning data is seen from every session, in every repository. The user does not build a planning app again for each repository.
6. ShipIt offers session coordination as an API, and the app uses it.
7. The user can see and use a session's preview inside the app. ShipIt keeps running the preview.
8. Messages between sessions and tool calls do not clutter the chats the user reads.
9. The thinking is done by an agent in an existing harness (Claude Code, Codex and so on), not by ShipIt. ShipIt does something itself only when no existing harness can.

## Open questions

- Where is the app's data stored: in the tracker the user already has, or in the app's own database?
- Where does the app's code live: a repository of its own, the repository of the user's existing Linear wrapper, or a folder in the ShipIt repository?
- What does the first version contain?

## Resolved questions

- 2026-12-28 — **Is a list per session, or a plugin that each repository adds, enough?** No. "Well, this already bothers me, so in one project I created a wrapper around Linear to have this data consistent across sessions." (req 5)
- 2026-12-28 — **May ShipIt call a model itself to coordinate?** No. "I don't want harness work to be on the ship-it side as much as possible. Of course, if something is not doable through an existing harness, we need to do it ourselves." (req 9)
- 2026-12-28 — **Is this a part of ShipIt or something separate?** Separate: "Something like a merge between planning, a tracker, like an issue tracker, and an execution engine. […] handling issues and planning would be stored within that app, or it could use some backend. So what about supporting session coordination from ShipIt as an API? Then the UI would be in a separate folder, completely independent, or maybe even in a separate repository. A lot of complexity from Ship It UI would not necessarily be needed in this UI." (reqs 1, 3, 4, 6)
- 2026-12-28 — **Does it replace `docs/280-fleet-coordination`?** Not now. "I would keep this design as is, so I plan to merge it. But then we have a separate design that is kind of in conflict with this one. But that's fine because we may have different things to explore."
- 2026-12-28 — **How often would the user still open ShipIt?** "With this new model, this other app becomes the main work app for a person. So I expect that I would rarely visit ShipIt if I had this new app." (req 2)
- 2026-12-28 — **Must the app build its own preview?** No. "Previews could still be managed by ShipIt, and that app would only embed them, similar to how ShipIt itself does it." (req 7)
