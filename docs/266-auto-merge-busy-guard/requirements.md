---
title: Auto-merge must not merge while a session is working — requirements
description: What the operator asked for after PR #2327 merged mid-turn, in their words.
---

# 266 — Auto-merge while the agent is working: requirements

Source: the incident packet for PR #2327 (`nikzlabs/shipit`, session
`5203c910-…`, 2026-08-16), written by the ops session that diagnosed it, plus
one clarification in chat. These are the operator's statements, numbered.
`plan.md` implements them and cites them as `(req N)`.

## What happened

Auto-merge merged PR #2327 while the agent was mid-turn applying reviewer
feedback. Auto-commit fires after a turn ends, so those edits were still in the
working tree: they were never pushed, CI never saw them, and the merged PR is
missing the review fixes. `merged-push-guard` then correctly refused to push the
commit that landed 4m45s later, so no work was lost — but the session was left
stranded on a branch with no open PR.

## Requirements

1. Auto-merge must not merge a pull request while its session's agent is still
   working.
2. "Still working" includes the whole window in which the agent can still
   produce commits — not only a running turn, but the post-turn commit, the
   debounced auto-push it arms, and time spent waiting on a backgrounded review
   consult.
3. Being busy is a normal, transient wait. It must not surface as an error, and
   the merge must happen on its own once the session is quiet — no user action.
4. A pull request whose session has a live runner is not handed to GitHub native
   auto-merge; ShipIt's own managed loop owns it, because that is where the wait
   in req 1 is enforceable. Native arming stays available for sessions with no
   live runner, so the "merges even when ShipIt is not watching" property is kept
   where it still holds.
5. A pull request that is armed, green, and whose session is gone must still
   merge.
6. A merge held back by req 1 must not be presented to the user as a repository
   misconfiguration. Today `managed` means "GitHub native was unavailable" and
   carries the settings link and error tooltip; the new state needs its own,
   honest wording ("will merge when this session finishes").
7. When auto-merge merges a pull request, ShipIt records which session, which PR
   number, and whether the merge was native or managed; it also records when it
   holds a merge because the session is busy. The ops investigation could not
   tell who merged #2327 because neither path logged anything.
8. The fix covers the merge-while-busy hole only. The second finding from the
   same incident — a PR that merges over a dirty tree produces no transcript
   notice — is being handled in its own session.
9. `merged-push-guard` is not weakened. It behaved correctly and is the reason
   no work was lost.
10. The pull request of an archived session merges when its branch is known to be
    complete on GitHub: the pull request's head is still the commit that ShipIt
    verified before it deleted the checkout. A branch that lacks the session's last
    commits is not merged.
11. Where that cannot be known, the user is told in ShipIt, not only in the log.
12. Automatic work never starts an archived session. That includes a session whose
    archive is in progress.
13. An auto-merge that ShipIt manages itself is still on after ShipIt restarts. The pull
    request merges when it is ready, or the user sees why it does not.
14. After a restart, ShipIt does not merge a pull request that merged or closed meanwhile,
    another pull request on the same branch, or one whose auto-merge the user turned off.
    In doubt it does not merge, and tells the user.
15. Auto-merge that the user turns on before ShipIt knows an open pull request is for the
    session's next one. That holds after a restart of ShipIt too, and when the pull request
    opened just before the click. The switch shows it after a restart and after a reload.

## Resolved questions

- **2026-08-16 — Does the guard cover an agent that is waiting on a review
  rather than running a turn?** Operator, in chat: "also if the agent is waiting
  for review etc." Yes — folded into req 2. A backgrounded `shipit agent run`
  consult is exactly what the incident's own turn was doing for 8 of its
  minutes, and it holds `subAgentSpawnsInFlight`, one of the terms in the
  runner's `agentBusy`.

- **2026-08-16 — Arm late / disarm on turn start, or prefer the managed loop?**
  Operator, in the packet: prefer the ShipIt-managed loop while a session is
  live (req 4). Arm-late was rejected for per-turn GraphQL churn plus a new
  silent-never-merges failure mode if a re-arm failed.

- **2026-12-26 — What happens to an armed pull request whose session is archived?**
  The user approved reqs 10–12 after a code read found two faults: a CI fix or a
  conflict fix could start an archived session again, and the merge was held for
  ever once the checkout was gone, with only a log line.

- **2026-12-26 — May a restart forget the auto-merge?** No. The user approved the work of
  planning#398 with reqs 13 and 14.

- **2026-12-27 — What of auto-merge that is turned on before the pull request exists?** The user
  approved the follow-up: keep it through a restart, for the next pull request only, and until a
  restore from the archive; and fix the click just after a pull request opens (req 15).

## Open questions

None.
