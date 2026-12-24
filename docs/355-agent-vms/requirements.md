---
issue: planning#728
title: VMs for agents
description: An agent can use a full virtual machine, for example for Kubernetes, as a tool from its normal session.
---

# VMs for agents

From the user's request on 2026-12-24: "let's think how we could allow agents to use a
full vm. Some work requires k8s or docker, and with the current approach it is not
possible. Maybe for these use-cases we support remote sandbox vms?"

What was tested: [research.md](./research.md). The local VM is built, see
[plan.md](./plan.md). The remote VM has no plan yet.

1. An agent can use a full virtual machine (VM) for work that needs one, such as
   Kubernetes or Docker work that a session cannot do today.
2. The VM is a tool that the agent uses. The session itself does not move into the VM.
3. The VM can be a remote one, at a provider.
4. Project code may go to a provider in the US.
5. A VM on the ShipIt server itself is supported too, as a recipe in the agent's docs.
6. ShipIt gives a service that asks for `/dev/kvm` the server's KVM group by itself.

## Open questions

These are about the remote VM, and they block only the code for it. The user put the local
VM first on 2026-12-24 and left these open. Each has a recommendation from the agent.

- **Which provider is first?** Recommended: Agent37 if a test passes, with E2B as the
  fallback. The comparison is in planning#728.
- **Which sessions get a remote VM?** Recommended: only a session where the user turned it
  on, as for Docker access in a sandbox.
- **How long does a remote VM live?** Recommended: it sleeps when the session is idle, and
  it is deleted when the session is archived.
- **Is there a spending limit?** Recommended: yes, set by the user, for all VMs together.
- **What can a remote VM reach on the internet?** Recommended: the same hosts as its
  session, enforced outside the VM. The recommendation assumes that the agent is root in the VM, as
  in the local test.
- **How do project files get to a remote VM and changes come back?** Recommended: the agent
  copies them itself (`rsync` or git over SSH), and the session's checkout stays the one
  that ShipIt commits.
- **Does a web app in the VM show in the Preview pane?** Recommended: yes.

## Resolved questions

- 2026-12-24 — *Is a local VM supported, as a recipe, and does ShipIt add the KVM group?* The
  agent recommended yes for both, and offered to build both next. The user answered: "ok let's
  first focus on the local step as it wouldn't hurt anyway. Other requirements stay open for
  now." Carried by req 5 and 6.
- 2026-12-24 — *Is the VM a tool for the agent, or must the whole session run in it?*
  The agent recommended option A, "Remote VM as a tool". The user answered "A". Carried by
  req 2 and 3.
- 2026-12-24 — *May project code go to a US provider?* The user answered "yes". Carried by
  req 4.
