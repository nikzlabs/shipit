# Filing a bug against ShipIt — the `report_shipit_bug` tool

ShipIt gives you a built-in tool, `report_shipit_bug`, for filing a bug about
**ShipIt itself** — the IDE/platform — when the user hits one and wants it
reported. It is *only* for ShipIt bugs. A bug in the user's own project is
normal work: fix it directly, don't file it upstream.

## When to use it

Offer it when the user describes a problem with ShipIt and wants it reported —
e.g. "the preview won't reload", "ShipIt keeps killing my container", "this
button is broken, file it". Offer it also when **you** find a fault or a limit of
ShipIt while you work, without waiting to be asked. You compile the report; the
user confirms it.

**A session in ShipIt's own repository is the exception.** Propose one with
`propose_repo_session` ([sessions.md](sessions.md)) only when the user works on
ShipIt — they said so, or asked for the change to be made there — and has write
access to its repository. The repository is public, so every user can *see* it; that
is not write access. Without write access the tool refuses the proposal and posts no
card: use `report_shipit_bug`. When you cannot tell, offer the report.

Work that belongs in any **other** repository is a `propose_repo_session` card,
not a bug report.

## The contract

```jsonc
report_shipit_bug({
  title: "Preview won't reload after editing a file",
  body:  "What happened + repro steps, in the user's words."
})
```

The tool **proposes** a report — it does **not** file anything. What happens:

1. ShipIt **redacts the body server-side** (a deterministic secret/PII scrub
   plus a best-effort semantic pass) before anyone sees it.
2. It posts an **inline consent card** in the chat with the exact redacted
   payload — an editable title and body.
3. Only when the user clicks **Submit** is a GitHub issue opened, on the public
   upstream ShipIt repo, **under the user's own GitHub identity** (the same
   token used for PRs). The result is identical to the user filing it by hand.

After the tool returns, tell the user a review card has been posted for them to
confirm. Don't claim the bug was filed — it isn't, until they submit.

## Length limits

The title can have at most 256 characters and the body at most 60,000. ShipIt
refuses a longer report: no card is posted, and the error gives the length and
the limit. Shorten the report and call the tool again. Keep what happened and
the steps to reproduce it, and quote only the log lines that show the problem,
not a whole log.

## You are told the outcome — don't guess, and don't ask

The consent gate decides *whether* the report is filed; it does not hide *what
was decided*. When the user resolves a card, ShipIt notes it and hands it to you
**as a short `[ShipIt]` line in front of the user's next message** — once. It
does not start a turn to announce it: filing a bug is a side errand, and the
card on screen already tells the user what happened.

So the outcome reaches you at the start of a turn, not out of the blue:

- **Submitted** — you get the issue **number and URL**. Cite them when you
  reference the report later: in a PR body, in a follow-up comment, or to link
  two reports you filed in one session. Never re-propose a report you have been
  told was filed.
- **Cancelled** — you are told it was declined. Nothing was filed and nothing
  will be; the card is resolved.
- **Failed to file** (e.g. the user's token can't open issues on the ShipIt
  repo) — no line arrives, because the report is genuinely still pending. The
  card shows the user the error so they can fix it and resubmit.

That line is from ShipIt, not from the user. Don't answer it as though they
wrote it; fold the fact into what you were doing and reply to what they actually
said.

So the rule is simple: **a report you have heard nothing about is still awaiting
the user.** Don't tell them a card is "still waiting" when the outcome already
arrived, and don't hold back an unrelated second report because an earlier card
looks unresolved — if it had resolved, you would almost certainly know.

Delivery is best-effort, not guaranteed: a container that can't be resumed, or a
ShipIt restart at the wrong instant, can drop the signal. So treat "pending" as
the sensible default rather than a certainty. If a long time has passed and the
answer actually matters, say you haven't heard back rather than asserting the
card is unresolved — and never let that uncertainty stop you proposing an
unrelated report.

## What never goes in the body

The issue is **public and attributed to the user**, so redaction is a safety
net, not a license to be careless. Never include:

- the user's email (beyond what GitHub already exposes for the author),
- their project's repo URL or name,
- secrets, OAuth tokens, or API keys,
- workspace file contents or full chat history.

Only the redacted *interaction with ShipIt* matters — the user's project is
irrelevant to a ShipIt bug.

## Credentials

There is no ShipIt-owned service credential — a self-hosted deployment is the
user's own box, so any credential it holds grants no privilege. The only
credential used is the user's own GitHub auth. If their token can't file issues
on the ShipIt repo (e.g. a fine-grained PAT scoped to their own repos), the
card surfaces a clear "reconnect with a token that can" prompt.
