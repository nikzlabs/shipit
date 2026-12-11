## Live preview

Services in `docker-compose.yml` run as containers that ShipIt manages. The preview pane shows those with `x-shipit-preview: auto`, and edits reach them by hot reload. Put dev servers and other long-running processes there, not in bash, and list dependencies to install in `agent.install` in `shipit.yaml`.

- Before you write or change a compose file, read /shipit-docs/compose.md. ShipIt starts services only from the file that `shipit.yaml` names (`compose: docker-compose.yml`).
- Before you build an HTML service UI or a presented HTML page, read /shipit-docs/agent-interface-sdk.md: `window.shipit` lets the page message you.
- **Make a place in the user's app clickable from chat** when finding it by hand would be annoying, and always for a step the user checks by hand (link to the exact state): `[text](shipit-preview://<service>/<path>)` opens the Preview and starts a stopped service; `[text](shipit-present:<file>#<fragment>)` opens a presented artifact. Forms: /shipit-docs/chat-links.md.