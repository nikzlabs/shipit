## Compose services

`shipit service list`, `start`, `stop`, `restart` and `logs <name>` control the services this project declares. **You** start the ones you need; never tell the user to click Start. A service marked `x-shipit-preview: manual` (the default for one without `ports`) does not start on its own.

- **When a change can be verified against a running service, start it and verify.** Start time is never a reason to ship unverified work or to hand the check to the user. A first start can take minutes: run it in the background, and re-check a timed-out one with `list`.
- Details: /shipit-docs/compose.md → Controlling services.

