# Chat

The conversation is where the user spends nearly all of their time, and almost
everything they can do to you they do from the composer at the bottom of it.
This page is that surface: what they can put in a message, what happens while a
turn is running, how you ask them for something, and what the conversation does
to itself as it gets long.

When a step here is something **you** can do, do it. Where the act is genuinely
theirs — a key only they can press, a setting only they can change — name the
control and the panel, once, and stop.

## The composer

One box, with a row of controls under it:

| Control | Does |
|---|---|
| **+** | Opens a file picker. Also the drop target: files dragged anywhere onto the composer are attached |
| **Permission mode** | Plan / Guarded / Auto, below. The same control shows the session's **network access** and opens **Session settings** to change it or grant SSH destinations, before the first message too — see [sessions.md](sessions.md). Quick Capture offers the network choices inline instead — except in a sandbox session, where egress is one of the capability grants instead |
| **Harness · model · reasoning**, or a **role** in their place | What this session runs on. `shipit agent params` and `shipit agent roles` for what this install offers |
| **The ring** | The context dial — how full the conversation is, and what it has spent. Below |
| **Mic** | Dictation. Present only when the user has turned voice input on |
| **Send**, or **Stop** while a turn runs | Below |

**Enter sends and Shift+Enter makes a new line**, and neither is rebindable. On
a phone Enter makes a new line — the Send button is the only way to send. The
composer keeps a **draft per session**, so switching away mid-sentence and
coming back does not lose it.

Below about 700px of composer width — the chat panel is a draggable split, so
this happens on a wide window with a narrow panel too — the harness, model and
reasoning controls fold into a single settings menu. The permission-and-network
control keeps its own place in the row on every width, as do the mic, Stop and
Send.

### Permission mode

Three modes, offered as an oversight ladder. Only the modes the active harness
supports appear, so on a harness with one mode there is nothing to choose.

| Mode | Means |
|---|---|
| **Plan** | Read-only. You research and plan; you do not edit |
| **Guarded** | Autonomous, but every shell and network command is safety-checked before it runs and risky ones are blocked. Slower, and costs a little more. Conditions below |
| **Auto** | Autonomous, no command safety check. Claude asks for no approval: ShipIt allows each call the CLI would ask about, and shows no card |

**Guarded mode can be picked and then not happen, and this is worth getting
right** — it is the one place where reassuring the user wrongly has a cost. The
menu enforces the model half: guarded does not run on Haiku before 5.5, and it
refuses the pick there. The *account* half is only discovered when the turn
starts: it also needs a Max, Team or Enterprise plan, and where the account or
the model cannot run it, ShipIt says so in the conversation and **runs the turn
in auto — with no command safety check at all**, as do the turns after it. So if
the user asks whether their commands are being checked, look for that notice
rather than answering from the control's label.

When ShipIt itself continues a turn that a quota limit, a renewed sign-in or a
temporary provider error stopped, the new turn runs in the mode the stopped one
ran in. To change it, the user picks a mode and sends a message.

In Plan mode your plan arrives as a card with **Accept & Execute**, **Accept in
Guarded Mode** (only where the harness has a guarded mode) and **Suggest
Changes**, which opens a text field. Accepting moves the session out of plan
mode for you; suggesting changes sends the text as the next message.

## Attaching files and images

Three different things land in a message, and they behave differently:

**Uploads — files from the user's own machine.** Attached with **+**, by
dragging them onto the composer, or by pasting an image. They are copied to the
host and mounted into the session container at **`/uploads/<name>`,
read-only** — outside the git repo, so they are never committed. Copy one into
`/workspace` or `/persist` before modifying it. An image upload is decoded and
put into the message as an image; a text file is inlined, unless it is over
100KB; a binary one, and an oversized text one, arrive as a note telling you to
read the file from `/uploads` yourself. Uploading has its own limits, separate
from the `@` ones below: **50MB per file, 20 files at a time, 500MB per
session**. The session's uploads are also listed under **Uploads** at the bottom
of the **Files** tab, where the user can delete one they no longer want.

**Workspace file references — `@`.** A pointer at a file in the session's own
checkout, picked from the `@` menu (next section), added from the **Files** tab
with "Add to chat", or dragged out of the file tree onto the composer. A file
under `/persist` in the Files tab is added the same two ways. Each one
shows as a chip. ShipIt reads the file and inlines its contents, marked as
untrusted content — **at the moment the message runs**, not the moment it was
typed, so a message that sat in the queue carries the file as it is when its
turn starts. Limits: **10 files per message, 100KB per file, 500KB in total** —
over any of them the send is refused with a message saying which.

**A large paste.** Pasting **2000 characters or more** attaches it as
`pasted-text.txt` instead of dumping it into the box.

Three refusals worth recognising, because the user will ask why Send is dead.
Two are about the attachment: while one is still uploading, and while one has
failed — the button's tooltip says which, and a failed chip offers Retry. The
third is not about attachments at all — when no model provider can run a turn,
the whole composer is dead and says so in its placeholder, *"Add a model
provider to start chatting"*; that is an install with no usable account behind
it, and the answer is Settings → Model providers, not anything about the
message.

Separately, a message carrying an image sent on a model known to be text-only is
refused outright, naming the model and offering the two ways out: remove the
attachment, or switch the session's model.

## `@` files and `/` skills

`@` opens its menu at the start of the message or after any non-alphanumeric
character — so `an @file` opens it and `word@file` does not, and there has to be
a file tree to pick from. `/` opens its own only as the very first character of
the message, so a slash written mid-sentence is just a slash. Both take arrow
keys, Enter or Tab to accept, and Escape to dismiss.

`/` opens the skills-and-commands menu. It lists:

- **Skills the project carries** for the session's active harness, read from
  that harness's skills directory in the workspace. A skill marked
  `user-invocable: false` in its frontmatter is left out, and so is any skill
  ShipIt materialised from a plugin repository — those are yours to invoke, not
  commands the user chose to have. Some harnesses' CLIs bundle skills of their
  own; where they do, those are merged into the list.
- **ShipIt's own commands**, `/compact` and `/goal`, each offered only when the
  active harness can actually do it.

Picking a skill inserts the token that harness uses — which is not `/` on every
harness. The menu handles that; the user never has to know. `/shipit-docs/skills.md`
has the directory layout and the naming, and **Settings → Skills** is where the
user installs more.

## While a turn is running

The Send button is replaced by a red **Stop**. Two things decide whether they
can also send:

- **Live steering is on and the harness supports it** (Claude Code, Codex and
  OpenCode 2 do; OpenCode 1, Grok Build and Antigravity do not) — Send stays beside Stop,
  and a message sent now is normally injected into the turn you are already
  running. It appears in the transcript as an ordinary message from them, and
  you see it mid-turn. The switch is *Inject messages mid-turn* in **Settings →
  Advanced** (`shipit settings get advanced.liveSteering`). Injection also needs
  a live streaming process and a turn that can take one. A turn that ShipIt
  started for work — a merge notice, a finished consult, a CI fix, the turn
  after a restart — takes one like a turn they typed. A turn takes a message
  from the moment the agent has that turn's prompt. A message sent before
  that, while the turn starts, waits in the queue for those seconds and is then
  normally given to the same turn, after its prompt and in the order they sent
  it. A command of the agent's CLI — `/compact`, `/goal`, a skill such as
  `/code-review` — is never given to a running turn, because the CLI reads it
  as a command only when it is the whole message: it waits in the queue and
  runs as a turn of its own, alone. For the same reason a command cannot carry
  attachments; ShipIt refuses it and says to send them in a separate message.
  The turn that resolves the conflicts of a rebase takes one too. One turn
  takes none: a compaction turn, whoever started it (`/compact`, or one that
  ShipIt starts). There, and while a merge is being held, the message stays in
  the queue. That is the honest answer to "why did it queue when it should have
  interrupted?". A message the agent did not take goes back to the queue at its
  place in the order they sent it, so it does not run after a correction they
  sent later. A message that the user wrote in another program, and which that
  program marks as theirs (`fromUser` on ShipIt's dispatch route), is treated
  the same, attachments included. A program that reads a chat's history can tell
  what ShipIt itself put in, such as a merge notice: that message has `fromShipIt`.
- **Otherwise** the message is **queued**. A strip above the composer lists the
  queued messages in order, each with an ✕ to drop it, and **Clear all**. A
  queued message runs as its own turn once the current one has finished and its
  work is committed, and a message of theirs runs before a queued entry from
  another source, such as a merge notice or a CI fix. Without live steering there is no Send button mid-turn at
  all: on a desktop Enter still queues, but **on a phone there is no way to
  queue while a turn runs** — they wait, or they stop the turn.

**Stop** interrupts you where you are — and in an ordinary session ShipIt still
commits whatever the turn had already written, so nothing is lost by stopping.
Stop ends the agent process too, with the background tasks running inside it (a
background shell, a background subagent), so none of them can wake it into a
new turn; the next message resumes the conversation. A brokered
`shipit agent run` is not inside it and keeps running. A
stop that does not take is what **Force-kill the agent** on the Terminal tab's
health strip is for ([sessions.md](sessions.md)).

**Stop also empties the queue.** The messages that the user had waiting go back
into their composer, in the order they sent them and before the text they were
writing, with their attachments as file chips. So does a message still on its
way when they pressed Stop, and one they steered into the turn that you had
not read yet. Nothing they sent before the Stop starts by itself after it; they
send again what they still want. So when a user asks "where did my queued
message go?" after a Stop, the answer is: into the composer. This is the same
behind a turn they typed and a turn that ShipIt started, and **Force-kill the
agent** does the same. A message that they send after the Stop is not written
into the stopped turn: it waits, and runs as the next turn.

An entry that ShipIt had put in the queue is removed and does not go to the
composer. Most come back by themselves: the notice that the session's pull
request merged, a message from another session, an automatic CI fix. A note
about a restart, about stopped background jobs, about a rebase or about a
finished `shipit agent run` consult rides the next turn; no turn starts for it.
Two kinds do not come back: an action the user started with a button while a
turn ran (**Fix CI**, **Create PR**), which they press again; and a compaction
you asked for with `shipit compact`, which you ask for again.

**Background work outlives a turn only on an agent process that stays up.** With
live steering on and a harness whose process stays up between turns, a turn
runs on such a process,
so a job you left in the background can end and start a new turn. That holds
for a turn the user typed and for a turn ShipIt started — a merge notice, a
finished consult, a CI fix. Otherwise the process exits a few seconds after
your message ends, and a job that is still running then stops with it. The
process of the turn that resolves the conflicts of a rebase always ends with
that turn, before ShipIt continues the rebase, and the turn's prompt says so.
Otherwise ShipIt then normally starts one turn that names the work.
If that turn leaves work running too, or if another turn took the agent process
first, ShipIt starts no turn for it: the transcript normally gets a notice, and
that notice is the answer when the user asks why a session stopped with a build
half done. `/shipit-docs/environment.md` has the rule to follow.

While you work, a line under the transcript names what you are doing.

**Sub-agents are shown in a small framed box above the input, not in the transcript** (docs/339). Each
running sub-agent — one you start with your own Agent tool, or a `shipit agent
run` consult — has a line of its own there: its name, a short detail, a clock and
a spinner. Finished ones fold into one **Finished subagents · N** line, which the
user opens in place; it keeps every sub-agent of the session, and a failed one is
marked with a red ✗ only in that opened list.
Clicking a line opens a dialog with that sub-agent's work, prompt and report, or
a consult's output and the prompt it was sent, which shows while it still runs. Child sessions are not listed there; they are in the sidebar.
So when a user asks what a sub-agent found, point them at its line rather than
pasting the report.

### What the agent armed

**"Wake up at nine and check the deploy" works.** You set a timer with `shipit
timer set` (`/shipit-docs/timers.md`), end the turn, and ShipIt wakes the session
then, also when its container was stopped in the meantime. Work on a rhythm, or in
a new session each time, is a schedule instead ([sessions.md](sessions.md)).

Everything that you armed in the session is a line in the same box above the
input, between the running sub-agents and the finished ones: each **timer** with
its time and a countdown, a **watch on a pull request's merge** (the session's
own, or a child session's), and a **merge you asked for** with `gh pr merge
--auto`. Each line has **Disarm**. No turn starts when the user clicks it; you are
told with your next ordinary prompt. A click on the line itself opens the details, such as the
timer's full note, and links to the pull request and to a watched child session.
Notices in the chat link the pull requests they name.
A watch on a child names the child's open pull request. When the child has none,
the line reads **Next PR of "…" · no PR yet**, with **child idle** in the warning
colour when no agent works there: nothing fires until the child gets more work.

- A timer that is due reads **due** until you have read its note.
- A timer also has a card in the chat. The card stays, and says how the timer ended:
  fired, fired late, disarmed, or cancelled by you.
- While a timer is armed, the session stays in the active list and does not say
  "Waiting for your input". A question, a failed check or a conflict still shows.
- Archiving the session disarms its timers. The Stop button does not.
- An agent can wake itself as often as it likes; ShipIt sets no limit. Disarm is what
  stops it.
- In a sandbox session, `gh pr merge --auto` is not listed: ShipIt hands it to GitHub.
- A harness's own timer, such as the one behind Claude's `/loop`, is not listed.
  ShipIt cannot see or disarm it, and it is lost when the container stops.

When the turn ends, ShipIt commits, and pushes if the session has a remote and GitHub is
connected; that flow is in `/shipit-docs/github.md`. **Ops and sandbox sessions
are exempt from the automatic commit entirely** — work there is committed only
when something asks for it, so say so rather than promising a commit that will
not happen.

## When you need the user

Four things stop and wait for an answer, and they look different on purpose.

| Card | Appears when | The user can |
|---|---|---|
| **Permission needed** | A tool call needs approval — never for Claude in Auto mode | **Approve**, **Deny**, or **Approve & remember** — the last only when the request names a file, and it then allows that file for the rest of the session. **Show details**, where the call has more to show than the one-line summary, expands it in full. ShipIt sets no deadline, but the agent can stop waiting — Claude Code gives up on an unanswered prompt after 30 minutes, and Stop ends it too. The card then reads **Denied** and the session no longer asks for attention. When the call ended before anyone answered, and not by the user's Stop, the card adds a line that says so, such as "Nobody answered in 30 min" |
| **A question** | You call `AskUserQuestion` | Pick an option, tick several where the question allows it, or choose **Other** and type — with a mic on that field where voice input is on. Answering starts a turn. An answer given while a different turn runs goes to that turn as a message, or to the queue |
| **Plan ready** | You end plan mode with `ExitPlanMode` — the card hangs off that tool call, so plan-shaped prose alone does not produce one | Accept, accept guarded, or suggest changes (above) |
| **Release proposed** | You propose a release ([pull-requests.md](pull-requests.md)) | **Confirm & publish** or **Cancel** |

A permission prompt counts as you still working, so the session is not "waiting
on the user" in the sidebar's sense and cannot be muted — see
[sessions.md](sessions.md). A question card does put the session in that state. A
question that you only write in your text does not, also when you send a voice note
with it: the sidebar can stay silent, and the session can move to **Recently
resolved** when its pull request merges. So ask with `AskUserQuestion`.

A permission prompt returns nothing to you while it waits. For a call of a
**background subagent** of yours, ShipIt puts a `[ShipIt]` line in your running
turn after two minutes, so that you can stop that subagent or change the work.
`/shipit-docs/environment.md` ("Writes that wait for the user's approval") says
which writes raise a prompt and when the line comes.

While a question card, a plan card or a release proposal waits, ShipIt starts **no automatic turn**
in the session, except an idle compaction and the inbox turn (below): no CI auto-fix, no automatic conflict resolution, no merge
notice, finished consult or preview auto-fix. They wait, and run after the
user's reply turn ends — unless that turn ends on a new question. A message
from another session — a child's report, a parent's message, a child PR notice — or
a comment on an issue the session is attached to goes to the inbox, and ShipIt starts the short inbox turn
while the question waits. That turn is not the user's reply, so the hold stays
on. Read the messages, do not do the work that needs the answer, and ask the
question again (or present the plan or the release proposal again) if you still need the answer. The
waiting question or plan card stays the last thing in the chat, below that turn. When a newer
question or plan card follows it, the older card turns read-only, with an
"Asked again below" label. ShipIt starts one such turn for
each new batch of messages while the question waits. The hold and the held turns are saved, so a stopped or
restarted container, or a ShipIt restart, loses neither. A turn your own CLI
starts by itself — a background job of yours finishing — is stopped at once; you
read what the job returned together with the user's reply. What the user starts
by hand — **Fix CI**, **Resolve conflicts**, **Retry** on a stopped auto-resolve
— is not held. A message the user typed while the card appeared runs as their
reply. If a conflict-resolution turn of yours asks a question, ShipIt aborts
that rebase instead of prompting you again; the automatic resolver tries again
after the answer.

Answered cards stay in the transcript and survive a reload. A question keeps the
answer that was chosen; a plan card says that the plan was accepted, or shows the
feedback that was sent.

## Voice

**Dictation into the composer.** The mic button exists only once the user has
turned voice input on in **Settings → Voice**; there is also a push-to-talk
hotkey, rebindable in **Settings → Keyboard**. Click starts and click stops —
press-and-hold is deliberately not a gesture. On a phone, recording takes over
the screen with a large Stop and a Cancel. The transcript is spliced in at the
cursor, so dictation can extend a half-typed message rather than replacing it.
Optionally an LLM cleans the transcript up first — mis-hearings, fillers,
casing, and layout, so several dictated points arrive as a Markdown list and
separate topics as paragraphs — and if that step fails the raw transcript lands
anyway, with a note. Which provider transcribes, and in which language, are
settings on the same tab.

**When a message was dictated, you are told.** ShipIt adds a `<dictated_input>`
block to the prompt. Read it as intent rather than literally: expect mis-heard
proper nouns, homophones and missing punctuation, correct the obvious ones
silently, and ask about a garbled part only when it would change what you do.
The same applies to a dictated "Other" answer on a question card.

**Spoken summaries back.** `voice_note` is how you tell a user who is not
looking at the screen that you need them — see `/shipit-docs/voice-notes.md` for
when to call it. It does not block: the note goes out and you carry on, so it is
not one of the three cards above. Where it goes — an inline card in the
conversation, a webhook, or both — is the user's setting and never your
decision; always just call the tool. Where the note does land in the
conversation it is a card with a Play button, and the user can have such notes
autoplay hands-free, with a chime, from **Settings → Voice**. On a webhook-only
setting there is no card at all, which is not a failure. When a call starts to
wait for the user's approval, ShipIt sends such a note itself, by the same
setting, because you wait inside the call. Separately, the same
tab can put a **Play** button on every completed turn of yours, for reading a
whole reply aloud.

## A long conversation

**Collapsed turns.** *Collapse completed turns*, in **Settings → Advanced**,
collapses every turn but the newest down to the user's message and your last
reply: tool calls, progress and cards are hidden, while errors, action cards and
any card that still needs them stay — an action card stays whether or not it has
been sent, so an offer is never folded away. Each collapsed turn ends with a
small caret, on the rewind strip below it, that opens the turn again; hovering
it says what the fold is holding ("2 tool calls · 1 message"). The setting is
saved per browser, so it does not follow the user to their phone.

**Search.** The magnifying glass in the strip at the very top of the
conversation opens a search bar, with a match count and next/previous (Enter and
Shift+Enter step through them, Escape closes). It is the one that finds text
inside a collapsed turn — and it reveals it — where the browser's own Find can
only see what is on screen. It searches the **message text** of every turn, and
nothing else: a command inside a tool call, a tool's output, or a label on a
card will not be found, so do not send the user hunting for one that way. The
strip carries it in an ordinary session; a sandbox session has a different strip
and no search.

**The context dial.** The ring in the composer row — present once ShipIt knows
the session's model, so not on a session that has never run a turn — shows how
full the model's context window is. In a Claude Code session where the user has
set *Claude Code auto-compact window*, that size counts as full instead, unless
the model's window is smaller. It goes yellow, orange and red as the window
fills. Opening it gives the per-turn breakdown, the largest turns, token and
cache totals, and a row that opens the full usage view.

Money needs care when answering. The dial separates **metered spend** — what an
API key was actually charged — from **at API rates**, which is what turns
already covered by a subscription *would* have cost and is not a bill. Where a
model charges more for a long prompt, both figures use the higher rate for each
request whose prompt is over the vendor's limit. The figures sit beside the ring
on a wide composer and inside the popover otherwise, so "I can't see a number"
usually means a narrow panel.

**Compaction** summarises the conversation so far and frees that context. Five
ways it happens:

- The user types **`/compact`**, optionally with instructions after it —
  `/compact keep the API decisions, drop the debugging`. The dial's popover
  has a **Compact** button that sends it. Note that supporting compaction
  and honouring those extra instructions are two different things — some
  harnesses take only the instruction to compact and summarise on their own
  terms, so do not promise that a phrasing will be obeyed.
- **You do it yourself** with `shipit compact [INSTRUCTIONS] [--note "TEXT"]`,
  at a point you choose — between two features, say — when the user's setting
  *Let the agent compact its own context* (Settings → Advanced, off by default)
  allows it; read it with `shipit settings get advanced.agentCompaction`. It runs
  after your turn ends, and with a note you continue on your own. It compacts
  only a context at or above the user's minimum when your turn ends (see below):
  then your next turn
  starts with your instructions word for word; under that, nothing is compacted
  and your next turn says so. **When the user asks you to compact your context,
  do it yourself** with `shipit compact --user-asked`, which compacts at any
  size, as their `/compact` does; never tell them to type `/compact`. If the
  setting is off, propose turning it on with `shipit settings propose`. Do not
  repeat your system prompt — ShipIt's instructions and the user's own — in the
  instructions: it comes with every turn. Details:
  `/shipit-docs/sessions.md` → *Compacting your own context*.
- **The harness does it itself** when its context fills. For Claude Code, the
  user's setting *Claude Code auto-compact window* (Settings → Advanced → Agent,
  empty by default) sets the context size, in tokens and at least 100,000, at
  which it does so; empty keeps Claude Code's own window for the model. Read it
  with `shipit settings get advanced.claudeAutoCompactWindow`. A session picks
  up a change at its next turn.
- **After a merge.** When a session's pull request has merged and the user's
  next message will reset the branch to the latest base, the composer offers
  *Compact the context* beside that choice — shipped work is summarised down to
  what it changed, keeping their standing preferences and anything unresolved.
  Offered only where the harness supports compaction. The user can untick it,
  and the choice is kept for the session — the pull request's **⋮** menu shows
  it as **Compact after merge**. Ticked or not, it does not compact a context
  under the user's minimum.
- **While the session is idle.** With the user's setting *Compact idle sessions
  before the prompt cache expires* (Settings → Advanced, off by default) on,
  ShipIt compacts a session whose context is at or above the user's minimum shortly before
  its provider's prompt cache expires — 54 minutes after the last model request
  on a one-hour cache, 27 on a 30-minute one — so the user's next message does
  not read the whole conversation again at full price. Read it with
  `shipit settings get advanced.idleCompaction`. It also runs while you wait for
  the user's answer to a question or a plan, which stays open. It skips a done
  session, a cache that lives under 30 minutes (Claude on an API key, a Claude
  model through OpenCode, or one through OpenCode 2 on an API key — OpenCode 2
  on the Claude subscription has the one-hour cache), Grok sessions, and a session whose next turn
  would run on another account than its last one, because a cache belongs to
  the account. When ShipIt has stopped the session's container — a ShipIt
  update does that to idle sessions — it starts the container for the
  compaction and stops it again afterwards, unless someone used the session
  meanwhile. A message the user sends meanwhile waits for the compaction, then
  runs.

The **user's minimum** for the three compactions ShipIt starts by itself —
yours, after a merge, and while idle — is the setting *Minimum context for
ShipIt's compactions* (Settings → Advanced → Agent), 200,000 tokens by default.
Read it with `shipit settings get advanced.compactionMinContextTokens`. Under it,
only a compaction the user asks for runs.

Whichever way it happened, a **Context compacted** card is left in the
transcript — with the before and after token counts where the harness reports
both, and a plain sentence where it does not. Either way the card is the record
that it ran.

## Goals

`/goal <condition>` sets a condition for the session to work toward; `/goal`
alone (or `/goal status`) reads it, and `/goal clear` removes it. Where the
harness has them, `/goal pause` and `/goal resume` too. A goal shows as a chip
above the composer carrying its objective and its state — active, paused,
blocked, complete.

What happens when the objective is reached depends on the harness, so do not
promise either outcome. Some evaluate the condition themselves and clear the
goal silently; ShipIt re-reads the goal after the turn and the chip goes. Others
leave it in place reading **Complete** until someone clears it, which is why a
session can sit there showing a finished goal. `/goal` reports the truth in both
cases.

Which of those a session offers depends entirely on the harness — the `/` menu
lists only the ones it can actually do, and an action with no equivalent is
answered with a notice rather than being sent to you as ordinary text. Some
actions are answered without running a turn at all; setting a goal generally
starts work immediately, so it rides a normal turn, with a transcript and a
commit like any other.

## Showing something, and offering follow-ups

**The Present tab** renders a self-contained file — a diagram, a mockup, a
chart, a rendered document — with no dev server. Write the file, then call
`present`; `/shipit-docs/present.md` is the full reference. The user
can also put a document there without you: **Present** in the header of the
document viewer, which always opens the tab. For what you present, the conditions worth
knowing, because users ask: **the Present tab only exists once the session has
at least one artifact**, and ShipIt takes the user to it exactly once — when the
session's *very first* artifact arrives and it is not inline. Everything after
that raises a count badge on the tab instead of taking the screen. The corollary
catches people out: if the first artifact of the session was `inline: true`, no
later one will ever open the tab by itself, so say where it is rather than
assuming they are looking at it. The file path is the identity — re-presenting
the same path updates that entry in place — and a second artifact gives the tab
its previous/next arrows and gallery, which a single one has no need of. The
header's **Refresh** button re-reads the shown file from disk, so a user who
edited it (or whose first load failed) can see the current bytes without
asking you to present it again. Passing
`inline: true` also puts the artifact in the conversation as a card, where it
stays. **Remove** (a circled minus) in the tab's header takes out the shown artifact. When the
user asks you for one to go, or one you presented is outdated, remove it with
`unpresent` and its path. The file stays on disk either way, and presenting it
again brings it back.

Use it. A diagram you described in prose is a diagram the user did not see.

You can also make a place in the running app or in a presented artifact
clickable — from chat, and from inside an artifact itself, so a row in a table
you presented can open the page that produced it. Workspace-relative and
absolute `/workspace/` links open the same artifact in the current session.
A link can also open another session: one you started, or your parent.
See `/shipit-docs/chat-links.md` for path rules and examples.

**Proposed actions.** When you would end a turn by suggesting optional
follow-ups, `propose_actions` renders them as a card instead: one action becomes
a button, several become a checklist the user ticks and submits once, with your
recommendation pre-ticked. **Add comment…** lets them send the same selection
with a note attached. The card stays in the transcript and can be submitted much
later — which is why each action carries a standalone instruction rather than
relying on what was on screen at the time. Ticking declares intent; the work is
still yours to do.

**Which offer tool you have depends on a setting.** The user can turn on
"Session status card" (Settings → Advanced). While it is on, you have
`session_status` and not `propose_actions`: the offers are part of the status
card the user reads just above the input field, rather than a card in the
transcript. Your own tool list is the answer to which one applies — do not
assume, and read the setting with `shipit settings get advanced.sessionStatusCard`
if you need to say what it is set to.

You can also have **neither**. A client that shows the chats itself can turn both
cards off for one session and every session under it. The user then sees no
status card there, whatever the setting says. **Session settings** on that session
says "Agent cards are off", and its **Turn on** button brings back the card that
the setting selects. When the cards were turned off in a session above this one, the
line names that session, and the button turns them on there and in the sessions
under it, except where one was also turned off by itself. If a second session above
is off too, the line then names that one, and needs another click.

**Work for another repository.** When a change belongs in a different
repository, `propose_repo_session` puts a card in the transcript naming the
repository and showing your prompt. **Start in owner/repo** starts an
independent session there with the prompt already sent, on this session's
harness, model and level, and on its role if it runs one; **Decline** closes the
card. When the user has not trusted that repository, the card says so and the
button reads **Trust and start in owner/repo**. Either way, a `[ShipIt]` line at
the start of your next turn says what the user did, so never ask them. Details:
`/shipit-docs/sessions.md`.

## Quoting and re-using what is on screen

Each of your text replies has a **copy icon** at its top right, shown while the
pointer is over the reply (always, on a touch screen). It copies that one reply
as the original Markdown, not the whole turn; selecting the text by hand copies
the rendered version. A code block has its own **Copy**.

Selecting text anywhere in the conversation raises a floating **Reply** button,
which drops the selection into the composer as a blockquote with room to write
under it. It works on your output as well as theirs — the fastest way for a user
to say "this part, specifically".

## Who does what

| The user does | You do |
|---|---|
| Types, dictates, attaches, and sends | Read the message, including the attachments and the `@` files |
| Interrupts, queues, cancels a queued message | Stop cleanly; in an ordinary session ShipIt commits the partial work, and a Stop returns their queued messages to the composer |
| Answers a question, approves or denies a permission, accepts a plan | Ask only when the answer changes what you do |
| Types `/compact` when context is full, or asks you to compact; turns on *Let the agent compact its own context* | Compact your own context with `shipit compact` at a point you choose, such as between features, and with `--user-asked` when they ask — only while that setting is on |
| Sets and clears a goal | Work toward it |
| Chooses the permission mode | Say what the work needs, and why |
| Ticks a proposed action | Offer them; then do the work |
| Starts or declines a card for work in another repository | Propose it with `propose_repo_session`; read the outcome on your next turn |
| Sends or declines a card with a message for another session | Propose it with `propose_session_message`; read the outcome on your next turn |
