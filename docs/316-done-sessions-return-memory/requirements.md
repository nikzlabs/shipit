---
issue: planning#616
title: Done sessions return their memory
description: One definition of a "done" session for the sidebar and the server, and done sessions stop their containers a short time after they become done.
---

# 316 — Done sessions return their memory

A session whose pull request has merged or closed looks finished in the
sidebar: it moves under **Recently resolved**, or the sidebar hides it. But
ShipIt keeps its agent container and its preview stack running until memory
goes over the budget (docs/284-idle-preview-survives-agent-stop). The user
expects a finished session to use no memory.

1. ShipIt has **one** definition of a "done" session. The browser and the server
   use the same definition, so the two cannot disagree about a session.
2. A session under **Recently resolved** is done, and a session the sidebar
   hides because of the resolved-session cap is done. A session that is not
   done is never in either place.
3. A done session returns its memory: ShipIt stops its agent container and its
   whole Compose stack. Its workspace, branch and chat stay.
4. ShipIt does not do this immediately. It waits a short time after the session
   becomes done — about **10 minutes** — so the user can continue work in it.
5. When the user continues work in a done session during that time, the session
   stops being done, and requirement 3 does not apply to it.
6. The docs/284-idle-preview-survives-agent-stop rule that an idle session keeps
   its preview while memory is below the budget applies to sessions that are
   **not** done. It does not protect a done session.
7. A session that has **Keep preview running** set is not done. It is not under
   **Recently resolved**, and ShipIt does not stop it because of this feature.
8. ShipIt stops a done session when the wait is complete, also when the user
   has it open. Having a session open does not stop it from being done.
9. The wait is a fixed 10 minutes. It is not a setting.
10. When a session's pull request merges, the session moves under **Recently
    resolved** immediately, also when the user has it open. A merge during
    one of the session's turns moves it there when the agent stops working
    (req 11): work inside a turn that started before the merge is not
    "continuing work" for requirement 5.
11. A session in which an agent is working is not done. It is not under
    **Recently resolved**, and the sidebar cap does not hide it.
12. A session whose agent waits for the user's answer — a question, or a plan to
    approve — is not done, also when its pull request has merged or closed. It
    stays in the active list, marked, until the user answers. A scheduled run
    that the user stopped is the exception: it is finished
    (docs/324-scheduled-sessions req 33).
13. A session says itself that it is done. This takes effect when its turn ends.
14. A session that started another can say it of that one.
15. Another program on the user's side can set it, take it back and read it.
16. It is refused, with the reason, while something is open: work that did not
    ship, an open pull request, a question, a timer, background work.
17. It ends when the user writes, and when a new turn starts that the session
    does not end with the mark again. When in doubt, a session stays active.
18. It deletes nothing, is easy to take back, and is not archiving. Otherwise a
    session marked done is a done session: it leaves the active list, shows no
    orange mark, does not count against its parent's limit, is not compacted, and
    returns its memory.
19. No session becomes done because time has passed.
20. What the agents read says when to mark a session, and above all when not: an
    agent that waits for an answer of the user, also one asked in plain words,
    does not mark its session.

## Open questions

- (none)

## Resolved questions

- 2027-01-01 — *May a merged session that ran again count as done after 10 minutes
  of rest?* No. The user, about the pull request that proposed it: it "is a bit
  dangerous: it is often that the agent asks in chat, not using a tool, or
  otherwise waits for the user input." They suggest that sessions are marked as
  done by the session that started them, or by themselves. Carried by reqs 13, 14,
  19 and 20. The details in reqs 15–18 came with that answer from the session that
  coordinates the user's work.

- 2026-12-22 — *When a pull request merges while the session's question is open,
  does the session go quiet under **Recently resolved**?* No. The user approved
  the offer "Keep a session active while its question is open, even after its PR
  merges", which named the cost: such a session also stops counting as done for
  the sidebar limit and the memory reclaim. Carried by req 12.
- 2026-10-29 — The user: "If an agent is working in a session, this session
  could not be considered 'done'." A working session had moved under
  **Recently resolved**, which "should only happen for the sessions that are
  'done'". Carried by req 11; req 10's merge during a turn now waits for it.
- 2026-09-24 — *A done session has Keep preview running set: reclaimed after the
  wait, or not done?* The user chose "not done". Carried by req 7.
- 2026-09-24 — *The wait ends while the user has the session open: reclaim, or
  wait until they leave?* The user chose to wait until they leave. Superseded
  by the next receipt.
- 2026-09-24 — After shipping: "When I merge a session, I always have it
  active, so it never gets done. I guess we need to remove the feature of
  'active session is not marked as done'." Req 8 now stops an open done session
  when the wait is complete.
- 2026-09-24 — The user: "I want it immediately to visibly move to 'recently
  resolved'/'resolved'." They then approved the offered fix: only a turn that
  starts after the merge makes the session active again. Carried by req 10.
- 2026-09-24 — *Fixed 10 minutes, or a setting?* The user chose fixed. Carried by
  req 9.

- 2026-09-24 — *When a done session is reclaimed, does ShipIt stop only the agent
  container or the preview too?* The user asked that done sessions "not use
  RAM", which the agent container alone does not give. Carried by req 3.
- 2026-09-24 — *Reclaim immediately or after a grace period?* The user: "within
  some short time period (10 minutes, for example). Not immediately so the user
  has a chance to continue work." Carried by reqs 4 and 5.
