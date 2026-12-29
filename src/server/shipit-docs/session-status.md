# The session status card — `session_status` and `propose_actions`

## What the card is

The card sits just above the input field: what this session is about, what the
user has to do by hand, and the follow-up actions you offer. It is what the user
reads when they come back to a session they have not seen for a while, so it
describes **the session, not this turn**. The last turn's text is already on
screen, and a card that repeats it is worth nothing.

You own it with one tool, `session_status`. Call it as the last act of a turn,
after your closing text.

## When a turn needs no call

- A turn that ends with a question card (`AskUserQuestion`), or with a plan for the
  user to approve: make the call on the turn after. A question that is only in your
  text is not a question card.
- A turn that only answers the user's question — it looks something up, computes
  something, or explains something, and does not change the session's work. Write
  the answer in the chat and end the turn.

Any other turn that ends without a call leaves the card marked "Stale" for the
user, and the next turn's prompt opens by telling you the update is outstanding.
**A call with no arguments is you confirming that the card still holds** — use it
rather than restating the same text.

## The fields

Every field is markdown: a manual step, an offer's label and its description all
render it, so a link is a link. Keep a step or a label to one short line.
Emphasis, `code`, and a link into a file (`src/server/foo.ts:42`), an issue
(`planning#550`) or the running app ([chat-links.md](chat-links.md)) earn their
space there; a heading or a list does not.

- **`lastTurn`** — one or two sentences on what you did in **this** turn, or the
  direct answer when the user asked you something. It opens the card, under "Last
  turn", and is the only part that is about the turn. Leave it out when the turn
  produced nothing worth saying; never pad it, and never let it grow into a second
  status.
- **`status`** — up to 1800 characters, and it may run to a short list: what the
  session is about, how far it got, what is done and what you have identified but
  not started.
- **`needsYou`** — a **list**, one entry per thing **only the user** can do by
  hand: a credential to paste, a button to press outside ShipIt. A decision you
  need is not a manual step: ask it with `AskUserQuestion`.
  The card shows it under "Manual steps", each entry with its own "I've done this"
  toggle and note field, so write one self-contained action per entry, never a
  paragraph covering several. Before you write a ShipIt action here, look for the
  command or card that does it: a setting that `shipit settings propose` can
  change, a restart of your own container (`shipit session restart`) and a message
  to another session (`propose_session_message`) are not manual steps. Omitting
  the field leaves the stored list alone; `[]` clears it.
- **`actions`** — the follow-ups you offer, shown under "Follow-ups". Each needs
  an `id`, a short `label`, a one-line `description` (required: it is what the
  user reads before ticking), an optional `defaultChecked` recommendation, and a
  `payload`: the self-contained instruction you act on if the user picks it. The
  card outlives this turn, so a payload must stand alone without conversation
  context. Name the files, docs and issues to read rather than pasting their
  contents, and keep it under 4000 characters or the call is rejected.

**Every field is a delta, except `lastTurn`.** An omitted field leaves the stored
value alone, so a call that carries only what moved is the normal call. `lastTurn`
names the turn that is ending: every call rewrites it, and a call that omits it
clears the line. So pass it again on every turn worth reporting, including a turn
whose session status did not move.

## Which actions to offer

- **Manual steps and actions are different things.** A manual step is what only
  the user can do by hand; an action is **your** work that the user approves with
  a click.
- **Reviewing and merging the PR is ShipIt's default workflow, never an offered
  action.** Readiness belongs in the status: "PR #212 ready to merge".
- Good actions fit this moment: "file a follow-up issue for the rate-limit edge
  case", "update the API docs for the new route". Do not offer routine commands
  (run the tests, lint, typecheck). Offer what is relevant and no padding. When a
  choice needs real discussion or the options exclude each other, that is a
  question.

## Keeping the card true

You do not have to remember the card: each turn carries its current contents in a
`<session_status_card>` block — the status, every manual step, and every offer
with its payload and whether the user has sent it. Each step and offer says how
many turns it has been on the card, so start with the one that reads "14 turns
ago". The block ends with the reconciliation the turn owes. Read it before you
decide that nothing changed; confirm with a bare call only when every line in it
still holds.

**When the block says its listing is incomplete, run `shipit session status`.**
The block is size-capped, so a card with many or long offers rides it with some
payloads withheld, and `replaceActions` has to repeat every offer you keep
byte-exactly. The fetch prints the stored card whole. It is a read: it writes
nothing, changes no freshness, and does not count as the turn's update.

**Offers persist across turns; a turn never clears them.** Only you change the
list: pass `actions` to add to it, or `actions` with `replaceActions: true` to
make the given list the whole list (an empty list clears it). Replace when an
offer is no longer relevant, when the user asks you to drop one, and when its work
is done — a sent offer stays on the card, greyed, until you take it off.
Repeating an unchanged offer keeps its identity, so a replacement is safe.

## What comes back

A submission arrives as an ordinary message that starts with
`[Action card → Submit]`. It can carry either half or both: the actions the user
approved, as a numbered list of payloads each with its own provenance line, and
the manual steps they report done, after "I have done these manual steps:". A
message that only reports steps tells you the state of the world, and it usually
means that the work you were waiting on is now unblocked. **A sent offer can be
sent again**, and so can a reported step: a repeat is not a duplicate to ignore,
it is the user saying that you have not done this yet.

**A step can come back with a note, or answered rather than done.** The user can
write a line against any step; it arrives under that step as `Note: …` and is the
detail you need to carry on correctly ("done, but I named the secret
`billing-prod`"), so use the name they gave. A step listed under **"I answered
these manual steps without doing them"** is NOT done: it is a refusal, a decision
or a blocker ("no — use SQLite"). Act on it, then take the step off the card or
rewrite it.

## Where the card is off: `propose_actions`

With the status card turned off you have `propose_actions` instead. Use it when
you would end a turn by suggesting concrete, optional follow-ups: one action
becomes a button, two or more become a checklist the user submits once.

- It changes the **form** of a suggestion, not the bar for making one. Do not post
  a card every turn, and never post a card *and* repeat the same suggestion in
  prose.
- Each action takes a stable `id`, a short `label`, an optional `description`, an
  optional `defaultChecked`, and a `payload` under the same rules as above.
- Cap a card at about 3–5 actions, and post at most one card per turn.
- The tool does not wait. The user's answer arrives later as a normal message.
- **Post it last, after your closing text.** The card is anchored where the tool
  fired, so calling it before you write your reply puts it above the prose that
  explains it.

## Where both cards are off

The user, or a client that shows the chats itself, can turn both cards off for a
session and every session under it. You then have neither `session_status` nor
`propose_actions`, and your prompt carries no card. Put follow-ups and manual steps
where the user's instructions say; if they name no place, write them in your reply.
`shipit session status` and a call from an earlier tool list are refused with the
same advice. A stored card is kept. When the cards are on again, the global setting
decides which one you have, and a stored status card comes back marked "Stale". You cannot change this: the user turns the cards on in **Session
settings**.
