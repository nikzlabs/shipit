# Hosted previews

1. A project can offer an app in the Preview pane that is already hosted at a web address, without
   running it from Docker Compose.
2. ShipIt starts nothing for such an app in any session. Every session shows the same app, so its
   data is the same between sessions.
3. The hosted app has the same ShipIt API as a Compose preview has today: it can send a message to
   the agent, and it can know whether it is visible. It gets no other information, such as the
   session, the repository or the branch.
4. A message from the app goes to the agent of the session that the user has open.
5. The app is listed in the project's `shipit.yaml`, so everyone on the project gets it.
6. **Trust this repository** is the only approval that a hosted app needs. Without it, the app is
   not offered and cannot message the agent.

## Open questions

_None._

## Resolved questions

- 2026-12-27 — Where is a hosted preview app listed: the project's `shipit.yaml`, the user's own
  ShipIt settings, or both? Answer: **the project's `shipit.yaml`**. Recorded as req 5.
- 2026-12-27 — What may the app do through the ShipIt API: the same as today, or also know the
  session, repository and branch? Answer: **the same as today**. Recorded as req 3.
- 2026-12-27 — What approval does an app need before it can message the agent: repository trust, or
  a confirmation for each address? Answer: **repository trust**. The user was told that a hosted
  app can change without a commit. Recorded as req 6.
