---
issue: planning#728
title: VMs for agents
description: An agent can use a full virtual machine, for example for Kubernetes, as a tool from its normal session.
---

# VMs for agents

From the user's request on 2026-12-24: "let's think how we could allow agents to use a
full vm. Some work requires k8s or docker, and with the current approach it is not
possible. Maybe for these use-cases we support remote sandbox vms?"

What was tested: [research.md](./research.md). A plan does not exist yet.

1. An agent can use a full virtual machine (VM) for work that needs one, such as
   Kubernetes or Docker work that a session cannot do today.
2. The VM is a tool that the agent uses. The session itself does not move into the VM.
3. The VM can be a remote one, at a provider.
4. Project code may go to a provider in the US.

## Open questions

Each has a recommendation from the agent. None is decided.

- **Is a VM on the ShipIt server itself supported too, as a recipe in the agent's docs?**
  A test on one server worked with no change to ShipIt. The user asked on 2026-12-24
  whether "the change would be just a recipe for the agents". Recommended: yes. It has
  no provider charge, but it needs a server with hardware virtualization (KVM) and uses
  that server's memory.
- **Should ShipIt give a service that asks for `/dev/kvm` the server's KVM group by
  itself?** Without that, the recipe needs a step that finds the group's number, and a
  Compose file with that number can fail on another server. Recommended: yes. This is a small
  code change, separate from the recipe.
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

- 2026-12-24 — *Is the VM a tool for the agent, or must the whole session run in it?*
  The agent recommended option A, "Remote VM as a tool". The user answered "A". Carried by
  req 2 and 3.
- 2026-12-24 — *May project code go to a US provider?* The user answered "yes". Carried by
  req 4.
