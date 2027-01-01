---
issue: planning#738
title: Agent merge per session — requirements
description: Set for one session and all sessions below it whether agents may merge their own pull requests.
---

# Agent merge per session

Requested by the user on 2027-01-01. Whether an agent may merge is known only for a
whole repository
([docs/287-agent-merge-per-repo](../287-agent-merge-per-repo/requirements.md)). An API
client that groups work into projects cannot use that: a project can have several
repositories, and a repository can be in several projects.

1. The user's side can set for one session whether its agents may merge pull requests by
   themselves: they may, they may not, or the repository decides, as before.
2. The value holds for that session and for all sessions under it through the parent
   link: those that exist and those that start later.
3. A value that is set wins over the repository in both directions.
4. Nothing changes for a session that nobody sets.
5. Only the user's side can set it, never an agent or its container.
6. Everything else that guards a merge stays: only the session's own pull request, and
   only when its checks pass.
7. An agent that asks whether it may merge gets the true answer.
8. A refusal says who can change it.

## Open questions

- None.

## Resolved questions

- None.
