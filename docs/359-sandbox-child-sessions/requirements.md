---
issue: planning#734
title: Child sessions from a sandbox — requirements
description: A sandbox session starts child sessions in the user's trusted repositories, which it names, once the user has granted that.
---

# Child sessions from a sandbox

From the user's request on 2026-12-29: a coordinating session that belongs to no
repository starts ordinary sessions in several repositories, and coordinates them
with the commands that exist. Design: [`plan.md`](./plan.md).

1. A sandbox has a grant `sessions`, off by default. Its label tells the user that
   the sandbox can start sessions in their repositories.
2. Only the user sets the grant: when the sandbox is created, or later. A container
   can never set it.
3. The grant applies at once, without a container restart.
4. Creating a sandbox and changing its capabilities both accept `sessions`, and both
   answer with the resulting `capabilities`, which contain it.
5. With the grant, `POST /api/sessions/:parentId/spawn` takes `repoUrl`, which is
   required and names the child's repository. The user calls the same route with the
   same rules.
6. How a repository is spelled does not matter: `owner/name`, a `.git` suffix and
   letter case all name the same one.
7. The agent names the repository with `shipit session create --repo <owner/name>`.
8. The agent can find out which repositories it may name.
9. The repository must be one that the user added to ShipIt, that is ready and
   trusted. An untrusted one is refused before the claim. An unknown one is refused
   with a message that the agent can act on. This path never adds or trusts a
   repository.
10. Without the grant, a sandbox is refused as before, and the message names the
    missing grant.
11. A repository session with no granted sandbox above it does not get this: `--repo` and
    `repoUrl` stay refused there, and `propose_repo_session` stays its way to other
    repositories. Req 17 is about the others.
12. The child is an ordinary child: it has its parent, and the caps per parent and per
    turn, the role inheritance and the idempotency key work as for other spawns.
13. The child gets nothing of the sandbox's grants, except what req 17 gives it.
14. Reports, inbox messages and merge notices to a sandbox parent arrive and start its
    turn, also after a restart of the orchestrator.
15. Every place that lists the capabilities shows this one: the creation dialog,
    session settings, the sandbox banner, the change card, schedules with a sandbox
    target, and the agent's instructions for a sandbox.
16. The security documentation states that an agent in a sandbox with this grant can
    start work in every trusted repository without a click, so text that leads it
    astray reaches further than in a repository session.
17. `shipit session create --repo <owner/name>` and `shipit session repos` also work in a
    repository session when a session above it is a sandbox with the `sessions` grant.
    Without `--repo`, such a session starts others in its own repository. The grant is read
    at each spawn, so taking it away holds at once. Trust of the repository is checked as
    for the sandbox itself.

## Open questions

None.

## Resolved questions

- 2027-01-01 — The user asked for req 17, which narrows req 11: a session below a
  coordinator could start others only in its own repository.
- 2026-12-29 — *How does the agent find out which repositories it may name?* The user
  left the form open: "Choose the form that fits the shim best." `plan.md` gives the
  form and the reason (req 8).
