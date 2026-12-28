---
title: An out-of-date upload listing never overwrites what is true — design
description: Two counters guard hydration, and the composer's attachment decision moves into one pure function.
---

# An out-of-date upload listing never overwrites what is true

Implements [requirements.md](./requirements.md).

## Shape

```
hydrateUploads(sessionId)
  capture  seq = ++hydrateSeq,  changeAtStart = changeSeq[sessionId]
  fetch …
  ├── seq !== hydrateSeq                 → drop, do NOT refetch  (req 3)
  ├── store.sessionId !== sessionId      → drop                  (req 2)
  ├── changeSeq[sessionId] !== captured  → drop, refetch once    (req 1, bounded)
  └── otherwise                          → apply

writers that bump changeSeq[sessionId]
  upload POST succeeded · upload DELETE completed (composer chips AND the panel)

buildAttachmentPlan({ text, uploadRefs, uploads, pendingFiles })
  → { frame, bubble, clearAttachments }        (reqs 5-6, and docs/293 req 4)
```

## Key decisions

**Two counters, because there are two different questions.** (`uploadsChangeSeq`
is keyed **by session**; see below.) `hydrateSeq` answers
*is a newer hydration already running?* — if so this answer is not just stale, it
is redundant, so it is dropped without a refetch (req 3). `uploadsChangeSeq`
answers *did the world change under this request?* — that one nobody else is
chasing, so it earns the refetch (req 1). Collapsing them into one counter would
force a single behaviour on two cases that want opposite ones.

**Captured before the request, compared after it.** `hydrateUploads` treats its
response as authority: it prunes the persisted draft set and rebuilds every
non-pending chip. That is why a stale answer is destructive rather than merely
useless — it pruned a just-uploaded file's draft path, and `pendingInMemory` kept
the chip on screen so nothing looked wrong until the next reload.

**A listing taken across an *unresolved* mutation is not trusted either.** The
counter cannot see that overlap by construction: a request still in flight has
not bumped anything yet. A listing taken then observed a file the client had not
learned about — leaving two rows for it once the POST landed — or a file the
server was about to roll back, leaving a ready row for something that no longer
exists. Hydration now also asks whether any upload was mid-request at either end
of its own request. Found by the third review, with both symptoms reproduced.

**A write invalidates only when the server's set actually changed, or when
nobody can tell.** A DELETE that is definitely *refused* changed nothing, so it
must not spend a listing's refetch budget — four refusals in a row would exhaust
the chain and leave the panel empty. A network error is ambiguous and does
invalidate. An upload POST invalidates on **every** outcome, because a rejected
batch may have written files and rolled them back
(`api-routes-files.ts`), and a listing that saw those temporary files is just as
stale as one that missed a new file.

**Rewind is a writer too.** A chat or both rewind deletes the rewound messages'
upload files server-side (`rollback-handlers.ts`). The client refreshed the file
tree and not the uploads panel, so it went on showing files that were gone.
Found by review, along with the panel-delete writer above; both are now covered.

**The change counter is keyed by session.** A session's uploads go on completing
after the user has switched away — the request is not cancelled — so a global
counter let those completions invalidate the *new* session's perfectly current
listing. Four interleaved completions would exhaust the retry chain and leave the
new session's panel empty: the regression in the opposite direction. Found by
review.

**A draft path is no longer pruned merely because a listing lacks it.** That rule
made a snapshot authoritative over something it could not have known about, and
the counters cannot see another tab: tab A's in-flight listing deleted from
shared localStorage a draft path tab B had just saved, and B lost the attachment
at its next reload. Removing the rule fixes it at the root rather than adding
cross-tab signalling, and costs only a dead string — a chip is built from
`data.files`, so a drafted path with no file on the server renders nothing. The
sent-path prune, which is what structurally prevents resurrection, stays.

Removing it did expose one thing that was hidden behind it: the Uploads panel
deleted a file without retiring its draft path, which the absence rule used to
sweep up. It now calls `removeDraftUploads` like the composer's Remove always
has — otherwise the path lingers and another tab's older listing can rebuild a
pending chip for a file that is gone.

**The refetch is bounded.** Three chained attempts, then it stops. Unbounded is
not a theoretical concern: with the bound removed, the guard test spins the
request loop until the test worker dies. The give-up case is already covered by
the existing triggers (connect, session switch, Refresh).

**The session guard reads the store, and that is safe.** `switchSession` sets
`useSessionStore.sessionId` **synchronously**, before history loads and before
`onSessionConnect` runs, so the comparison is meaningful at both ends of the
request. Verified at `stores/actions/session-actions.ts` rather than assumed —
the opposite ordering would have made this guard drop every legitimate
hydration. Note `useConnectionSync` already has a generation guard on the
*call* (`hydrateGenerationRef`); what was missing is a guard on the *answer*,
and the Refresh button's call had neither.

**`/compact` is a command, so it carries nothing (reqs 5-6).** The mid-turn
interception calls `agent.compact()` and returns, discarding whatever the frame
carried, while the composer had already cleared its chips — a silent loss. The
fix is client-side: the command carries no attachment, so there is nothing for
the server to discard. **No defensive server change was added**, and the scope of
that decision is narrower than it first looks — review was right to press on it.
"The updated composer no longer produces it" is true; "the server can no longer
receive it" is not. An already-open older tab still sends the previous
attachment-bearing frame, and the HTTP dispatch route
(`api-routes-agent.ts`) accepts text plus attachments for any prompt, `/compact`
included. A WS-only guard would establish the invariant on neither, and would not
give an older client back the chips it had already cleared. Req 6 is a statement
about the composer, and that is where it is enforced.

**`/compact` is refused in quick capture.** That surface unmounts its composer on
send, so for a message that *goes*, reqs 5 and 6 cannot both hold: withhold the
attachment and it is destroyed with the composer; send it and req 6 is broken.
Two reviews landed on this from opposite sides — the first found that withholding
destroyed the file, the second that sending it instead was an exception the
requirements never granted. **Refusing the send is what makes both true**, and it
needs no carve-out: a brand-new session has no conversation to compact, so there
was nothing for the command to do. Send greys out with *"There is nothing to
compact in a new session"*, in the same shape as the docs/293 bars beside it.

**Leaving a session is not removing an attachment — and the chip list cannot say
which happened.** docs/293 made a missing chip mean "the user dismissed this",
which deletes the uploaded file. But `switchSession` clears *every* chip, so an
upload completing after a switch was destroyed as though it had been dismissed,
and its path written into the **global** tombstone set where it could hide a
same-named file in the session the user had moved to.

The first fix asked *"am I still in the session that owns this?"* — and a third
review showed that inference fails in **both** directions. A→B→A restores the
session without restoring the chip, so a live upload was still deleted; and a
Remove followed by a switch lost the removal, so a dismissed attachment came
back. Neither journey is reconstructible from the current session id, because
what is missing is not location but **intent**. The dismissal is now recorded
against the upload's own id at the moment the user removes it — from the
composer's Remove and the Uploads panel's — and deliberately survives a session
switch, since surviving one is the whole point. The defect was introduced by
docs/293; the first attempt at the fix was itself wrong.

**The `/compact` parser moved to `shared/`.** The client needs the same answer as
the server, and the failure mode of two regexes drifting is exactly the silent
attachment loss being fixed here. `/compactfoo` is not `/compact`, and
`/compact <instructions>` is — a prefix check on the client would get both wrong.

**One attachment decision, in one pure function.** `buildAttachmentPlan` replaces
logic that lived inline in `App.handleSend`, answered separately by each branch.
Three silent losses came out of that arrangement in two days: `/review`
dispatched its composed prompt without the uploads, then without the
`@`-mentioned files, and `/compact` discarded both. `App.tsx` has no test
harness, so none of it could be caught by a test — and the previous attempt at
that (`buildReviewSendFrame`) was correctly called out in review as an object
literal extracted only to test it, covering one branch of three.
`buildReviewSendFrame` is **deleted**: the new function answers the same question
for every path, so keeping both would leave two places to forget.

**The extraction is not behaviour-neutral, and saying so was wrong.** Review
compared it line by line against the pre-extraction code and found three
differences on the `/review` path. All three are kept as deliberate corrections,
recorded here rather than left to be discovered:

1. A `/review` bubble now shows image thumbnails and non-image file rows, where
   it previously carried only `uploadPaths` and mentioned-file rows. It now draws
   its attachments the way every other message does.
2. `/review` now clears the `@`-mentioned files. It did not before — and
   `docs/293`'s plan claimed it did, which was the doc being wrong about its own
   code. That doc now carries a correction.
3. Empty frame fields are absent properties rather than present-and-`undefined`.
   Identical once serialized; the test asserts on `Object.keys` rather than
   `toEqual({})`, which cannot tell the two apart.

**What was NOT extracted.** `handleSend`'s effects — the `/review` guards and
toasts, URL graduation, `requestPermission`, `sendUserMessage` — stay in `App`.
They are the parts that need the component, and moving them would be a refactor
of a critical path with no test to catch a mistake. The extraction is scoped to
the decision that has actually been getting things wrong.

**A session's unsent chips come back without a request (req 8).** A switch resets the
file store, and hydration runs only after the whole history load. In that gap the
composer showed no chip and Send worked. An upload that landed after the return had
no chip to update, so it stayed invisible until the next connect. Now
`restoreUploads(sessionId)` runs with the switch and fills the composer from two
sources that need no server:

- the saved draft paths, for files that are on the server. These chips are marked
  `restored`: the next listing rebuilds them, so one that was sent from another tab or
  whose file is gone disappears;
- `parkedUploads`, for uploading and failed chips. `reset()` puts them there, under the
  session that their upload named, because some switch paths clear the session id
  first. Their bytes stay, so Retry works, and a running upload updates its chip there.

`activeUploads` is keyed by session, so a running upload in one session does not hold
back another session's listing. When hydration gives up because an upload outlasts its
refetches, the end of that upload starts it again (`rehydrateIfOwed`).

**File chips are saved per session on every change (req 9).** `pendingFilesBySession` in
`settings-store.ts` is written when a chip is added or removed and when a send clears
them, not at the switch: some switch paths clear the session id first. The store also knows
whose chips are on screen, so a late claim cannot take over another session's. A switch only
hides the chips (`hidePendingFiles`) and shows those of the new session
(`restorePendingFiles`). It is in memory, so a page reload still drops them.

**The name of a deleted upload is not given out again (req 10).** Hydration takes a draft
path that a message names for a sent file. That held until the user deleted the sent
file and attached another one of the same name. A delete now keeps the name taken
(`deleteSentUpload`, `retired-upload-names/` beside `uploads/`), so the client needs no way
to tell the two apart, and the old message does not show the new file. The
retention sweep retires the names of the uploads it deletes, and a fork those of the
deleted files that its messages name. Not covered: the same session in two tabs, where one
sends the file and the other then removes its old chip. Rejected: looking
up the names in the chat history, which misses a queued message, a message sent while the
upload is running, and a rewind that is undone. An attachment removed from the composer
was never sent (`?unsent=true`), so attaching the same file again keeps its name.

## Key files

| File | Role |
|---|---|
| `src/client/stores/file-store.ts` | `hydrateUploads`'s three guards; `uploadsChangeSeq` / `hydrateSeq`; `restoreUploads` / `parkedUploads`. |
| `src/client/hooks/useFileUpload.ts` | `noteUploadsChanged()` where this client changes the server's set. |
| `src/client/utils/attachment-plan.ts` | `buildAttachmentPlan` — frame, bubble, and whether to clear. |
| `src/client/App.tsx` | Both send paths carry the plan out; no longer decide it. |
| `src/client/components/MessageInput/MessageInput.tsx` | `/compact` withholds the uploads and keeps the chips. |
| `src/server/shared/compact-command.ts` | The one `/compact` parser, read by client and server. |
| `src/client/utils/compose-review-body.ts` | `buildReviewSendFrame` removed — subsumed. |
| `src/client/App.tsx` (uploads panel) | Its delete goes through the brokered helper, so it invalidates a listing too. |

## Tests

- `file-store.test.ts` — a listing for a session the user has left, a superseded
  listing (older answer arriving last, and no refetch of its own), a listing that
  predates an upload (refetched, and the draft path survives), and the bound.
- `attachment-plan.test.ts` — an ordinary message carries and clears both kinds;
  each key is omitted when empty; an image is a thumbnail and not also a file
  row; the stable data URL beats the revocable blob URL; a non-ready upload is
  ignored; `/compact` and `/compact <args>` carry nothing and clear nothing;
  `/compactfoo` is an ordinary message.
- `MessageInputSendGate.test.tsx` — the composer keeps its chips for `/compact`
  and both forms of it, and does not for a message that merely starts with it.

Every clause was proved red on its own by mutating exactly what it guards. Two
notes on how the tests were arrived at, since both were wrong first:

- **The existing `hydrateUploads` tests all went red** when the session guard
  landed — they hydrated with no session in view. That is the guard working; the
  fixture now states what those tests always meant (`sessionId: SESSION_ID`).
- **The store's counter tests could not fail on a missing production call.**
  Their fetch stub bumped the counter itself, so every `noteUploadsChanged()` in
  the app could have been deleted and they would have stayed green. There are now
  two tests in `useFileUpload.test.ts` that drive the real writers — a landing
  upload and a completed delete — against a held-open listing, and both go red
  when their production call is removed.
- **The foreign-session test's draft assertion did not discriminate.** Its
  listing contained the very path it asserted survived, so an unguarded prune
  would have preserved it too. The listing no longer contains it.
- **One plan fixture combined two rejection conditions** (not `ready` *and* no
  path), so removing either left the other rejecting it. Split in two.
- **The refused-DELETE test could not fail either.** It completed the DELETE
  before starting hydration, so a wrong bump landed before the listing captured
  its baseline and the assertion passed either way. The listing is now held open
  across the refused delete.
- **The switch test only went one way.** It never returned to the original
  session, which is exactly the journey the first fix got wrong. Both directions
  are covered now.
- **The bound's first test could not fail.** Its fetch stub reported a change on
  every call, so removing the bound produced an endless request loop that killed
  the worker instead of a red assertion. The stub now stops after ten, and the
  mutation fails cleanly at `expected 11 to be 4`. A crash is a worse guard than
  a failing test.

## Verified in a real browser

On the dogfood inner instance, driven with Playwright. A localhost upload lands in
milliseconds, so the two switch journeys were made observable by delaying the
upload POST in the page — the app's own code, its own request, issued late.

| What was done | Result |
|---|---|
| A large paste, then `/compact` in the chat composer | Frame carried **no** `uploads` and **no** `files`; the chip stayed (reqs 5, 6) |
| `/compact` in the quick-capture overlay | Send disabled, tooltip *There is nothing to compact in a new session* |
| Attach in A, switch A→B→A mid-upload | **No DELETE.** The file is on disk, and the chip is back in the composer on return (req 7) |
| Remove the chip mid-upload, then switch away | Exactly one `DELETE …/pasted-text-2.txt`; the file is gone from disk |
| Reload the page | Both unsent attachments still in the composer (req 4) |

Two things fell out that no test states. While the upload was in flight, Send was
disabled with *Waiting for attachments to finish uploading* — docs/293 req 1,
observed rather than asserted. And the refetch of req 1 was visible as alternating
listings for the two sessions, settling within the bound rather than churning.
