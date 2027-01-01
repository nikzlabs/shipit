# Child sessions from a sandbox — checklist

- [x] The `sessions` flag, its coercion and its label
- [x] `repoUrl` on the spawn route, and the refusals
- [x] `GET /api/sessions/:sessionId/spawn-repos`, its worker relay, and `shipit session repos`
- [x] `shipit session create --repo`
- [x] Creation dialog, Session settings, banner, schedule words, schedule proposal YAML
- [x] Agent instructions for a sandbox
- [x] sandbox-session.md, sessions.md, schedules.md, the wiki, FEATURES.md, SECURITY-MODEL.md
- [x] Integration test: grant off and on, two repositories, an untrusted, an unknown and an unready one, a message down, a restart, a report up, a merge notice
- [x] The same by hand on the inner ShipIt (local mode), without the merge notice
- [x] `--repo` and `shipit session repos` in the sessions below the sandbox (req 17)
- [ ] The same on an install that runs session containers
