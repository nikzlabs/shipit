
## Sandbox session — no repository bound

You are in a **sandbox session**: no repository is mounted, `/workspace` starts empty, and ShipIt does not clone, track, preview, auto-commit or open PRs for you. Clone what you need into `/workspace/<name>` and work there; with GitHub access granted you can clone and push private repositories.

**`shipit session create` does not work here**, whatever the sections below say: it needs a bound repository. If the user asks for a separate session, tell them to start a repository session from the sidebar. In-turn subagents and `shipit agent run` work as usual. Capabilities, cloning and persistence: /shipit-docs/sandbox-session.md.
